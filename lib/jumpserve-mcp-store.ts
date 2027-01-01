import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { isAssessmentChatPrompt, type AssessmentChatStep } from "@/lib/assessment-chat";
import { parseRunEvidenceWrite, runEvidencePage, RUN_EVIDENCE_PAGES_PER_OBJECT, type RunEvidenceIndex } from "@/lib/assessment-chat-evidence";
import { assessmentMissingDependencies } from "@/lib/assessment-dependencies";
import { parseWizardState, type WizardQuestion } from "@/lib/hosted-assessment-wizard";
import { isUploadedAssessmentStatus } from "@/lib/local-assessment-source";
import { createStaticClient } from "@/lib/supabase/server";
import { paperIntakeCredentials } from "@/lib/paper-intake-credentials";
import { canonicalJson, prepareAssessmentBundle, type AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { ASSESSMENT_MATERIALS_BUCKET, assertMaterialsTarget, githubMaterialRepository, type MaterialFile, type Materials, type MaterialsReceipt, type MaterialsSnapshot } from "@/lib/assessment-materials";
import { downloadRepositorySnapshot } from "@/lib/assessment-materials-github";
import { parsePrimaryClaimInventory, preparePrimaryClaimCoverage, type PrimaryClaim } from "@/lib/assessment-primary-claims";
import { clientInfo, credentialHash, isRegisteredClientId, MCP_DOWNLOAD_SCOPE, MCP_HOSTED_ASSESSMENT_SCOPE, MCP_SCOPE, MCP_TRAINING_SCOPE, opaqueCredential } from "@/lib/jumpserve-mcp-oauth";
import { DEFAULT_EXPERIMENT_MINUTES, isExperimentMinutes, isPaperSha256, isUploadedAssessmentActivityKind, isUploadedAssessmentCheckpointStatus, isWorkerTelemetryTimestamp, localAssessmentSourceFilename, PAPER_UPLOAD_BUCKET, uploadedAssessmentStages, type AssessmentVisibility, type InProgressAssessment, type LocalAssessmentSource, type PublicInProgressAssessment, type UploadedAssessmentCheckpointStatus, type UploadedAssessmentRunProgress, type UploadedAssessmentStage, type UploadedAssessmentStatus, type UploadedAssessmentTelemetry } from "@/lib/local-assessment-source";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from "@/lib/research-paper-upload";
import { encodeAssessmentCursor, newestAssessmentFirst, type AssessmentCursor } from "@/lib/research-assessment-cursor";
import { isResearchId } from "@/lib/research-experiment-queue";
import { parseUploadedWorkerSummary, type UploadedWorkerSummary } from "@/lib/uploaded-worker-summary";
import { parseWorkerHistoryEntry, WORKER_HISTORY_DISPLAY_PAGE_SIZE, WORKER_HISTORY_PAGE_SIZE, type WorkerHistoryPage, type WorkerHistoryWrite } from "@/lib/uploaded-worker-history";
import type { PublishedSkillInstructions, SkillInstructionRevision, SkillRole } from "@/lib/jumpserve-skill-instructions";
import { ASSESSMENT_PAGE_SIZE, validPaperAuthors, validPaperTitle, type AssessmentCatalogScope, type AssessmentParent, type ClaimCounts, type PaperCatalog } from "@/lib/research-paper-catalog";
import type { prepareGeneratorResult, prepareVerifierResult, VerifierScorecard } from "@/lib/jumpserve-verification";
import type { prepareCoachReport } from "@/lib/jumpserve-coach";

export async function connectorServiceKey() {
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY ||
    (await paperIntakeCredentials())?.supabaseSecret;
  if (!key) throw new Error("JumpServe sharing is unavailable.");
  return key;
}

export async function resolveMcpClient(id: string | null, resource: string) {
  return clientInfo(id, resource, isRegisteredClientId(id) ? await connectorServiceKey() : undefined);
}

async function serviceDatabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw new Error("JumpServe sharing is unavailable.");
  return createClient(url, await connectorServiceKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, options) => fetch(url, { ...options, cache: "no-store", signal: AbortSignal.timeout(10000) }) },
  });
}

const paperObject = (id: string) => `jumpserve-mcp/${id}.pdf`;
const sourceObject = (owner: string, sha256: string) => `local-assessment-sources/${owner}/${sha256}.pdf`;
type PaperStorage = ReturnType<Awaited<ReturnType<typeof serviceDatabase>>["storage"]["from"]>;
type ServiceDatabase = Awaited<ReturnType<typeof serviceDatabase>>;

export async function readAssessmentChatPrompt(step: AssessmentChatStep) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_assessment_chat_prompts")
    .select("prompt").eq("step", step).maybeSingle();
  if (error || !isAssessmentChatPrompt(data?.prompt)) throw new Error("JumpServe could not load the assessment chat prompt.");
  return data.prompt;
}

const runEvidenceObject = (owner: string, assessment: string, digest: string, part: string) =>
  `assessment-run-evidence/${owner}/${assessment}/${digest}/${part}.json`;

export async function archiveUploadedRunEvidence(assessmentId: string, runId: unknown, digest: unknown, input: unknown) {
  const record = parseRunEvidenceWrite(runId, digest, input);
  if (!record) return false;
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_uploaded_assessment_runs")
    .select("owner_id").eq("assessment_id", assessmentId).eq("status", "completed").maybeSingle();
  if (error) throw new Error("JumpServe could not identify the completed run.");
  if (!data) return false;
  const { data: assessment, error: assessmentError } = await db.from("research_skill_submissions")
    .select("bundle").eq("id", assessmentId).eq("owner_id", data.owner_id).not("completed_at", "is", null).maybeSingle();
  if (assessmentError) throw new Error("JumpServe could not match the saved run evidence.");
  if (!assessment || !prepareAssessmentBundle(assessment.bundle).bundle.runs.some(
    run => run.id === record.runId && run.artifact_sha256 === record.digest)) return false;
  const storage = db.storage.from(ASSESSMENT_MATERIALS_BUCKET);
  const path = runEvidenceObject(data.owner_id, assessmentId, record.digest, record.part);
  const contents = JSON.stringify(record.data);
  const saved = await storage.upload(path, Buffer.from(contents), { contentType: "application/octet-stream", upsert: false });
  if (saved.error) {
    const existing = await storage.download(path);
    if (!existing.data || await existing.data.text() !== contents) throw new Error("JumpServe could not archive the run evidence.");
  }
  return true;
}

export async function openAssessmentRunEvidence(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_skill_submissions").select("id")
    .eq("id", assessmentId).eq("owner_id", owner).is("study_id", null).not("completed_at", "is", null).maybeSingle();
  if (error || !data) return null;
  const storage = db.storage.from(ASSESSMENT_MATERIALS_BUCKET);
  async function read(digest: string, part: string) {
    const path = runEvidenceObject(owner, assessmentId, digest, part);
    if (!(await storage.exists(path)).data) return null;
    const { data } = await storage.download(path);
    return data && data.size <= 750_000 ? JSON.parse(await data.text()) : null;
  }
  return async (digest: string, page: number, observation?: number) => {
    if (!isPaperSha256(digest)) return null;
    const index: RunEvidenceIndex | null = await read(digest, "index");
    if (!index) return null;
    if (observation === undefined) {
      return { status: index.status, ...runEvidencePage(JSON.stringify({ command: index.command, testbed: index.testbed,
        observations: index.observations }), page) };
    }
    const entry = index.observations[observation];
    if (!entry || page >= entry.pages) return null;
    const object = Math.floor(page / RUN_EVIDENCE_PAGES_PER_OBJECT);
    const contents = await read(digest, `observation-${observation}-${object}`);
    if (typeof contents?.text !== "string") return null;
    return { sha256: entry.sha256, text: runEvidencePage(contents.text, page % RUN_EVIDENCE_PAGES_PER_OBJECT).text,
      page, next_page: page + 1 < entry.pages ? page + 1 : null };
  };
}

export async function listSkillInstructionRevisions() {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_skill_instruction_history")
    .overrideTypes<SkillInstructionRevision[], { merge: false }>();
  if (error || !Array.isArray(data)) throw new Error("JumpServe could not load the skill instruction history.");
  return data;
}

export async function getSkillInstructions(role: SkillRole, versionId?: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_skill_get_instructions", {
    p_role: role, p_version_id: versionId ?? null,
  }).maybeSingle().overrideTypes<PublishedSkillInstructions, { merge: false }>();
  if (error) throw new Error("JumpServe could not load published skill instructions.");
  if (!data) return null;
  const versionNumber = data.version_number;
  if (data.role !== role || !isResearchId(data.version_id) || (versionId && data.version_id !== versionId) ||
      (versionNumber !== undefined && (!Number.isSafeInteger(versionNumber) || versionNumber < 1)) ||
      typeof data.instructions !== "string" || !data.instructions.trim() || Buffer.byteLength(data.instructions) > 24_000 ||
      createHash("sha256").update(data.instructions).digest("hex") !== data.sha256) {
    throw new Error("JumpServe could not verify the published skill instructions.");
  }
  return { role, version_id: data.version_id, sha256: data.sha256, instructions: data.instructions,
    ...(versionNumber !== undefined && { version_number: versionNumber }) };
}

