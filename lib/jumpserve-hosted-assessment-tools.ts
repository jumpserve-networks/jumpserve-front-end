import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { parsePrimaryClaimInventory } from "@/lib/assessment-primary-claims";
import { isWizardId, parseWizardAnswer, parseWizardState } from "@/lib/hosted-assessment-wizard";
import {
  answerHostedAssessmentQuestion, answerUploadedAssessmentExtension, continueHostedAssessment,
  queueUploadedAssessment, readAssessmentPreview, readHostedAssessmentWizard,
  readLocalAssessmentSource, readUploadedAssessmentProgress, readUploadedWorkerHistory, reserveLocalAssessmentSource,
} from "@/lib/jumpserve-mcp-store";
import { DEFAULT_EXPERIMENT_MINUTES, isExperimentMinutes, isPaperSha256, isWorkerTelemetryTimestamp,
  MAX_EXPERIMENT_MINUTES } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from "@/lib/research-paper-upload";
import { researchAssessmentStepPath } from "@/lib/research-pathways";
import { workerHistoryLabel } from "@/lib/uploaded-worker-history";

type HostedAssessmentTool = {
  definition: Tool;
  call: (id: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

const idSchema = { type: "string", format: "uuid" } as const;
const minutesSchema = { type: "integer", minimum: 1, maximum: MAX_EXPERIMENT_MINUTES } as const;

export function hostedAssessmentTools(owner: string, origin: string): HostedAssessmentTool[] {
  const url = (id: string, step: Parameters<typeof researchAssessmentStepPath>[1]) =>
    new URL(researchAssessmentStepPath(id, step), origin).href;

  function tool(name: string, description: string, properties: Tool["inputSchema"]["properties"], required: string[],
    call: HostedAssessmentTool["call"], readOnly = false): HostedAssessmentTool {
    const fields = { assessment_id: idSchema, ...properties };
    return {
      definition: { name, description,
        inputSchema: { type: "object", additionalProperties: false, properties: fields, required: ["assessment_id", ...required] },
        annotations: readOnly ? { readOnlyHint: true } : { destructiveHint: false, idempotentHint: true },
      },
      async call(id, args) {
        if (Object.keys(args).some(key => !Object.hasOwn(fields, key)) || required.some(key => !Object.hasOwn(args, key))) {
          throw new Error("Invalid arguments for this hosted assessment tool.");
        }
        return call(id, args);
      },
    };
  }

  return [
    tool("prepare_hosted_assessment",
      "Prepare Step 1 for a private hosted assessment. Generate a new UUID and reuse it if retrying this request. Pass either the PDF SHA-256 and byte count or an existing assessment ID in your account to reuse its original PDF. If pending, PUT the original PDF bytes to upload_url with Content-Type application/pdf and x-upsert false. Keep the signed URL private.",
      { source_assessment_id: idSchema, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        byte_count: { type: "integer", minimum: 1, maximum: LOCAL_ASSESSMENT_PDF_MAX_BYTES } }, [], async (id, args) => {
        const { source_assessment_id: sourceId, sha256, byte_count: bytes } = args;
        let source;
        if (isResearchId(sourceId) && sourceId !== id && sha256 === undefined && bytes === undefined) {
          source = await readLocalAssessmentSource(owner, sourceId);
          if (!source) throw new Error("The original PDF was not found in your account.");
        } else if (sourceId === undefined && isPaperSha256(sha256) && typeof bytes === "number" &&
          Number.isSafeInteger(bytes) && bytes > 0 && bytes <= LOCAL_ASSESSMENT_PDF_MAX_BYTES) {
          source = { sha256, byte_count: bytes };
        } else {
          throw new Error("Pass the PDF SHA-256 and byte count or a different assessment ID from your account.");
        }
        const ticket = await reserveLocalAssessmentSource(owner, id, source);
        if (!ticket) throw new Error("This assessment ID is unavailable for the selected PDF.");
        return { assessment_id: id, status: ticket.status, ...(ticket.status === "pending" && { upload_url: ticket.uploadUrl }) };
      }),
    tool("start_hosted_assessment",
      "Start Step 2, Paper Breakdown, for the verified PDF in this account after the owner requests it. The run stays private and stops at the Step 2 approval gate. Reuse the same ID and limit if the response is uncertain. A new run requires a new ID.",
      { max_experiment_minutes: { ...minutesSchema, default: DEFAULT_EXPERIMENT_MINUTES } }, [], async (id, args) => {
        const minutes = args.max_experiment_minutes === undefined ? DEFAULT_EXPERIMENT_MINUTES : args.max_experiment_minutes;
        if (!isExperimentMinutes(minutes)) throw new Error("Enter a valid maximum experiment time in minutes.");
        if (!await readLocalAssessmentSource(owner, id)) throw new Error("The verified PDF was not found in your account.");
        const status = await queueUploadedAssessment(owner, id, "private", minutes);
        if (status === "visibility_conflict" || status === "experiment_time_conflict") {
          throw new Error("This assessment already has different run settings. Read its current status or prepare a new ID.");
        }
        if (!status) throw new Error("JumpServe could not queue the paper breakdown.");
        return { assessment_id: id, status, assessment_url: url(id, status === "completed" ? "results" : "breakdown") };
      }),
    tool("get_hosted_assessment",
      "Read the current step, latest page of worker activity, outstanding questions, breakdown and experiment plan for an assessment in your account. Use this to verify a start or approval before retrying an uncertain request.",
      {}, [], async id => {
        const progress = await readUploadedAssessmentProgress(owner, id);
        if (!progress) throw new Error("This hosted assessment was not found in your account.");
        const [wizard, history] = await Promise.all([
          readHostedAssessmentWizard(owner, id), readUploadedWorkerHistory(owner, id, { page: "last" }).catch(() => null),
        ]);
        const state = parseWizardState(wizard?.state);
        const step = progress.status === "completed" ? "results" : progress.wizard_step === 4 ? "execution"
          : progress.wizard_step === 3 ? "implementation" : "breakdown";
        return { assessment_id: id, assessment_url: url(id, step), ...progress,
          overview: state.overview ?? null,
          claims: wizard?.claims.length ? parsePrimaryClaimInventory(wizard.claims) : [],
          experiments: state.experiments ?? [],
          questions: Object.values(state.questions ?? {}).filter(question => !Object.hasOwn(state.answers, question.id)),
          recent_worker_activity: history?.entries.filter(entry => entry !== null)
            .map(entry => ({ ...entry, label: workerHistoryLabel(entry) })) ?? null };
      }, true),
    tool("continue_hosted_assessment",
      "Approve a completed Step 2 to start Step 3, or a completed Step 3 to start Step 4. Call only after the owner explicitly approves the corresponding step. Pass the step being approved. Unanswered questions block the transition.",
      { from_step: { type: "integer", enum: [2, 3] } }, ["from_step"], async (id, args) => {
        const step = args.from_step;
        if (step !== 2 && step !== 3) throw new Error("Approve Step 2 or Step 3.");
        if (!await continueHostedAssessment(owner, id, step)) throw new Error("This assessment step is not ready to continue in your account.");
        return { assessment_id: id, status: "accepted", approved_step: step, next_step: step + 1,
          assessment_url: url(id, step === 2 ? "implementation" : "execution") };
      }),
    tool("answer_hosted_assessment_question",
      "Save one reply supplied by the owner to an outstanding question. Pass null only when the owner says the information is unavailable. The paused step resumes when its required replies have been saved.",
      { question_id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$" },
        reply: { anyOf: [{ type: "string", maxLength: 2000 }, { type: "null" }] } }, ["question_id", "reply"], async (id, args) => {
        const text = parseWizardAnswer(args.reply);
        if (!isWizardId(args.question_id) || text === undefined) throw new Error("Enter a valid question ID and reply without credentials.");
        const answer = await answerHostedAssessmentQuestion(owner, id, args.question_id, text);
        if (!answer || answer.conflict) throw new Error("This question is unavailable or already has a different reply.");
        return { assessment_id: id, question_id: args.question_id, status: "saved", answered_at: answer.answered_at };
      }),
    tool("answer_hosted_assessment_extension",
      "Record the owner’s explicit time decision for the current Step 4 extension request. Use the exact request timestamp from get_hosted_assessment. Pass zero to finish with saved evidence or a positive number of additional minutes to resume.",
      { requested_at: { type: "string", format: "date-time" }, additional_minutes: { ...minutesSchema, minimum: 0 } },
      ["requested_at", "additional_minutes"], async (id, args) => {
        const { requested_at: requestedAt, additional_minutes: minutes } = args;
        if (!isWorkerTelemetryTimestamp(requestedAt) || (minutes !== 0 && !isExperimentMinutes(minutes))) {
          throw new Error("Enter the current extension request timestamp and a valid time decision.");
        }
        const status = await answerUploadedAssessmentExtension(owner, id, requestedAt, minutes);
        if (status !== "accepted") throw new Error("This extension request is unavailable or exceeds the allowed experiment time.");
        return { assessment_id: id, status, assessment_url: url(id, "execution") };
      }),
    tool("get_hosted_assessment_results",
      "Read the saved Step 5 summary, claim outcomes and limitations for a completed assessment in your account.", {}, [], async id => {
        const saved = await readAssessmentPreview(owner, id);
        if (!saved) throw new Error("No completed assessment results were found in your account.");
        const { paper, summary, claims, limitations, runs } = saved.bundle;
        return { assessment_id: id, assessment_url: url(id, "results"), title: paper.title,
          summary, claims, limitations, measurement_runs: runs.length };
      }, true),
  ];
}
