import { BoundedBodyError, isOpaqueCredential, mcpConfig, MCP_DOWNLOAD_SCOPE, MCP_HOSTED_ASSESSMENT_SCOPE, MCP_SCOPE, MCP_TRAINING_SCOPE, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { connectorActor, connectorMayDownloadSource, connectorMayRunHostedAssessments, connectorMayStartTraining, getSkillInstructions, localAssessmentSourceTicket, previewAssessment, queueUploadedAssessment, readLocalAssessmentSource, readUploadedAssessmentProgress, reserveLocalAssessmentSource, saveCoachReport, saveGeneratorResult, saveVerifierResult, submitAssessment, uploadedAssessmentCoordinator, uploadedAssessmentStartsEnabled } from "@/lib/jumpserve-mcp-store";
import { isAssessmentPdfDownloadRequest, isHostedAssessmentRequest, isTrainingBatchStartRequest, isUploadedAssessmentWriteRequest, isVerifierSaveRequest, serveJumpServeTools } from "@/lib/jumpserve-mcp-server";
import { hostedAssessmentTools } from "@/lib/jumpserve-hosted-assessment-tools";
import { isPaperSha256 } from "@/lib/local-assessment-source";
import { MAX_VERIFIER_REQUEST_BYTES } from "@/lib/jumpserve-verification";
import { getSyntheticBatchConfiguration, getTrainingBatchHistorySource, readTrainingBatch, requestSyntheticBatchStart, TrainingSetSelectionConflict } from "@/lib/synthetic-batch-server";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const config = mcpConfig();
  if (!config) return new Response(null, { status: 404 });
  const origin = request.headers.get("origin");
  if (origin && origin !== config.issuer) return new Response(null, { status: 403 });
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
  function unauthorized() {
    return new Response(null, { status: 401, headers: {
      "WWW-Authenticate": `Bearer resource_metadata="${config?.metadata}", scope="${MCP_DOWNLOAD_SCOPE}"`,
      "Cache-Control": "no-store",
    } });
  }
  if (!isOpaqueCredential(token)) return unauthorized();
  let actor;
  try {
    actor = await connectorActor(token, config.resource);
  } catch {
    return new Response(null, { status: 503 });
  }
  if (!actor) return unauthorized();
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415 });
  }
  let body: unknown;
  let exceedsAssessmentLimit = false;
  try {
    const json = await readBoundedBody(request, MAX_VERIFIER_REQUEST_BYTES);
    exceedsAssessmentLimit = Buffer.byteLength(json) > 600_000;
    body = JSON.parse(json);
    if (exceedsAssessmentLimit && !isVerifierSaveRequest(body)) throw new BoundedBodyError(413);
  } catch (error) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request body." } },
      { status: error instanceof BoundedBodyError ? error.status : exceedsAssessmentLimit ? 413 : 400 });
  }
  const hostedAssessments = uploadedAssessmentStartsEnabled() ? hostedAssessmentTools(actor, config.issuer) : undefined;
  if (hostedAssessments && isHostedAssessmentRequest(body, hostedAssessments)) {
    try {
      if (!await connectorMayRunHostedAssessments(token, config.resource)) return new Response(null, { status: 403, headers: {
        "WWW-Authenticate": `Bearer error="insufficient_scope", resource_metadata="${config.metadata}", scope="${MCP_SCOPE} ${MCP_HOSTED_ASSESSMENT_SCOPE}"`,
        "Cache-Control": "no-store",
      } });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  let sourceAccess: Promise<boolean> | undefined;
  const mayDownload = () => sourceAccess ??= connectorMayDownloadSource(token, config.resource);
  if (isAssessmentPdfDownloadRequest(body)) {
    try {
      if (!await mayDownload()) return new Response(null, { status: 403, headers: {
        "WWW-Authenticate": `Bearer error="insufficient_scope", resource_metadata="${config.metadata}", scope="${MCP_DOWNLOAD_SCOPE}"`,
        "Cache-Control": "no-store",
      } });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  let trainingConfiguration = null;
  if (isTrainingBatchStartRequest(body)) {
    trainingConfiguration = getSyntheticBatchConfiguration();
    if (!trainingConfiguration || trainingConfiguration.ownerId !== actor) {
      return Response.json({ error: "Only the configured batch owner can start training batches." },
        { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    try {
      if (!await connectorMayStartTraining(token, config.resource)) return new Response(null, { status: 403, headers: {
        "WWW-Authenticate": `Bearer error="insufficient_scope", resource_metadata="${config.metadata}", scope="${MCP_SCOPE} ${MCP_TRAINING_SCOPE}"`,
        "Cache-Control": "no-store",
      } });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  const uploadOwner = uploadedAssessmentCoordinator();
  const smokeSha256 = process.env.JUMPSERVE_UPLOAD_SMOKE_SHA256;
  const smokeEnabled = !!uploadOwner && isPaperSha256(smokeSha256);
  let authorizedSmokeTest = false;
  if (isUploadedAssessmentWriteRequest(body)) {
    if (!smokeEnabled || actor !== uploadOwner) {
      return Response.json({ error: "The configured training owner can run the uploaded-assessment smoke test." },
        { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    try {
      authorizedSmokeTest = await connectorMayStartTraining(token, config.resource);
      if (!authorizedSmokeTest) return new Response(null, { status: 403, headers: {
        "WWW-Authenticate": `Bearer error="insufficient_scope", resource_metadata="${config.metadata}", scope="${MCP_SCOPE} ${MCP_TRAINING_SCOPE}"`,
        "Cache-Control": "no-store",
      } });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  const response = await serveJumpServeTools(request, body, config.issuer, {
    hostedAssessments,
    getInstructions: getSkillInstructions,
    download: async id => {
      if (!await mayDownload()) throw new Error("Reconnect the JumpServe plugin to allow downloading Step 1 PDFs.");
      return localAssessmentSourceTicket(actor, id, 180);
    },
    preview: ({ bundle, hash }, assessmentId) => previewAssessment(actor, bundle, hash, assessmentId),
    saveGenerator: (data, assessmentId) => saveGeneratorResult(actor, assessmentId, data),
    saveVerifier: (data, assessmentId, version) => saveVerifierResult(actor, assessmentId, version, data),
    saveCoach: data => saveCoachReport(actor, data),
    submit: id => submitAssessment(actor, id),
    getTrainingBatch: async id => {
      const source = getTrainingBatchHistorySource();
      if (!source) throw new Error("Training batch history is unavailable.");
      try {
        return await readTrainingBatch(source, id, actor);
      } catch {
        throw new Error("Training batch progress could not be loaded.");
      }
    },
    startTrainingBatch: async (requestId, trainingSet) => {
      if (!trainingConfiguration) throw new Error("Training batch start is unavailable.");
      try {
        return await requestSyntheticBatchStart({ ...trainingConfiguration, trainingSet }, requestId);
      } catch (error) {
        if (error instanceof TrainingSetSelectionConflict) throw error;
        throw new Error("The training batch request could not be confirmed. Retry with the same request_id.");
      }
    },
    ...(uploadOwner ? { uploadedAssessments: {
      prepare: async (id, source) => {
        if (!authorizedSmokeTest || source.sha256 !== smokeSha256) throw new Error("This PDF is outside the configured smoke test.");
        const ticket = await reserveLocalAssessmentSource(actor, id, source);
        if (!ticket) throw new Error("This assessment ID is unavailable for the selected PDF.");
        return ticket.status === "stored" ? ticket : { status: "pending" as const, upload_url: ticket.uploadUrl };
      },
      start: async id => {
        if (!authorizedSmokeTest) throw new Error("Smoke-test start is unavailable.");
        const source = await readLocalAssessmentSource(actor, id);
        if (!source || source.sha256 !== smokeSha256) throw new Error("Upload the configured smoke-test PDF before starting.");
        const status = await queueUploadedAssessment(actor, id);
        if (!status) throw new Error("JumpServe could not queue the smoke test.");
        return status;
      },
      get: id => readUploadedAssessmentProgress(actor, id),
    } } : {}),
  });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

export function GET() {
  return new Response(null, { status: mcpConfig() ? 405 : 404, headers: { Allow: "POST" } });
}

export const DELETE = GET;