function matchesPdf(bytes: Buffer, sha256: string) {
  return /^[ \t\r\n\v\f]*%PDF-/.test(bytes.subarray(0, 1024).toString("latin1")) &&
    createHash("sha256").update(bytes).digest("hex") === sha256;
}

async function verifiedPdfBytes(storage: PaperStorage, path: string, sha256: string, size: number) {
  if (!(await storage.exists(path)).data) return null;
  const { data, error } = await storage.download(path);
  if (error || !data) throw new Error("JumpServe could not read the private PDF.");
  if (data.size < 1 || data.size > LOCAL_ASSESSMENT_PDF_MAX_BYTES || data.size !== size) return null;
  const bytes = Buffer.from(await data.arrayBuffer());
  return matchesPdf(bytes, sha256) ? bytes : null;
}

async function verifiedPdfObject(storage: PaperStorage, path: string, sha256: string, size: number) {
  const bytes = await verifiedPdfBytes(storage, path, sha256, size);
  return bytes && { sha256, byte_count: bytes.length };
}

async function sourceIdentity(db: ServiceDatabase, owner: string, assessmentId: string): Promise<LocalAssessmentSource | null> {
  const { data, error } = await db.from("research_skill_sources").select("sha256,byte_count")
    .eq("owner_id", owner).eq("id", assessmentId).maybeSingle();
  if (error) throw new Error("JumpServe could not look up the assessment PDF.");
  return data;
}

async function assessmentWasDeleted(db: ServiceDatabase, assessmentId: string) {
  const { data, error } = await db.rpc("research_assessment_deleted", { p_study: assessmentId });
  if (error && error.code !== "PGRST202") throw new Error("JumpServe could not verify that the assessment is active.");
  return data === true;
}

export async function readLocalAssessmentSource(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const source = await sourceIdentity(db, owner, assessmentId);
  if (!source || await assessmentWasDeleted(db, assessmentId)) return null;
  return verifiedPdfObject(db.storage.from(PAPER_UPLOAD_BUCKET), sourceObject(owner, source.sha256), source.sha256, source.byte_count);
}

export async function readLocalAssessmentSourceTitle(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const source = await sourceIdentity(db, owner, assessmentId);
  if (!source) return null;
  const bytes = await verifiedPdfBytes(db.storage.from(PAPER_UPLOAD_BUCKET),
    sourceObject(owner, source.sha256), source.sha256, source.byte_count);
  if (!bytes) return null;
  const { extractPaperPDFTitle } = await import("@/lib/paper-intake-pdf");
  return { title: await extractPaperPDFTitle(bytes).catch(() => null) };
}

export async function reserveLocalAssessmentSource(owner: string, assessmentId: string, { sha256, byte_count }: LocalAssessmentSource) {
  const db = await serviceDatabase();
  const { error: saveError } = await db.from("research_skill_sources").upsert(
    { id: assessmentId, owner_id: owner, sha256, byte_count }, { onConflict: "id", ignoreDuplicates: true },
  );
  if (saveError) throw new Error("JumpServe could not reserve the assessment ID.");
  const reserved = await sourceIdentity(db, owner, assessmentId);
  if (reserved?.sha256 !== sha256 || reserved.byte_count !== byte_count) return null;

  const storage = db.storage.from(PAPER_UPLOAD_BUCKET);
  const path = sourceObject(owner, sha256);
  if ((await storage.exists(path)).data) return { status: "stored" } as const;
  const { data, error } = await storage.createSignedUploadUrl(path, { upsert: false });
  if (data && !error) return { status: "pending", path, token: data.token, uploadUrl: data.signedUrl } as const;
  // The same PDF may have finished uploading in another tab after the check.
  if ((await storage.exists(path)).data) return { status: "stored" } as const;
  throw new Error("JumpServe could not prepare the private PDF upload.");
}

export async function localAssessmentSourceTicket(owner: string, assessmentId: string, expiresIn = 60) {
  const db = await serviceDatabase();
  const source = await sourceIdentity(db, owner, assessmentId);
  const storage = db.storage.from(PAPER_UPLOAD_BUCKET);
  if (!source || await assessmentWasDeleted(db, assessmentId) ||
      !await verifiedPdfObject(storage, sourceObject(owner, source.sha256), source.sha256, source.byte_count)) return null;
  const filename = localAssessmentSourceFilename(assessmentId);
  const { data, error } = await storage.createSignedUrl(sourceObject(owner, source.sha256), expiresIn, { download: filename });
  if (error || !data) throw new Error("JumpServe could not prepare the private PDF download.");
  return { assessment_id: assessmentId, filename, ...source, download_url: data.signedUrl, expires_in: expiresIn };
}

export async function localAssessmentSourceDownload(owner: string, assessmentId: string) {
  return (await localAssessmentSourceTicket(owner, assessmentId))?.download_url ?? null;
}

export function uploadedAssessmentStartsEnabled() {
  return process.env.JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED === "true";
}

export function uploadedAssessmentCoordinator() {
  const owner = process.env.JUMPSERVE_SYNTHETIC_BATCH_OWNER_ID?.trim();
  return uploadedAssessmentStartsEnabled() && isResearchId(owner) ? owner : null;
}

export async function canCoordinateUploadedAssessments(owner: string, provided: string | null) {
  if (owner !== uploadedAssessmentCoordinator() || !isPaperSha256(provided)) return false;
  const key = process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY ??
    (await paperIntakeCredentials())?.uploadedAssessmentCoordinatorKey;
  return isPaperSha256(key) && timingSafeEqual(Buffer.from(key, "hex"), Buffer.from(provided, "hex"));
}

export async function oldestUnstartedAssessmentSeconds() {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_uploaded_assessment_runs").select("requested_at")
    .eq("status", "queued").is("started_at", null).order("requested_at").limit(1).maybeSingle();
  if (error) throw new Error("JumpServe could not read assessment queue health.");
  if (!data) return 0;
  const requested = Date.parse(data.requested_at);
  if (!Number.isFinite(requested)) throw new Error("Invalid assessment queue timestamp.");
  return Math.max(0, Math.floor((Date.now() - requested) / 1000));
}

export async function readUploadedAssessmentRun(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const read = (columns: string) => db.from("research_uploaded_assessment_runs")
    .select(columns).eq("owner_id", owner).eq("assessment_id", assessmentId).maybeSingle()
    .overrideTypes<{ status: UploadedAssessmentStatus; resumed_from?: string | null }, { merge: false }>();
  let result = await read("status,resumed_from");
  if (result.error?.code === "42703" && /\bresumed_from\b/.test(result.error.message)) result = await read("status");
  const { data, error } = result;
  if (error) throw new Error("JumpServe could not load the assessment run.");
  return data ? { status: data.status, followUp: isResearchId(data.resumed_from) } : null;
}

export async function readUploadedAssessmentStatus(owner: string, assessmentId: string) {
  return (await readUploadedAssessmentRun(owner, assessmentId))?.status ?? null;
}

export async function readHostedAssessmentWizard(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const run = await db.from("research_uploaded_assessment_runs").select("wizard_state")
    .eq("owner_id", owner).eq("assessment_id", assessmentId).maybeSingle();
  if (run.error && run.error.code !== "42703") throw new Error("JumpServe could not load the assessment wizard.");
  if (run.error ? !await readUploadedAssessmentRun(owner, assessmentId) : !run.data) return null;
  const claims = await db.from("research_uploaded_assessment_claims")
    .select("id:claim_id,page,claim,scope,criterion").eq("assessment_id", assessmentId)
    .order("page").order("claim_id").limit(100);
  if (claims.error && claims.error.code !== "42P01") throw new Error("JumpServe could not load the assessment claims.");
  return { state: run.data?.wizard_state, claims: claims.data ?? [] };
}

export async function syncHostedAssessmentWizard(assessmentId: string, lease: string, snapshot: object) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_sync_uploaded_assessment_wizard", {
    p_assessment: assessmentId, p_lease: lease, p_snapshot: snapshot,
  });
  if (error) throw new Error("JumpServe could not synchronize the assessment wizard.");
  return data;
}

