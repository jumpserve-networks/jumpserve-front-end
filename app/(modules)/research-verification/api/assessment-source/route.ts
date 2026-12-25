import { getGoogleUser, requireGoogleUser } from "@/lib/auth";
import { BoundedBodyError, isOpaqueCredential, mcpConfig, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { answerUploadedAssessmentExtension, connectorActor, localAssessmentSourceDownload, queueUploadedAssessment, readLocalAssessmentSource, readLocalAssessmentSourceTitle, readPublicUploadedAssessmentProgress, readUploadedAssessmentProgress, readUploadedAssessmentStatus, readUploadedWorkerHistory, reserveLocalAssessmentSource, uploadedAssessmentStartsEnabled } from "@/lib/jumpserve-mcp-store";
import { DEFAULT_EXPERIMENT_MINUTES, EXPERIMENT_TIME_ERROR, isAssessmentVisibility, isExperimentMinutes, isPaperSha256, isWorkerTelemetryTimestamp, localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from "@/lib/research-paper-upload";
import { WORKER_HISTORY_DISPLAY_PAGE_SIZE } from "@/lib/uploaded-worker-history";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const failure = (error: string, status: number) => Response.json({ error }, { status, headers });

export async function POST(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const cli = isOpaqueCredential(token);
  const config = cli ? mcpConfig() : null;
  let ownerId;
  try {
    ownerId = cli ? config && await connectorActor(token, config.cliResource)
      : token && (await getGoogleUser(token))?.id;
  } catch {
    return failure("JumpServe could not verify your sign-in. Try again.", 503);
  }
  if (!ownerId) return failure("Sign in with Google to upload a paper.", 401);
  if (!cli && !uploadedAssessmentStartsEnabled()) return failure("Hosted assessment starts are unavailable.", 404);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return failure("A JSON request is required.", 415);
  }

  let body;
  try {
    body = JSON.parse(await readBoundedBody(request, 512));
  } catch (error) {
    return failure("Invalid PDF upload request.", error instanceof BoundedBodyError ? error.status : 400);
  }
  if (body?.action === "answer_time_extension") {
    if (cli) return failure("Sign in with Google to respond to the time extension.", 403);
    if (Object.keys(body).sort().join(",") !== "action,additional_minutes,assessment_id,requested_at" ||
        !isResearchId(body.assessment_id) || !isWorkerTelemetryTimestamp(body.requested_at) ||
        (body.additional_minutes !== 0 && !isExperimentMinutes(body.additional_minutes))) {
      return failure("A valid time extension decision is required.", 400);
    }
    try {
      const result = await answerUploadedAssessmentExtension(ownerId, body.assessment_id, body.requested_at, body.additional_minutes);
      if (result === "accepted") return Response.json({ status: "accepted" }, { headers });
      if (result === "invalid_time") return failure(EXPERIMENT_TIME_ERROR, 400);
      return result === null ? failure("Assessment run not found.", 404)
        : failure("This time extension request is no longer pending.", 409);
    } catch {
      return failure("JumpServe could not confirm your time extension decision. Try again.", 503);
    }
  }
  const isStart = body?.action === "start";
  const fields = Object.keys(body ?? {}).filter(key => !isStart || (key !== "visibility" && key !== "max_experiment_minutes")).sort().join(",");
  if (fields !== "action,assessment_id,byte_count,sha256" || !isResearchId(body?.assessment_id) ||
      !isPaperSha256(body.sha256) || !Number.isInteger(body.byte_count) ||
      body.byte_count < 1 || body.byte_count > LOCAL_ASSESSMENT_PDF_MAX_BYTES) {
    return failure("A valid assessment ID and PDF metadata are required.", 400);
  }
  if (body.visibility !== undefined && !isAssessmentVisibility(body.visibility)) {
    return failure("Choose Public or Private for this assessment.", 400);
  }
  const maxExperimentMinutes = body.max_experiment_minutes === undefined ? DEFAULT_EXPERIMENT_MINUTES : body.max_experiment_minutes;
  if (!isExperimentMinutes(maxExperimentMinutes)) return failure(EXPERIMENT_TIME_ERROR, 400);

  const { action, assessment_id, sha256, byte_count } = body;
  try {
    if (action === "reserve") {
      const ticket = await reserveLocalAssessmentSource(ownerId, assessment_id, { sha256, byte_count });
      if (!ticket) return failure("This assessment ID is unavailable for the selected PDF.", 409);
      if (ticket.status === "stored") return Response.json(ticket, { headers });
      return Response.json(cli ? { status: ticket.status, upload_url: ticket.uploadUrl }
        : { status: ticket.status, path: ticket.path, token: ticket.token }, { headers });
    }
    if (action === "verify" || action === "start") {
      if (action === "start" && cli) {
        return failure("Hosted assessment starts are unavailable.", 404);
      }
      const source = await readLocalAssessmentSource(ownerId, assessment_id);
      if (!source || source.sha256 !== sha256 || source.byte_count !== byte_count) {
        return failure("JumpServe could not verify the uploaded PDF. Retry with the same file.", 404);
      }
      if (action === "verify") return Response.json({ status: "ready" }, { headers });
      const status = await queueUploadedAssessment(ownerId, assessment_id, body.visibility, maxExperimentMinutes);
      if (status === "visibility_conflict") return failure("This assessment already started with a different visibility. Open it to see its progress.", 409);
      if (status === "experiment_time_conflict") return failure("This assessment already started with a different experiment time limit. Open it to see its progress.", 409);
      return status ? Response.json({ status }, { status: 202, headers }) : failure("PDF unavailable.", 404);
    }
    return failure("Unknown PDF upload operation.", 400);
  } catch {
    return failure("Private PDF storage is temporarily unavailable. Try again.", 503);
  }
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const assessmentId = params.get("assessment_id");
  if (!isResearchId(assessmentId)) return failure("A valid assessment ID is required.", 400);
  const action = params.get("action");
  if (action === "status" || action === "title" || action === "progress" || action === "worker-history") {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return failure("Sign in with Google to check the assessment.", 401);
    try {
      const owner = await getGoogleUser(token);
      if (!owner) return failure("Sign in with Google to check the assessment.", 401);
      if (action === "worker-history") {
        const cursor = (key: string) => params.has(key) ? Number(params.get(key)) : undefined;
        const before = cursor("before");
        const after = cursor("after");
        const pageParam = params.get("page");
        const page = pageParam === null || pageParam === "last" ? pageParam ?? undefined
          : /^\d+$/.test(pageParam) ? Number(pageParam) : NaN;
        if ((typeof page === "number" && !Number.isSafeInteger((page + 1) * WORKER_HISTORY_DISPLAY_PAGE_SIZE)) ||
            (page !== undefined && (before !== undefined || after !== undefined))) {
          return failure("Invalid worker history page.", 400);
        }
        if ((before !== undefined && after !== undefined) ||
            [before, after].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1))) {
          return failure("Invalid worker history cursor.", 400);
        }
        const history = await readUploadedWorkerHistory(owner.id, assessmentId, { before, after, page });
        return history ? Response.json(history, { headers }) : failure("Assessment run not found.", 404);
      }
      if (action === "title") {
        const paper = await readLocalAssessmentSourceTitle(owner.id, assessmentId);
        return paper ? Response.json(paper, { headers }) : failure("Private PDF not found.", 404);
      }
      if (action === "progress") {
        const progress = params.get("scope") === "public"
          ? await readPublicUploadedAssessmentProgress(assessmentId)
          : await readUploadedAssessmentProgress(owner.id, assessmentId);
        return progress ? Response.json(progress, { headers }) : failure("Assessment run not found.", 404);
      }
      const status = await readUploadedAssessmentStatus(owner.id, assessmentId);
      return status ? Response.json({ status }, { headers }) : failure("Assessment run not found.", 404);
    } catch {
      return failure(action === "title" ? "Paper title is temporarily unavailable."
        : action === "worker-history" ? "Worker activity history is temporarily unavailable." : "Assessment status is temporarily unavailable.", 503);
    }
  }
  const owner = await requireGoogleUser(localAssessmentSourcePage(assessmentId));
  try {
    const url = await localAssessmentSourceDownload(owner.id, assessmentId);
    return url ? new Response(null, { status: 303, headers: { ...headers, Location: url } })
      : failure("Private PDF not found.", 404);
  } catch {
    return failure("Private PDF storage is temporarily unavailable. Try again.", 503);
  }
}
