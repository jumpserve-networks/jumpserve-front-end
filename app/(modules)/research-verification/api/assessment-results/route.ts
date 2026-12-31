import { prepareAssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { verifyAssessmentCoordinatorRequest } from "@/lib/assessment-coordinator-auth";
import { PrimaryClaimError } from "@/lib/assessment-primary-claims";
import { parseWizardSnapshot, parseWizardState, WIZARD_SNAPSHOT_LIMIT } from "@/lib/hosted-assessment-wizard";
import { prepareCoachReport } from "@/lib/jumpserve-coach";
import { finishHostedAssessmentStep, syncHostedAssessmentWizard } from "@/lib/jumpserve-mcp-store";
import { BoundedBodyError, isOpaqueCredential, mcpConfig, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { appendUploadedWorkerHistory, archiveUploadedRunEvidence, canCoordinateUploadedAssessments, claimUploadedAssessment, claimUploadedFinalization, connectorActor, failUploadedAssessment, finishUploadedAssessment, getSkillInstructions, oldestUnstartedAssessmentSeconds, previewAssessment, readLocalAssessmentSource, recordUploadedAssessmentMilestone, recordUploadedAssessmentTelemetry, recordUploadedPrimaryClaims, recordUploadedWorkerSummary, requestUploadedAssessmentExtension, reserveLocalAssessmentSource, saveCoachReport, saveGeneratorResult, saveVerifierResult, updateUploadedCheckpoint, uploadedAssessmentStartsEnabled } from "@/lib/jumpserve-mcp-store";
import { isVerifierVersion, MAX_VERIFIER_REQUEST_BYTES, prepareVerifierResult } from "@/lib/jumpserve-verification";
import { isPaperSha256, isUploadedAssessmentActivityKind, isUploadedAssessmentCheckpointStatus, isUploadedAssessmentStage, isWorkerTelemetryTimestamp } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from "@/lib/research-paper-upload";
import { parseUploadedWorkerSummary } from "@/lib/uploaded-worker-summary";
import { parseWorkerHistoryBatch } from "@/lib/uploaded-worker-history";

export const runtime = "nodejs";

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
}

const leaseOperations = new Set([
  "claim_uploaded_assessment", "claim_uploaded_finalization", "finish_uploaded_assessment",
  "fail_uploaded_assessment", "record_uploaded_assessment_milestone", "record_uploaded_assessment_telemetry",
  "record_uploaded_primary_claims", "record_uploaded_worker_summary", "append_uploaded_worker_history",
  "update_uploaded_checkpoint", "request_uploaded_time_extension", "sync_uploaded_assessment_wizard",
  "finish_uploaded_wizard_step",
]);

export async function POST(request: Request) {
  const config = mcpConfig();
  if (!config) return reply({ error: "Private evaluation saves are unavailable." }, 404);
  const coordinator = request.headers.has("x-jumpserve-coordinator-signature") ||
    request.headers.has("x-jumpserve-coordinator-timestamp");
  let owner: string | null = null;
  if (!coordinator) {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!isOpaqueCredential(token)) return reply({ error: "Authorize the CLI to save private evaluation results." }, 401);
    try {
      owner = await connectorActor(token, config.resultsResource);
    } catch {
      return reply({ error: "JumpServe could not verify your sign-in." }, 503);
    }
    if (!owner) return reply({ error: "Authorize the CLI to save private evaluation results." }, 401);
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return reply({ error: "A JSON request is required." }, 415);
  }

  let input;
  try {
    const body = await readBoundedBody(request, MAX_VERIFIER_REQUEST_BYTES);
    if (coordinator && (!uploadedAssessmentStartsEnabled() ||
        !verifyAssessmentCoordinatorRequest(request.headers, config.resultsResource, body))) {
      return reply({ error: "Invalid assessment coordinator signature." }, 401);
    }
    input = JSON.parse(body);
  } catch (error) {
    return reply({ error: "Invalid private evaluation request." }, error instanceof BoundedBodyError ? error.status : 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ error: "Invalid private evaluation request." }, 400);
  const fields = Object.keys(input).sort().join(",");
  const { action, assessment_id } = input;
  const saved = (ids: Record<string, string>) => reply({ status: "saved_private", ...ids });

  if (action === "prepare_uploaded_paper_breakdown") {
    if (!coordinator) return reply({ error: "Coordinator access is required." }, 403);
    if (fields !== "action,assessment_id,lease_id,paper" || !isResearchId(assessment_id) || !isResearchId(input.lease_id)) {
      return reply({ error: "A valid paper breakdown request is required." }, 400);
    }
    try {
      const { prepareHostedPaperBreakdown } = await import("@/lib/hosted-paper-breakdown-server");
      const result = await prepareHostedPaperBreakdown(assessment_id, input.lease_id, input.paper, request.signal);
      return result.status === "unavailable" ? reply({ error: "The paper breakdown lease is unavailable." }, 409) : reply(result);
    } catch {
      return reply({ status: "fallback" });
    }
  }

  if (coordinator && action === "coordinator_queue_health" && fields === "action") {
    try {
      return reply({ oldest_queued_seconds: await oldestUnstartedAssessmentSeconds() });
    } catch {
      return reply({ error: "JumpServe could not read assessment queue health." }, 503);
    }
  }

  if (action === "archive_uploaded_run_evidence") {
    try {
      if (!coordinator && (!owner || !await canCoordinateUploadedAssessments(owner, request.headers.get("x-jumpserve-coordinator-key")))) {
        return reply({ error: "Coordinator access is required." }, 403);
      }
      if (!isResearchId(assessment_id) || fields !== "action,artifact_sha256,assessment_id,evidence,run_id") {
        return reply({ error: "Invalid run evidence request." }, 400);
      }
      const archived = await archiveUploadedRunEvidence(assessment_id, input.run_id, input.artifact_sha256, input.evidence);
      return archived ? reply({ status: "archived" }) : reply({ error: "The saved run evidence could not be matched." }, 409);
    } catch {
      return reply({ error: "JumpServe could not archive the assessment run evidence." }, 503);
    }
  }

  if (leaseOperations.has(action)) {
    const { lease_id } = input;
    try {
      if (!coordinator && (!owner || !await canCoordinateUploadedAssessments(owner, request.headers.get("x-jumpserve-coordinator-key")))) {
        return reply({ error: "Coordinator access is required." }, 403);
      }
      if (!isResearchId(lease_id)) return reply({ error: "A valid lease ID is required." }, 400);
      if (action === "sync_uploaded_assessment_wizard" && fields === "action,assessment_id,lease_id,snapshot") {
        const snapshot = parseWizardSnapshot(input.snapshot);
        if (!isResearchId(assessment_id) || !snapshot || Buffer.byteLength(JSON.stringify(snapshot)) > WIZARD_SNAPSHOT_LIMIT) {
          return reply({ error: "Invalid assessment wizard update." }, 400);
        }
        const state = await syncHostedAssessmentWizard(assessment_id, lease_id, snapshot);
        return state ? reply({ state: parseWizardState(state) }) : reply({ error: "The assessment lease is unavailable." }, 409);
      }
      if (action === "claim_uploaded_assessment" && fields === "action,lease_id") {
        return reply({ job: await claimUploadedAssessment(lease_id) });
      }
      if (action === "claim_uploaded_assessment" && fields === "action,lease_id,supports_materials" && input.supports_materials === true) {
        return reply({ job: await claimUploadedAssessment(lease_id, true) });
      }
      if (action === "claim_uploaded_assessment" && fields === "action,lease_id,supports_materials,supports_primary_claims" &&
          input.supports_materials === true && input.supports_primary_claims === true) {
        return reply({ job: await claimUploadedAssessment(lease_id, true, true) });
      }
      if (action === "claim_uploaded_assessment" && fields === "action,lease_id,supports_experiment_time,supports_materials,supports_primary_claims" &&
          input.supports_materials === true && input.supports_primary_claims === true && input.supports_experiment_time === true) {
        return reply({ job: await claimUploadedAssessment(lease_id, true, true, true) });
      }
      if (action === "claim_uploaded_assessment" &&
          (fields === "action,lease_id,supports_checkpoints,supports_experiment_time,supports_materials,supports_primary_claims" ||
           fields === "action,lease_id,supports_checkpoints,supports_experiment_time,supports_extensions,supports_materials,supports_primary_claims" &&
             input.supports_extensions === true ||
           fields === "action,lease_id,supports_checkpoints,supports_experiment_time,supports_extensions,supports_materials,supports_primary_claims,supports_stages" &&
             input.supports_extensions === true && input.supports_stages === true) &&
          input.supports_checkpoints === true && input.supports_experiment_time === true &&
          input.supports_materials === true && input.supports_primary_claims === true) {
        return reply({ job: input.supports_stages === true
          ? await claimUploadedAssessment(lease_id, true, true, true, true, true, true)
          : await claimUploadedAssessment(lease_id, true, true, true, true, input.supports_extensions === true) });
      }
      if (!isResearchId(assessment_id)) return reply({ error: "A valid assessment ID is required." }, 400);
      if (action === "finish_uploaded_wizard_step" && fields === "action,assessment_id,lease_id,ready,step" &&
          (input.step === 2 || input.step === 3) && typeof input.ready === "boolean") {
        const accepted = await finishHostedAssessmentStep(assessment_id, lease_id, input.step, input.ready);
        return accepted ? reply({ status: "recorded" }) : reply({ error: "The step could not be finished with this lease." }, 409);
      }
      if (action === "request_uploaded_time_extension" && fields === "action,assessment_id,lease_id") {
        return reply({ requested: await requestUploadedAssessmentExtension(assessment_id, lease_id) });
      }
      if (action === "update_uploaded_checkpoint" && fields === "action,assessment_id,at,lease_id,retry,state" &&
          (input.at === null || (input.state === "saved" && isWorkerTelemetryTimestamp(input.at))) &&
          (input.state === null || isUploadedAssessmentCheckpointStatus(input.state)) && typeof input.retry === "boolean") {
        const recorded = await updateUploadedCheckpoint(assessment_id, lease_id, input.at, input.state, input.retry);
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease is unavailable." }, 409);
      }
      if (action === "claim_uploaded_finalization" && fields === "action,assessment_id,lease_id") {
        return reply({ claimed: await claimUploadedFinalization(assessment_id, lease_id) });
      }
      if (action === "record_uploaded_assessment_milestone" && fields === "action,assessment_id,lease_id,stage" &&
          isUploadedAssessmentStage(input.stage)) {
        const recorded = await recordUploadedAssessmentMilestone(assessment_id, lease_id, input.stage);
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease is unavailable." }, 409);
      }
      if (action === "record_uploaded_assessment_telemetry" && fields === "action,assessment_id,latest_activity,lease_id,worker_heartbeat_at") {
        const { worker_heartbeat_at, latest_activity } = input;
        const validHeartbeat = worker_heartbeat_at === null || isWorkerTelemetryTimestamp(worker_heartbeat_at);
        const validActivity = latest_activity === null || (latest_activity &&
          Object.keys(latest_activity).sort().join(",") === "at,kind" &&
          isUploadedAssessmentActivityKind(latest_activity.kind) && isWorkerTelemetryTimestamp(latest_activity.at));
        if (!validHeartbeat || !validActivity || (worker_heartbeat_at === null && latest_activity === null)) {
          return reply({ error: "Invalid assessment telemetry." }, 400);
        }
        const recorded = await recordUploadedAssessmentTelemetry(assessment_id, lease_id, { worker_heartbeat_at, latest_activity });
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease or telemetry is unavailable." }, 409);
      }
      if (action === "record_uploaded_worker_summary" && fields === "action,assessment_id,lease_id,summary") {
        const summary = parseUploadedWorkerSummary(input.summary);
        if (!summary) return reply({ error: "Invalid worker summary." }, 400);
        const recorded = await recordUploadedWorkerSummary(assessment_id, lease_id, summary);
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease or worker summary is unavailable." }, 409);
      }
      if (action === "append_uploaded_worker_history" && fields === "action,assessment_id,events,lease_id") {
        const events = parseWorkerHistoryBatch(input.events);
        if (!events) return reply({ error: "Invalid worker activity history." }, 400);
        const recorded = await appendUploadedWorkerHistory(assessment_id, lease_id, events);
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease is unavailable." }, 409);
      }
      if (action === "record_uploaded_primary_claims" && fields === "action,assessment_id,inventory,lease_id") {
        const recorded = await recordUploadedPrimaryClaims(assessment_id, lease_id, input.inventory);
        return recorded ? reply({ status: "recorded" }) : reply({ error: "The assessment lease or claim inventory is unavailable." }, 409);
      }
      if (action === "finish_uploaded_assessment" &&
          (fields === "action,assessment_id,bundle,lease_id" || fields === "action,assessment_id,bundle,coverage,lease_id")) {
        const id = await finishUploadedAssessment(assessment_id, lease_id, input.bundle, input.coverage);
        return id ? saved({ assessment_id, generator_result_id: id }) : reply({ error: "The assessment lease is unavailable." }, 409);
      }
      if (action === "fail_uploaded_assessment" && fields === "action,assessment_id,lease_id") {
        await failUploadedAssessment(assessment_id, lease_id);
        return reply({ status: "recorded" });
      }
      return reply({ error: "Invalid assessment run operation." }, 400);
    } catch (error) {
      if (error instanceof PrimaryClaimError) return reply({ error: error.message }, 422);
      return reply({ error: "JumpServe could not record the assessment run update." }, 503);
    }
  }

  if (!owner) return reply({ error: "This operation requires a private results sign-in." }, 403);
  try {
    if (action === "check" && fields === "action") return reply({ status: "ready", batch_guidance: true });
    if (action === "batch_guidance" && fields === "action") {
      const [generator, verifier] = await Promise.all([getSkillInstructions("generator"), getSkillInstructions("verifier")])
        .catch(() => [null, null]);
      if (!generator?.version_number || !verifier?.version_number) {
        return reply({ error: "JumpServe could not load both numbered batch workflows." }, 503);
      }
      return reply({ status: "ready", guidance: { generator, verifier } });
    }
    if (action === "coach" && fields === "action,report") {
      return saved({ coach_report_id: await saveCoachReport(owner, prepareCoachReport(input.report)) });
    }
    if (!isResearchId(assessment_id)) return reply({ error: "A valid assessment ID is required." }, 400);

    if ((action === "reserve" || action === "verify") && fields === "action,assessment_id,byte_count,sha256") {
      const { sha256, byte_count } = input;
      if (!isPaperSha256(sha256) || !Number.isSafeInteger(byte_count) || byte_count < 1 || byte_count > LOCAL_ASSESSMENT_PDF_MAX_BYTES) {
        return reply({ error: "Valid PDF metadata is required." }, 400);
      }
      if (action === "reserve") {
        const ticket = await reserveLocalAssessmentSource(owner, assessment_id, { sha256, byte_count });
        if (!ticket) return reply({ error: "This assessment ID is unavailable for the selected PDF." }, 409);
        return reply(ticket.status === "pending" ? { status: ticket.status, upload_url: ticket.uploadUrl } : ticket);
      }
      const source = await readLocalAssessmentSource(owner, assessment_id);
      return source?.sha256 === sha256 && source.byte_count === byte_count ? reply({ status: "ready" })
        : reply({ error: "JumpServe could not verify the uploaded PDF." }, 404);
    }
    if (action === "generator" && fields === "action,assessment_id,bundle") {
      const result = prepareAssessmentBundle(input.bundle);
      const attached = result.bundle.paper.pdf_copy ? result
        : prepareAssessmentBundle({ ...result.bundle, paper: { ...result.bundle.paper, pdf_copy: true } });
      await previewAssessment(owner, attached.bundle, attached.hash, assessment_id);
      // Keep the exact artifact available to the Verifier when the private preview adds the PDF attachment flag.
      return saved({ assessment_id, generator_result_id: await saveGeneratorResult(owner, assessment_id, result) });
    }
    if (action === "verifier" && fields === "action,assessment_id,assessment_json,scorecard,verifier_version" && isVerifierVersion(input.verifier_version)) {
      const data = prepareVerifierResult(input.assessment_json, input.scorecard);
      return saved({ verification_id: await saveVerifierResult(owner, assessment_id, input.verifier_version, data) });
    }
    return reply({ error: "Unknown or invalid private evaluation operation." }, 400);
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : "JumpServe could not save the private evaluation." }, 409);
  }
}