export async function readHostedBreakdownLease(assessmentId: string, lease: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_uploaded_assessment_runs")
    .select("guidance_version_id,wizard_state").eq("assessment_id", assessmentId)
    .eq("lease_id", lease).eq("wizard_step", 2).eq("status", "running")
    .gt("lease_expires_at", new Date().toISOString()).maybeSingle();
  if (error) throw new Error("JumpServe could not verify the paper breakdown lease.");
  if (!data || !isResearchId(data.guidance_version_id)) return null;
  const guidance = await getSkillInstructions("generator", data.guidance_version_id);
  return guidance ? { instructions: guidance.instructions, state: parseWizardState(data.wizard_state) } : null;
}

export async function answerHostedAssessmentQuestion(owner: string, assessmentId: string, questionId: string, text: string | null) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_answer_uploaded_assessment_question", {
    p_owner: owner, p_assessment: assessmentId, p_question: questionId, p_text: text,
  });
  if (error) throw new Error("JumpServe could not save the reply.");
  return data;
}

export async function continueHostedAssessment(owner: string, assessmentId: string, step: 2 | 3) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_continue_uploaded_wizard", {
    p_owner: owner, p_assessment: assessmentId, p_step: step,
  });
  if (error) throw new Error("JumpServe could not start the next step.");
  return data === true;
}

export async function finishHostedAssessmentStep(assessmentId: string, lease: string, step: 2 | 3, ready: boolean) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_finish_uploaded_wizard_step", {
    p_assessment: assessmentId, p_lease: lease, p_step: step, p_ready: ready,
  });
  if (error) throw new Error("JumpServe could not finish the current step.");
  return data === true;
}

export function readUploadedAssessmentProgress(owner: string, assessmentId: string) {
  return readUploadedAssessmentProgressBy("owner_id", owner, assessmentId);
}

export function readPublicUploadedAssessmentProgress(assessmentId: string) {
  return readUploadedAssessmentProgressBy("visibility", "public", assessmentId);
}

export async function readUploadedWorkerHistory(owner: string, assessmentId: string, options: { before?: number; after?: number; page?: WorkerHistoryPage } = {}) {
  if (!await readUploadedAssessmentRun(owner, assessmentId)) return null;
  const { before, after, page } = options;
  const last = page === "last";
  const db = await serviceDatabase();
  const table = page === undefined ? "research_uploaded_worker_history" : "research_uploaded_worker_history_chronological";
  let query = db.from(table).select("id,event", last ? { count: "exact" } : {}).eq("assessment_id", assessmentId);
  if (before !== undefined) query = query.lt("id", before);
  if (after !== undefined) query = query.gt("id", after);
  const limit = page === undefined ? WORKER_HISTORY_PAGE_SIZE : WORKER_HISTORY_DISPLAY_PAGE_SIZE;
  if (page === undefined) {
    query = query.order("id", { ascending: after !== undefined }).limit(limit + 1);
  } else {
    query = query.order("occurred_at", { ascending: !last }).order("id", { ascending: !last });
    query = page === "last" ? query.limit(limit) : query.range(page * limit, (page + 1) * limit);
  }
  const { data, error, count } = await query;
  if (error) {
    if (page === undefined && (error.code === "42P01" || error.code === "PGRST205")) return { entries: [], hasMore: false };
    throw new Error("JumpServe could not load worker activity history.");
  }
  let rows = data.slice(0, limit);
  let lastPage: number | undefined;
  if (last) {
    if (count === null) throw new Error("JumpServe could not count worker activity history.");
    lastPage = Math.max(0, Math.ceil(count / limit) - 1);
    // Keep the same page boundaries as when paging forward from the oldest event.
    rows = data.slice(0, count - lastPage * limit).reverse();
  }
  const entries = rows.map(parseWorkerHistoryEntry);
  if (entries.some(entry => !entry)) throw new Error("JumpServe received invalid worker activity history.");
  return { entries, hasMore: data.length > limit, ...(lastPage === undefined ? {} : { page: lastPage }) };
}

async function readUploadedAssessmentProgressBy(column: "owner_id" | "visibility", value: string, assessmentId: string) {
  const db = await serviceDatabase();
  const baseColumns = "status,requested_at,started_at,finished_at,milestones";
  const read = (columns: string) => db.from("research_uploaded_assessment_runs").select(columns)
    .eq(column, value).eq("assessment_id", assessmentId).maybeSingle()
    .overrideTypes<UploadedAssessmentRunProgress & { worker_activity_kind?: string | null; worker_activity_at?: string | null;
      wizard_questions?: unknown; wizard_answers?: unknown;
      worker_summary_lease_id?: string | null; lease_id?: string | null }, { merge: false }>();
  const telemetryColumns = `${baseColumns},worker_heartbeat_at,worker_activity_kind,worker_activity_at`;
  let summaryColumns = column === "owner_id" ? ",worker_summary,worker_summary_lease_id,lease_id" : "";
  let wizardColumns = column === "owner_id" ? ",wizard_questions:wizard_state->questions,wizard_answers:wizard_state->answers" : "";
  let stepColumn = column === "owner_id" ? ",wizard_step" : "";
  const readProgress = async (columns: string) => {
    for (;;) {
      const response = await read(columns + summaryColumns + wizardColumns + stepColumn);
      if (response.error?.code !== "42703") return response;
      const message = response.error.message;
      if (wizardColumns && /\bwizard_state\b/.test(message)) wizardColumns = "";
      else if (stepColumn && /\bwizard_step\b/.test(message)) stepColumn = "";
      else if (summaryColumns && /\bworker_summary(?:_lease_id)?\b/.test(message)) summaryColumns = "";
      else return response;
    }
  };
  const checkpointColumns = `${telemetryColumns},max_experiment_minutes,last_checkpoint_saved_at,checkpoint_status`;
  let response = await readProgress(checkpointColumns + (column === "owner_id" ? ",experiment_extension_requested_at" : ""));
  if (response.error?.code === "42703" && /\bexperiment_extension_requested_at\b/.test(response.error.message)) {
    response = await readProgress(checkpointColumns);
  }
  if (response.error?.code === "42703") {
    response = await readProgress(`${telemetryColumns},max_experiment_minutes`);
  }
  if (response.error?.code === "42703" && /\bmax_experiment_minutes\b/.test(response.error.message)) {
    response = await readProgress(telemetryColumns);
  }
  if (response.error?.code === "42703" && /\bworker_(heartbeat_at|activity_kind|activity_at)\b/.test(response.error.message)) {
    response = await readProgress(baseColumns);
  }
  const { data, error } = response;
  if (error) throw new Error("JumpServe could not load assessment progress.");
  if (!data) return null;
  const summary = column === "owner_id" ? parseUploadedWorkerSummary(data.worker_summary) : null;
  const { status, requested_at, started_at, finished_at, worker_heartbeat_at, worker_activity_kind, worker_activity_at, max_experiment_minutes } = data;
  let questionStep: WizardQuestion["step"] | undefined;
  if (column === "owner_id" && (status === "queued" || status === "running" || status === "awaiting_inputs") && data.wizard_questions) {
    const { questions, answers } = parseWizardState({ questions: data.wizard_questions, answers: data.wizard_answers ?? {} });
    questionStep = ([2, 3, 4] as const).find(step => Object.values(questions ?? {})
      .some(question => question.step === step && !Object.hasOwn(answers, question.id)));
  }
  const report = column === "owner_id" && status === "completed"
    ? await db.from("research_skill_submissions").select("claims:bundle->claims")
      .eq("owner_id", value).eq("id", assessmentId).not("completed_at", "is", null)
      .abortSignal(AbortSignal.timeout(4000)).maybeSingle()
      .overrideTypes<{ claims: AssessmentBundle["claims"] }, { merge: false }>()
    : null;
  const needsInputs = Array.isArray(report?.data?.claims) &&
    assessmentMissingDependencies({ claims: report.data.claims, runs: [] }).length > 0;
  const milestones: UploadedAssessmentRunProgress["milestones"] = {};
  for (const stage of uploadedAssessmentStages) {
    const at = data.milestones?.[stage];
    if (typeof at === "string" && Number.isFinite(Date.parse(at))) milestones[stage] = at;
  }
  return { status, requested_at, started_at, finished_at, milestones,
    ...(column === "owner_id" && data.wizard_step && { wizard_step: data.wizard_step }),
    ...(questionStep && { wizard_question_step: questionStep }),
    ...(needsInputs && { needs_inputs: true as const }),
    ...(isExperimentMinutes(max_experiment_minutes) && { max_experiment_minutes }),
    ...(column === "owner_id" && status === "awaiting_extension" &&
      isWorkerTelemetryTimestamp(data.experiment_extension_requested_at) &&
      { experiment_extension_requested_at: data.experiment_extension_requested_at }),
    ...(isWorkerTelemetryTimestamp(data.last_checkpoint_saved_at) && { last_checkpoint_saved_at: data.last_checkpoint_saved_at }),
    ...(isUploadedAssessmentCheckpointStatus(data.checkpoint_status) && { checkpoint_status: data.checkpoint_status }),
    ...(summary && { worker_summary: summary,
      worker_summary_current: Boolean(data.lease_id && data.worker_summary_lease_id === data.lease_id) }),
    worker_heartbeat_at: isWorkerTelemetryTimestamp(worker_heartbeat_at) ? worker_heartbeat_at : null,
    latest_activity: isUploadedAssessmentActivityKind(worker_activity_kind) && isWorkerTelemetryTimestamp(worker_activity_at)
      ? { kind: worker_activity_kind, at: worker_activity_at } : null,
  };
}

function inProgressAssessmentQuery(db: ServiceDatabase, owner: string) {
  return db.from("research_uploaded_assessment_runs").select("assessment_id,status,requested_at")
    .eq("owner_id", owner).in("status", ["queued", "running", "awaiting_extension", "awaiting_inputs", "awaiting_continue"]);
}

function publicInProgressAssessmentQuery(db: ServiceDatabase) {
  return db.from("research_uploaded_assessment_runs").select("assessment_id,status,requested_at,owner_id")
    .eq("visibility", "public").in("status", ["queued", "running", "awaiting_extension", "awaiting_inputs", "awaiting_continue"]);
}

type InProgressRow = InProgressAssessment & { owner_id?: string };

async function listInProgressRows(db: ServiceDatabase, owner?: string) {
  const assessments: InProgressRow[] = [];
  const pageSize = 100;
  // Page by immutable ID so a run finishing between reads cannot shift the next page.
  for (;;) {
    const query = (owner === undefined ? publicInProgressAssessmentQuery(db) : inProgressAssessmentQuery(db, owner))
      .order("assessment_id").limit(pageSize);
    const last = assessments.at(-1);
    if (last) query.gt("assessment_id", last.assessment_id);
    const { data, error } = await query.overrideTypes<InProgressRow[], { merge: false }>();
    if (error) throw new Error("JumpServe could not load assessments in progress.");
    assessments.push(...data);
    if (data.length < pageSize) break;
  }
  return assessments.sort((a, b) => Date.parse(b.requested_at) - Date.parse(a.requested_at));
}

export async function listInProgressAssessments(owner: string): Promise<InProgressAssessment[]> {
  return listInProgressRows(await serviceDatabase(), owner);
}

export async function listPublicInProgressAssessments(viewerId?: string): Promise<PublicInProgressAssessment[]> {
  const db = await serviceDatabase();
  const rows = await listInProgressRows(db);
  const names = await assessmentInitiatorNames(db, Array.from(new Set(rows.map(row => row.owner_id).filter(isResearchId))), Boolean(viewerId));
  return rows.map(({ assessment_id, status, requested_at, owner_id }) => ({
    assessment_id, status, requested_at,
    initiated_by: owner_id ? names.get(owner_id) ?? null : null,
    can_view_progress: Boolean(viewerId),
  }));
}

export async function readPublicInProgressPaperTitle(assessmentId: string) {
  const { data, error } = await publicInProgressAssessmentQuery(await serviceDatabase())
    .eq("assessment_id", assessmentId).maybeSingle();
  if (error) throw new Error("JumpServe could not look up the public assessment.");
  return data && isResearchId(data.owner_id) ? readLocalAssessmentSourceTitle(data.owner_id, assessmentId) : null;
}

export function queueUploadedAssessment(owner: string, assessmentId: string): Promise<UploadedAssessmentStatus | null>;
export function queueUploadedAssessment(owner: string, assessmentId: string, visibility: AssessmentVisibility | undefined, maxExperimentMinutes: number):
  Promise<UploadedAssessmentStatus | "visibility_conflict" | "experiment_time_conflict" | null>;
export async function queueUploadedAssessment(owner: string, assessmentId: string, visibility?: AssessmentVisibility, maxExperimentMinutes?: number) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_queue_uploaded_assessment", {
    p_owner: owner, p_assessment: assessmentId, p_visibility: visibility ?? "private",
    p_max_experiment_minutes: maxExperimentMinutes ?? DEFAULT_EXPERIMENT_MINUTES,
  });
  if (error) throw new Error("JumpServe could not queue the assessment.");
  if (maxExperimentMinutes !== undefined && (data === "visibility_conflict" || data === "experiment_time_conflict")) return data;
  return isUploadedAssessmentStatus(data) ? data : null;
}

const materialObject = (owner: string, assessmentId: string, sha256: string) => `${owner}/${assessmentId}/${sha256}`;

export async function assessmentMaterialsAvailable() {
  const db = await serviceDatabase();
  const { error } = await db.from("research_uploaded_assessment_runs").select("supporting_materials").limit(0);
  return !error;
}

export async function assessmentMaterialsContext(owner: string, assessmentId: string, includeFollowUp = false) {
  const db = await serviceDatabase();
  const [source, run, followUp] = await Promise.all([
    sourceIdentity(db, owner, assessmentId),
    storedMaterials(db, assessmentId, owner, false),
    includeFollowUp ? db.from("research_uploaded_assessment_runs").select("assessment_id")
      .eq("owner_id", owner).eq("resumed_from", assessmentId).order("requested_at", { ascending: false }).limit(1)
      .maybeSingle().overrideTypes<{ assessment_id: string }, { merge: false }>() : null,
  ]);
  const snapshot = run?.supporting_materials;
  const receipt: MaterialsReceipt | undefined = snapshot ? {
    fileName: snapshot.file?.name, repository: snapshot.repository,
    snapshotReady: Boolean(snapshot.archive), clarificationProvided: Boolean(snapshot.clarification),
  } : undefined;
  return { available: Boolean(source), resumedFrom: run?.resumed_from ?? null, receipt,
    followUpId: isResearchId(followUp?.data?.assessment_id) ? followUp.data.assessment_id : undefined };
}

export async function reserveAssessmentMaterialFile(owner: string, sourceId: string, assessmentId: string, file: MaterialFile) {
  const db = await serviceDatabase();
  if (!await sourceIdentity(db, owner, sourceId) ||
      (sourceId !== assessmentId && !await readCompletedSkillAssessment(owner, sourceId, true))) return null;
  const storage = db.storage.from(ASSESSMENT_MATERIALS_BUCKET);
  const path = materialObject(owner, assessmentId, file.sha256);
  if ((await storage.exists(path)).data) return { status: "stored" } as const;
  const { data, error } = await storage.createSignedUploadUrl(path, { upsert: false });
  if (error || !data) {
    if ((await storage.exists(path)).data) return { status: "stored" } as const;
    throw new Error("JumpServe could not prepare the private supporting-file upload.");
  }
  return { status: "pending", path, token: data.token } as const;
}

async function storedMaterials(db: ServiceDatabase, assessmentId: string, owner: string, allowMissingSchema = true, includeExperimentTime = false) {
  const fields = "supporting_materials,resumed_from,status,visibility" + (includeExperimentTime ? ",max_experiment_minutes" : "");
  const { data, error } = await db.from("research_uploaded_assessment_runs").select(fields)
    .eq("assessment_id", assessmentId).eq("owner_id", owner).maybeSingle()
    .overrideTypes<{ supporting_materials: MaterialsSnapshot | null; resumed_from: string | null; status: UploadedAssessmentStatus; visibility: AssessmentVisibility | null; max_experiment_minutes?: number | null }, { merge: false }>();
  if (error && (!allowMissingSchema || error.code !== "42703")) throw new Error("JumpServe could not read the assessment inputs.");
  return data;
}

async function storedMaterialMatches(storage: PaperStorage, path: string, file: MaterialFile) {
  if (!(await storage.exists(path)).data) return false;
  const { data, error } = await storage.download(path);
  if (error || !data || data.size !== file.byte_count) return false;
  return createHash("sha256").update(Buffer.from(await data.arrayBuffer())).digest("hex") === file.sha256;
}

export async function queueAssessmentWithMaterials(owner: string, sourceId: string, assessmentId: string,
  materials: Materials, claimIds: string[], visibility: AssessmentVisibility, repositoryToken: string | undefined, maxExperimentMinutes: number) {
  const db = await serviceDatabase();
  const followUp = sourceId !== assessmentId;
  if (!await readLocalAssessmentSource(owner, sourceId)) return null;
  const snapshot: MaterialsSnapshot = { ...materials };
  if (followUp) {
    const assessment = await readCompletedSkillAssessment(owner, sourceId, true);
    if (!assessment) return null;
    const claims = assessment.bundle.claims.filter(claim => claimIds.includes(claim.id) &&
      (claim.outcome === "untested" || claim.outcome === "inconclusive"));
    if (!claims.length || claims.length !== claimIds.length) return "invalid_claims";
    snapshot.target = {
      claims: claims.map(({ id, page, claim, criterion, finding }) => ({ id, page, claim, criterion, previous_finding: finding })),
      experiments: assessment.bundle.wizard?.experiments.flatMap(experiment => {
        const claim_ids = experiment.claim_ids.filter(id => claimIds.includes(id));
        return claim_ids.length ? [{ title: experiment.title, claim_ids, prerequisites: experiment.prerequisites,
          steps: experiment.steps.map(({ title, instructions }) => ({ title, instructions })) }] : [];
      }) ?? [],
    };
  }
  const existing = await storedMaterials(db, assessmentId, owner, false, true);
  if (existing) {
    if (!existing.supporting_materials || existing.resumed_from !== (followUp ? sourceId : null)) return "conflict";
    if (existing.visibility !== visibility) return "visibility_conflict";
    if ((existing.max_experiment_minutes ?? DEFAULT_EXPERIMENT_MINUTES) !== maxExperimentMinutes) return "experiment_time_conflict";
    const { archive, ...saved } = existing.supporting_materials;
    const retry = canonicalJson(saved) === canonicalJson(snapshot);
    // The produced archive is saved with its byte identity solely for worker transfer.
    return retry && (!snapshot.repository || !githubMaterialRepository(snapshot.repository.url) || archive)
      ? existing.status : "conflict";
  }
  const storage = db.storage.from(ASSESSMENT_MATERIALS_BUCKET);
  if (snapshot.file && !await storedMaterialMatches(storage, materialObject(owner, assessmentId, snapshot.file.sha256), snapshot.file)) {
    return "invalid_file";
  }
  if (snapshot.repository && githubMaterialRepository(snapshot.repository.url)) {
    const bytes = await downloadRepositorySnapshot(snapshot.repository, repositoryToken);
    const archive = { name: "repository.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex"), byte_count: bytes.length };
    const path = materialObject(owner, assessmentId, archive.sha256);
    const { error } = await storage.upload(path, bytes, { contentType: "application/octet-stream", upsert: false });
    if (error && !await storedMaterialMatches(storage, path, archive)) throw new Error("JumpServe could not save the private repository snapshot.");
    snapshot.archive = archive;
  }
  const { data, error } = await db.rpc("research_queue_assessment_with_materials", {
    p_owner: owner, p_source: sourceId, p_assessment: assessmentId, p_materials: snapshot,
    p_visibility: visibility, p_max_experiment_minutes: maxExperimentMinutes,
  });
  if (error) throw new Error("JumpServe could not queue the supported assessment.");
  return data as UploadedAssessmentStatus | "conflict" | "visibility_conflict" | "experiment_time_conflict" | null;
}

export async function failUploadedAssessment(assessmentId: string, lease: string) {
  const db = await serviceDatabase();
  const { error } = await db.rpc("research_fail_uploaded_assessment", { p_assessment: assessmentId, p_lease: lease });
  if (error) throw new Error("JumpServe could not record the assessment failure.");
}

export async function requestUploadedAssessmentExtension(assessmentId: string, lease: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_request_uploaded_assessment_extension", {
    p_assessment: assessmentId, p_lease: lease,
  });
  if (error) throw new Error("JumpServe could not pause the assessment for a time extension.");
  return data === true;
}

export async function answerUploadedAssessmentExtension(owner: string, assessmentId: string, requestedAt: string, additionalMinutes: number) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_answer_uploaded_assessment_extension", {
    p_owner: owner, p_assessment: assessmentId, p_requested_at: requestedAt, p_additional_minutes: additionalMinutes,
  });
  if (error) throw new Error("JumpServe could not save the time extension decision.");
  return data as "accepted" | "unavailable" | "invalid_time" | null;
}

export async function recordUploadedAssessmentMilestone(assessmentId: string, lease: string, stage: UploadedAssessmentStage) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_record_uploaded_assessment_milestone", {
    p_assessment: assessmentId, p_lease: lease, p_stage: stage,
  });
  if (error) throw new Error("JumpServe could not record assessment progress.");
  return data === true;
}

export async function recordUploadedAssessmentTelemetry(assessmentId: string, lease: string, telemetry: UploadedAssessmentTelemetry) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_record_uploaded_assessment_telemetry", {
    p_assessment: assessmentId, p_lease: lease, p_heartbeat_at: telemetry.worker_heartbeat_at,
    p_activity_kind: telemetry.latest_activity?.kind ?? null, p_activity_at: telemetry.latest_activity?.at ?? null,
  });
  if (error) throw new Error("JumpServe could not record assessment telemetry.");
  return data === true;
}

export async function recordUploadedWorkerSummary(assessmentId: string, lease: string, summary: UploadedWorkerSummary) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_record_uploaded_worker_summary", {
    p_assessment: assessmentId, p_lease: lease, p_at: summary.at, p_summary: summary,
  });
  if (error) throw new Error("JumpServe could not record the worker summary.");
  return data === true;
}

export async function appendUploadedWorkerHistory(assessmentId: string, lease: string, events: WorkerHistoryWrite[]) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_append_uploaded_worker_history", {
    p_assessment: assessmentId, p_lease: lease, p_events: events,
  });
  if (error) throw new Error("JumpServe could not record worker activity history.");
  return data === true;
}

export async function recordUploadedPrimaryClaims(assessmentId: string, lease: string, input: unknown) {
  const inventory = parsePrimaryClaimInventory(input);
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_record_uploaded_primary_claims", {
    p_assessment: assessmentId, p_lease: lease, p_inventory: inventory,
  });
  if (error) throw new Error("JumpServe could not record the primary claim inventory.");
  return data === true;
}

export async function updateUploadedCheckpoint(assessmentId: string, lease: string, at: string | null,
  state: UploadedAssessmentCheckpointStatus | null, retry: boolean) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_update_uploaded_checkpoint", {
    p_assessment: assessmentId, p_lease: lease, p_at: at, p_state: state, p_retry: retry,
  });
  if (error) throw new Error("JumpServe could not record the assessment checkpoint.");
  return data === true;
}

export async function claimUploadedAssessment(lease: string, supportsMaterials = false, supportsPrimaryClaims = false,
  supportsExperimentTime = false, supportsCheckpoints = false, supportsExtensions = false, supportsStages = false) {
  const active = await getSkillInstructions("generator");
  if (!active?.version_number) throw new Error("Published Generator guidance is unavailable.");
  const db = await serviceDatabase();
  const procedure = supportsCheckpoints ? "research_claim_resumable_uploaded_assessment"
    : supportsExperimentTime ? "research_claim_uploaded_assessment_with_time_limit"
    : supportsPrimaryClaims ? "research_claim_uploaded_assessment_with_claims" : "research_claim_uploaded_assessment";
  const { data, error } = await db.rpc(procedure, {
    p_lease: lease, p_guidance: active.version_id,
    ...(supportsMaterials && !supportsPrimaryClaims && { p_supports_materials: true }),
    ...(supportsExtensions && { p_supports_extensions: true }),
    ...(supportsStages && { p_supports_stages: true }),
  }).maybeSingle().overrideTypes<{ assessment_id: string; owner_id: string; guidance_version_id: string;
    max_experiment_minutes?: number; experiment_deadline_at?: string; checkpoint_attempt?: number;
    experiment_extension_minutes?: number | null; wizard_step?: UploadedAssessmentRunProgress["wizard_step"] | null }, { merge: false }>();
  if (error) throw new Error("JumpServe could not claim the next assessment.");
  if (!data) return null;
  const [source, guidance] = await Promise.all([
    localAssessmentSourceTicket(data.owner_id, data.assessment_id),
    data.guidance_version_id === active.version_id ? active : getSkillInstructions("generator", data.guidance_version_id),
  ]);
  if (!source || !guidance) {
    await failUploadedAssessment(data.assessment_id, lease);
    return null;
  }
  if (supportsExperimentTime && !isExperimentMinutes(data.max_experiment_minutes)) {
    await failUploadedAssessment(data.assessment_id, lease);
    throw new Error("The claimed assessment is missing a valid experiment time limit.");
  }
  const job = { source, guidance, ...(supportsExperimentTime && { max_experiment_minutes: data.max_experiment_minutes }),
    ...(supportsCheckpoints && { experiment_deadline_at: data.experiment_deadline_at, checkpoint_attempt: data.checkpoint_attempt }),
    ...(supportsStages && data.wizard_step && { wizard_step: data.wizard_step }),
    ...(supportsExtensions && { experiment_extension_minutes: data.experiment_extension_minutes }) };
  if (!supportsMaterials) return job;
  try {
    const run = await storedMaterials(db, data.assessment_id, data.owner_id);
    const snapshot = run?.supporting_materials;
    if (!snapshot) return job;
    const { file, archive, ...context } = snapshot;
    const storage = db.storage.from(ASSESSMENT_MATERIALS_BUCKET);
    const files = (await Promise.all(Object.entries({ file, archive }).map(async ([slot, item]) => {
      if (!item) return null;
      const signed = await storage.createSignedUrl(materialObject(data.owner_id, data.assessment_id, item.sha256), 300);
      if (signed.error || !signed.data) throw new Error("JumpServe could not prepare the supporting file download.");
      return { ...item, slot, download_url: signed.data.signedUrl };
    }))).filter(item => item !== null);
    return { ...job, materials: { ...context, files } };
  } catch (error) {
    if (supportsCheckpoints) await updateUploadedCheckpoint(data.assessment_id, lease, null, "recovering", true);
    else await failUploadedAssessment(data.assessment_id, lease);
    throw error;
  }
}

export async function claimUploadedFinalization(assessmentId: string, lease: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_claim_uploaded_finalization", {
    p_assessment: assessmentId, p_lease: lease,
  });
  if (error) throw new Error("JumpServe could not claim the retained assessment for finalization.");
  return data === true;
}

export async function finishUploadedAssessment(assessmentId: string, lease: string, input: unknown, coverageInput?: unknown) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_uploaded_assessment_runs")
    .select("owner_id,status,guidance_version_id,lease_expires_at")
    .eq("assessment_id", assessmentId).eq("lease_id", lease).maybeSingle();
  if (error) throw new Error("JumpServe could not verify the assessment lease.");
  if (!data || (data.status !== "completed" &&
      (data.status !== "running" || Date.parse(data.lease_expires_at) <= Date.now()))) return null;
  const { bundle: artifact } = prepareAssessmentBundle(input);
  const bundle = { ...artifact, paper: { ...artifact.paper, pdf_copy: true as const } };
  const prepared = prepareAssessmentBundle(bundle);
  let coverage;
  if (coverageInput !== undefined) {
    const { data: inventory, error: inventoryError } = await db.from("research_uploaded_assessment_claims")
      .select("id:claim_id,page,claim,scope,criterion").eq("assessment_id", assessmentId)
      .overrideTypes<PrimaryClaim[], { merge: false }>();
    if (inventoryError) throw new Error("JumpServe could not read the primary claim inventory.");
    coverage = preparePrimaryClaimCoverage(parsePrimaryClaimInventory(inventory), coverageInput, bundle);
  }
  if (data.status === "running") {
    const [source, guidance, run] = await Promise.all([
      sourceIdentity(db, data.owner_id, assessmentId),
      getSkillInstructions("generator", data.guidance_version_id),
      storedMaterials(db, assessmentId, data.owner_id),
    ]);
    const pinned = bundle.skill_instructions;
    if (!source || source.sha256 !== bundle.paper.sha256 || source.byte_count !== bundle.paper.byte_count ||
        !guidance || pinned?.source !== "supabase" || pinned.version_id !== guidance.version_id ||
        pinned.sha256 !== guidance.sha256) throw new Error("The Generator result does not match the pinned PDF and guidance.");
    if (run?.supporting_materials?.target) assertMaterialsTarget(run.supporting_materials.target, bundle.claims);
    await attachStepOnePdf(db, data.owner_id, assessmentId, source);
  }
  const { data: id, error: saveError } = await db.rpc(coverage ? "research_finish_uploaded_assessment_with_claims" : "research_finish_uploaded_assessment", {
    p_assessment: assessmentId, p_lease: lease, p_hash: prepared.hash, p_bundle: prepared.bundle,
    ...(coverage && { p_coverage: coverage }),
  });
  if (saveError) throw new Error("JumpServe could not save the uploaded assessment.");
  return typeof id === "string" ? id : null;
}

async function verifiedPdf(db: Awaited<ReturnType<typeof serviceDatabase>>, owner: string, id: string) {
  const { data, error } = await db.from("research_skill_submissions")
    .select("pdf_verified_at").eq("owner_id", owner).eq("id", id).maybeSingle();
  if (error) throw new Error("JumpServe could not check the PDF attachment.");
  return typeof data?.pdf_verified_at === "string";
}

async function attachStepOnePdf(db: ServiceDatabase, owner: string, id: string, source: LocalAssessmentSource) {
  const storage = db.storage.from(PAPER_UPLOAD_BUCKET);
  const path = paperObject(id);
  const attachmentExists = (await storage.exists(path)).data;
  if (attachmentExists && await verifiedPdf(db, owner, id)) return;
  const original = sourceObject(owner, source.sha256);
  if (!await verifiedPdfObject(storage, original, source.sha256, source.byte_count)) {
    throw new Error("Finish uploading the matching PDF in JumpServe Step 1, then retry the saved bundle.");
  }
  // The public download may expose this path. Keep the owner's account ID
  // and the original Step 1 storage path private.
  if (!attachmentExists) {
    const { error } = await storage.copy(original, path);
    if (error && !(await storage.exists(path)).data) throw new Error("JumpServe could not attach the private PDF. Retry the same bundle.");
  }
  if (!await verifiedPdfObject(storage, path, source.sha256, source.byte_count)) {
    throw new Error("The saved attachment differs from the Step 1 PDF.");
  }
}

export async function createAuthorizationCode(owner: string, request: {
  clientId: string; redirectUri: string; challenge: string; readSources: boolean; startTraining: boolean;
  runHostedAssessments?: boolean;
}, resource: string) {
  const db = await serviceDatabase();
  const { error: cleanup } = await db.from("jumpserve_mcp_codes").delete().eq("owner_id", owner).lt("expires_at", new Date().toISOString());
  if (cleanup) throw new Error("Could not prepare connector sign-in.");
  const code = opaqueCredential();
  const { error } = await db.from("jumpserve_mcp_codes").insert({
    code_hash: credentialHash(code), owner_id: owner, client_id: request.clientId,
    redirect_uri: request.redirectUri, resource, challenge: request.challenge, read_sources: request.readSources,
    start_training: request.startTraining,
    ...(request.runHostedAssessments && { run_hosted_assessments: true }),
  });
  if (error) throw new Error("Could not prepare connector sign-in.");
  return code;
}

export async function exchangeGrant(input: {
  grant: "authorization_code" | "refresh_token"; proof: string; client: string;
  resource: string; redirect: string | null; challenge: string | null; readSources: boolean | null;
  startTraining: boolean | null;
  runHostedAssessments: boolean | null;
}) {
  const db = await serviceDatabase();
  const access = opaqueCredential();
  const refresh = opaqueCredential();
  const params = {
    p_grant: input.grant, p_proof_hash: credentialHash(input.proof), p_client: input.client,
    p_resource: input.resource, p_access: credentialHash(access), p_refresh: credentialHash(refresh),
    p_redirect: input.redirect, p_challenge: input.challenge, p_read_sources: input.readSources,
    p_start_training: input.startTraining,
  };
  const exchange = await db.rpc("jumpserve_mcp_exchange_hosted", {
    ...params, p_run_hosted_assessments: input.runHostedAssessments,
  });
  const { data, error } = exchange.error?.code === "PGRST202" && input.runHostedAssessments !== true
    ? await db.rpc("jumpserve_mcp_exchange_training", params) : exchange;
  if (error) throw new Error("Could not verify connector sign-in.");
  const scopes = {
    share: MCP_SCOPE, source: MCP_DOWNLOAD_SCOPE,
    share_training: `${MCP_SCOPE} ${MCP_TRAINING_SCOPE}`,
    source_training: `${MCP_DOWNLOAD_SCOPE} ${MCP_TRAINING_SCOPE}`,
  };
  if (typeof data !== "string") return null;
  const hosted = data.endsWith("_hosted");
  const key = hosted ? data.slice(0, -"_hosted".length) : data;
  if (!Object.hasOwn(scopes, key)) return null;
  const scope = scopes[key as keyof typeof scopes];
  return { access_token: access, refresh_token: refresh, scope: hosted ? `${scope} ${MCP_HOSTED_ASSESSMENT_SCOPE}` : scope };
}

export async function connectorActor(token: string, resource: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("jumpserve_mcp_actor", { p_access: credentialHash(token), p_resource: resource });
  if (error) throw new Error("Could not verify the connector session.");
  return typeof data === "string" ? data : null;
}

export async function connectorMayDownloadSource(token: string, resource: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("jumpserve_mcp_can_read_sources", { p_access: credentialHash(token), p_resource: resource });
  if (error) throw new Error("Could not verify the connector’s PDF download permission.");
  return data === true;
}

export async function connectorMayStartTraining(token: string, resource: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("jumpserve_mcp_can_start_training", { p_access: credentialHash(token), p_resource: resource });
  if (error) throw new Error("Could not verify the connector’s batch start permission.");
  return data === true;
}

export async function connectorMayRunHostedAssessments(token: string, resource: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("jumpserve_mcp_can_run_hosted_assessments", { p_access: credentialHash(token), p_resource: resource });
  if (error?.code === "PGRST202") return false;
  if (error) throw new Error("Could not verify the connector’s hosted assessment permission.");
  return data === true;
}

export async function revokeConnector(owner: string, resource: string) {
  const db = await serviceDatabase();
  const { error } = await db.rpc("jumpserve_mcp_revoke", { p_owner: owner, p_resource: resource });
  if (error) throw new Error("Could not disconnect all JumpServe clients.");
}

export async function previewAssessment(owner: string, bundle: AssessmentBundle, hash: string, assessmentId: string) {
  const db = await serviceDatabase();
  const mismatch = "The assessment ID does not match a private Step 1 upload in this account or the assessed PDF is different.";
  const source = await sourceIdentity(db, owner, assessmentId);
  if (!source || !bundle.paper.pdf_copy || source.sha256 !== bundle.paper.sha256 || source.byte_count !== bundle.paper.byte_count) {
    throw new Error(mismatch);
  }
  await attachStepOnePdf(db, owner, assessmentId, source);
  const { data, error } = await db.rpc("research_skill_save_from_source", {
    p_owner: owner, p_hash: hash, p_bundle: bundle, p_assessment_id: assessmentId,
  });
  if (error?.code === "P0002") throw new Error("This assessment was deleted.");
  if (error?.code === "22023") throw new Error(mismatch);
  if (error?.code === "23505") throw new Error("This ID already belongs to a different saved assessment. Open the existing assessment or start another one.");
  if (error || typeof data?.preview_id !== "string") throw new Error("JumpServe could not save the private assessment. Retry the same bundle.");
  return { previewId: data.preview_id as string, studyId: (data.study_id ?? null) as string | null };
}

export async function readAssessmentPreview(owner: string, id: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_skill_submissions")
    .select("bundle,study_id")
    .eq("owner_id", owner).eq("id", id)
    .or("completed_at.not.is.null,study_id.not.is.null").maybeSingle();
  if (error) throw new Error("JumpServe could not load the private assessment.");
  if (!data || (data.study_id && await assessmentWasDeleted(db, data.study_id))) return null;
  const { bundle } = prepareAssessmentBundle(data.bundle);
  const pdfReady = !!bundle.paper.pdf_copy && await verifiedPdf(db, owner, id);
  return { bundle, studyId: data.study_id as string | null, pdfReady };
}

export async function readCompletedSkillAssessment(viewerId: string, id: string, ownerOnly = false) {
  const db = await serviceDatabase();
  const completed = () => db.from("research_skill_submissions")
    .select("bundle,owner_id").eq("id", id).is("study_id", null).not("completed_at", "is", null);
  const query = completed();
  const visible = await (ownerOnly ? query.eq("owner_id", viewerId) : query.or(savedAssessmentAccess(viewerId))).maybeSingle();
  const { data, error } = !ownerOnly && missingAssessmentVisibility(visible.error) ? await completed().maybeSingle() : visible;
  if (error) throw new Error("JumpServe could not load the saved assessment.");
  if (!data) return null;
  const { bundle } = prepareAssessmentBundle(data.bundle);
  const owner = data.owner_id === viewerId;
  const pdfReady = owner && !!bundle.paper.pdf_copy && await verifiedPdf(db, viewerId, id);
  return { bundle, owner, pdfReady };
}

export async function isSharedSkillAssessmentOwner(owner: string, assessmentId: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.from("research_skill_submissions").select("id")
    .eq("owner_id", owner).eq("study_id", assessmentId).maybeSingle();
  if (error) throw new Error("JumpServe could not check the assessment owner.");
  return data !== null;
}

export type AssessmentVerifierResult = Pick<VerifierScorecard, "status" | "mode" | "scenario" | "split" |
  "score" | "evidence_integrity" | "claims" | "rubric" | "blockers" | "critical_failures"> & AssessmentCursor & {
  verifier_version: string;
  generator: { bundle_sha256: string; result_kind: "assessment" | "replay_analysis" };
};

export async function readAssessmentVerifierResults(owner: string, assessmentId: string, before?: AssessmentCursor) {
  const db = await serviceDatabase();
  let query = db.from("research_skill_verifier_results").select(`
    id,created_at,verifier_version,status,mode,scenario,split,
    score:scorecard->score,evidence_integrity:scorecard->evidence_integrity,claims:scorecard->claims,
    rubric:scorecard->rubric,blockers:scorecard->blockers,critical_failures:scorecard->critical_failures,
    generator:research_skill_generator_results!inner(bundle_sha256,result_kind,
      assessment:research_skill_submissions!inner(id))
  `).eq("generator.assessment.id", assessmentId).eq("generator.assessment.owner_id", owner);
  if (before) {
    query = query.or(`created_at.lt.${before.created_at},and(created_at.eq.${before.created_at},id.lt.${before.id})`);
  }
  const pageSize = 5;
  const { data, error } = await query.order("created_at", { ascending: false }).order("id", { ascending: false })
    .limit(pageSize + 1).overrideTypes<AssessmentVerifierResult[], { merge: false }>();
  if (error || !data) throw new Error("JumpServe could not load private Verifier results.");
  const results = data.slice(0, pageSize);
  return { results, nextCursor: data.length > pageSize ? encodeAssessmentCursor(results[pageSize - 1]) : null };
}

export async function saveGeneratorResult(owner: string, assessmentId: string, data: ReturnType<typeof prepareGeneratorResult>) {
  const db = await serviceDatabase();
  const { data: id, error } = await db.rpc("research_skill_save_generator_result", {
    p_owner: owner, p_assessment_id: assessmentId, p_hash: data.hash, p_bundle: data.bundle,
  });
  if (error?.code === "P0002") throw new Error("Complete the matching assessment in JumpServe before saving additional results.");
  if (error?.code === "22023") throw new Error("The Generator result does not match the saved assessment's paper.");
  if (error || typeof id !== "string") throw new Error("JumpServe could not save the private Generator result. Retry with the identical result.");
  return id;
}

export async function saveVerifierResult(owner: string, assessmentId: string, version: string, data: ReturnType<typeof prepareVerifierResult>) {
  const db = await serviceDatabase();
  const { data: id, error } = await db.rpc("research_skill_save_verifier_result", {
    p_owner: owner, p_assessment_id: assessmentId, p_generator_hash: data.generatorHash, p_bundle: data.bundle,
    p_verifier_version: version, p_hash: data.hash, p_scorecard: data.scorecard,
  });
  if (error?.code === "P0002") throw new Error("The exact reviewed Generator result is unavailable. Save that result in the same account before retrying.");
  if (error?.code === "22023") throw new Error("The scorecard does not match the saved Generator result.");
  if (error || typeof id !== "string") throw new Error("JumpServe could not save the private Verifier scorecard. Retry with the identical inputs.");
  return id;
}

export async function saveCoachReport(owner: string, { report, hash }: ReturnType<typeof prepareCoachReport>) {
  const db = await serviceDatabase();
  const { data: id, error } = await db.rpc("research_skill_save_coach_report", {
    p_owner: owner, p_hash: hash, p_report: report,
  });
  if (error?.code === "P0002") throw new Error("A matching development Verifier scorecard is unavailable in this account.");
  if (error?.code === "22023") throw new Error("JumpServe rejected the private Coach report.");
  if (error?.code === "PGRST202") throw new Error("JumpServe Coach storage is unavailable on this installation.");
  if (error || typeof id !== "string") throw new Error("JumpServe could not confirm the private Coach save. Retry with the identical report.");
  return id;
}

const missingAssessmentVisibility = (error: { code?: string; message?: string } | null) =>
  error?.code === "42703" && /\bvisibility\b/.test(error.message ?? "");
const savedAssessmentAccess = (viewerId: string) => `visibility.is.null,visibility.eq.public,owner_id.eq.${viewerId}`;

async function readInProgressAssessmentPage(db: ServiceDatabase, ownerId: string, before: AssessmentCursor | undefined, pageSize: number) {
  const query = inProgressAssessmentQuery(db, ownerId);
  if (before) {
    query.or(`requested_at.lt.${before.created_at},and(requested_at.eq.${before.created_at},assessment_id.lt.${before.id})`);
  }
  const { data, error } = await query.order("requested_at", { ascending: false }).order("assessment_id", { ascending: false })
    .limit(pageSize + 1).overrideTypes<InProgressAssessment[], { merge: false }>();
  if (error?.code === "42P01" || error?.code === "PGRST205") return [];
  if (error) throw new Error("JumpServe could not load assessments in progress.");
  return data;
}

function assessmentInitiatorName(value: unknown) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && [...name].length <= 201 && !/[\p{Cc}<>@]|https?:\/\//iu.test(value) ? name : null;
}

async function assessmentInitiatorNames(db: ServiceDatabase, ownerIds: string[], includeGoogleFallback: boolean) {
  const names = new Map<string, string>();
  if (!ownerIds.length) return names;
  const { data, error } = await db.from("profiles").select("id,first_name,last_name").in("id", ownerIds)
    .overrideTypes<Array<{ id: string; first_name: string; last_name: string }>, { merge: false }>();
  if (error) return names;
  for (const profile of data ?? []) {
    const name = assessmentInitiatorName([profile.first_name, profile.last_name].map(part => part?.trim()).filter(Boolean).join(" "));
    if (name) names.set(profile.id, name);
  }
  if (includeGoogleFallback) {
    await Promise.all(ownerIds.filter(id => !names.has(id)).map(async id => {
      const result = await db.auth.admin.getUserById(id).catch(() => null);
      const user = result?.data?.user;
      if (result?.error || user?.id !== id || user.is_anonymous) return;
      const displayNames = new Set((user.identities ?? []).filter(identity => identity.provider === "google")
        .map(({ identity_data }) => assessmentInitiatorName(identity_data?.full_name) ?? assessmentInitiatorName(identity_data?.name))
        .filter(name => name !== null));
      if (displayNames.size === 1) names.set(id, [...displayNames][0]);
    }));
  }
  return names;
}

export async function readSavedAssessmentCatalog(viewerId: string | undefined, before: AssessmentCursor | undefined,
  scope: AssessmentCatalogScope, pageSize = ASSESSMENT_PAGE_SIZE, includeParents = false): Promise<PaperCatalog> {
  if (scope !== "public" && !viewerId) throw new Error("Saved assessments require a signed-in viewer.");
  const db = await serviceDatabase();
  type Row = {
    id: string; title: string | null; authors: unknown; owner_id?: string; created_at: string; visibility?: AssessmentVisibility | null;
    run_status?: InProgressAssessment["status"];
  } & Partial<Record<`${keyof ClaimCounts}_claim_count`, number | null>>;
  const access = scope === "mine" ? "owner-read-only" : scope === "all" ? "authenticated-read-only" : "public-read-only";
  const base = "id,created_at:completed_at,title:bundle->paper->>title,authors:bundle->paper->authors,owner_id";
  const claimColumns = ",reproduced_claim_count,discrepant_claim_count,inconclusive_claim_count,untested_claim_count";
  function visibleCompleted(columns: string, includeVisibility: boolean) {
    let query = db.from("research_skill_submissions").select(columns).is("study_id", null).not("completed_at", "is", null);
    if (scope === "mine") query = query.eq("owner_id", viewerId);
    if (scope === "public") query = query.eq("visibility", "public");
    if (scope === "all" && includeVisibility) query = query.or(savedAssessmentAccess(viewerId!));
    return query;
  }
  function readPage(includeVisibility: boolean, includeCounts: boolean) {
    const columns = base + (includeVisibility ? ",visibility" : "") + (includeCounts ? claimColumns : "");
    let query = visibleCompleted(columns, includeVisibility);
    if (before) {
      query = query.or(`completed_at.lt.${before.created_at},and(completed_at.eq.${before.created_at},id.lt.${before.id})`);
    }
    return query.order("completed_at", { ascending: false }).order("id", { ascending: false })
      .limit(pageSize + 1).overrideTypes<Row[], { merge: false }>();
  }
  async function readVisibleParents(rows: Row[]) {
    const parents = new Map<string, AssessmentParent>();
    if (!rows.length) return parents;
    const { data: links } = await db.from("research_uploaded_assessment_runs").select("assessment_id,resumed_from")
      .in("assessment_id", rows.map(row => row.id)).not("resumed_from", "is", null)
      .overrideTypes<Array<{ assessment_id: string; resumed_from: string }>, { merge: false }>();
    // The catalogue remains available on installations without the lineage column.
    if (!links?.length) return parents;
    const visible = new Map<string, AssessmentParent>();
    for (const { id, title } of rows) if (validPaperTitle(title)) visible.set(id, { id, title });
    const missing = Array.from(new Set(links.map(link => link.resumed_from).filter(id => !visible.has(id))));
    if (missing.length) {
      const { data: parentRows } = await visibleCompleted("id,title:bundle->paper->>title", true).in("id", missing)
        .overrideTypes<AssessmentParent[], { merge: false }>();
      for (const { id, title } of parentRows ?? []) if (validPaperTitle(title)) visible.set(id, { id, title });
    }
    for (const { assessment_id, resumed_from } of links) {
      const parent = visible.get(resumed_from);
      if (parent && resumed_from !== assessment_id) parents.set(assessment_id, parent);
    }
    return parents;
  }
  // Read active runs first so a completion between reads appears at least once.
  const active = scope !== "public" && viewerId ? await readInProgressAssessmentPage(db, viewerId, before, pageSize) : [];
  let result = await readPage(true, true);
  if (result.error?.code === "42703" && !missingAssessmentVisibility(result.error)) result = await readPage(true, false);
  if (missingAssessmentVisibility(result.error)) {
    if (scope === "public") return { version: "research-paper-catalog-v1", access, papers: [], coverage: { papers: 0 }, next_cursor: null };
    result = await readPage(false, true);
    if (result.error?.code === "42703") result = await readPage(false, false);
  }
  const { data, error } = result;
  if (error || !data) throw new Error("JumpServe could not load private assessments.");
  const records = new Map<string, Row>(active.map(run => [run.assessment_id, {
    id: run.assessment_id, title: null, authors: null, owner_id: viewerId, created_at: run.requested_at, run_status: run.status,
  }]));
  // Final results win when an assessment finishes between the two reads.
  for (const row of data) records.set(row.id, row);
  const pageRows = Array.from(records.values()).sort(newestAssessmentFirst).slice(0, pageSize);
  const ownerIds = Array.from(new Set(pageRows.map(row => row.owner_id).filter(isResearchId)));
  const [names, parents] = await Promise.all([
    assessmentInitiatorNames(db, ownerIds, scope !== "public"),
    includeParents ? readVisibleParents(pageRows) : undefined,
  ]);
  const papers = pageRows.map(row => {
    const { reproduced_claim_count: reproduced, discrepant_claim_count: discrepant,
      inconclusive_claim_count: inconclusive, untested_claim_count: untested } = row;
    const parent = parents?.get(row.id);
    return {
      id: row.id,
      title: row.title,
      authors: validPaperAuthors(row.authors) ? row.authors : null,
      initiated_by: (row.owner_id ? names.get(row.owner_id) : undefined) ?? (viewerId && row.owner_id === viewerId ? "You" : null),
      ...(row.visibility && { visibility: row.visibility }),
      ...(row.run_status && { run_status: row.run_status }),
      ...(parent && { parent_assessment: parent }),
      created_at: row.created_at,
      workflow_status: null,
      claim_counts: reproduced == null || discrepant == null || inconclusive == null || untested == null
        ? null : { reproduced, discrepant, inconclusive, untested },
    };
  });
  return {
    version: "research-paper-catalog-v1", access, papers,
    coverage: { papers: papers.length }, next_cursor: records.size > pageSize ? encodeAssessmentCursor(papers[pageSize - 1]) : null,
  };
}

export async function submitAssessment(owner: string, id: string) {
  const db = await serviceDatabase();
  const { data, error } = await db.rpc("research_skill_submit", { p_owner: owner, p_preview: id });
  if (error?.code === "55000") throw new Error("The assessment must be complete and approved by its owner before public sharing.");
  if (error?.code === "P0002") throw new Error("This assessment is unavailable.");
  if (error || typeof data !== "string") throw new Error("JumpServe could not confirm public sharing. Retry the same assessment ID.");
  return data;
}

export async function readSharedSkillAssessment(id: string) {
  const { data, error } = await createStaticClient().rpc("research_skill_shared", { p_study: id })
    .abortSignal(AbortSignal.timeout(5000));
  // Existing installations serve legacy assessments until the additive migration lands.
  if (error?.code === "PGRST202") return null;
  if (error) throw new Error("JumpServe could not load the shared assessment.");
  return data === null ? null : prepareAssessmentBundle(data).bundle;
}

export async function assessmentPdfDownload(id: string, owner?: string) {
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  try {
    const preview = owner ? await readAssessmentPreview(owner, id) : null;
    const available = owner ? preview && !preview.studyId && preview.pdfReady
      : (await readSharedSkillAssessment(id))?.paper.pdf_copy;
    if (!available) return new Response(null, { status: 404, headers });
    const db = await serviceDatabase();
    const { data, error } = await db.storage.from(PAPER_UPLOAD_BUCKET).createSignedUrl(paperObject(id), 60, { download: "source-paper.pdf" });
    if (error || !data) throw new Error("The assessment PDF is unavailable.");
    return new Response(null, { status: 303, headers: { ...headers, Location: data.signedUrl } });
  } catch {
    return new Response("The assessment PDF is temporarily unavailable.", { status: 503, headers });
  }
}
