import { researchAssessmentStepPath } from "@/lib/research-pathways";
import { RESEARCH_WORKFLOW_MODULE_PATH } from "@/lib/test-modules";
import { recordedWorkerTime } from "@/lib/platform-worker-heartbeat";
import type { UploadedWorkerSummary } from "@/lib/uploaded-worker-summary";

export const LOCAL_ASSESSMENT_SOURCE_API = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-source`;
export const IN_PROGRESS_ASSESSMENTS_API = `${LOCAL_ASSESSMENT_SOURCE_API}/in-progress`;
export const PRIVATE_EVALUATION_RESULTS_API = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-results`;
export const PAPER_UPLOAD_BUCKET = "research-paper-uploads";

export type LocalAssessmentSource = { sha256: string; byte_count: number };
export type AssessmentVisibility = "public" | "private";
export const DEFAULT_EXPERIMENT_MINUTES = 60;
export const MAX_EXPERIMENT_MINUTES = 48 * 60;
export const EXPERIMENT_TIME_ERROR = "Enter a maximum experiment time from 1 to 2,880 minutes.";

export function isExperimentMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_EXPERIMENT_MINUTES;
}

export function formatExperimentMinutes(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const parts = [];
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (remainder) parts.push(`${remainder} minute${remainder === 1 ? "" : "s"}`);
  return parts.join(" ");
}

export function isAssessmentVisibility(value: unknown): value is AssessmentVisibility {
  return value === "public" || value === "private";
}

export type UploadedWizardStep = 2 | 3 | 4;

export type UploadedAssessmentStatus = "queued" | "running" | "awaiting_inputs" | "awaiting_continue" | "awaiting_extension" | "completed" | "failed";
export const uploadedAssessmentStages = [
  "provisioning", "preparing_worker", "generating", "collecting", "validating", "saving",
] as const;
export type UploadedAssessmentStage = typeof uploadedAssessmentStages[number];
export const uploadedAssessmentActivityLabels = {
  command_started: "Started a command",
  command_completed: "Finished a command",
  file_changed: "Updated a working file",
  primary_claim_inventory: "Identified primary claims",
  results_collecting: "Collecting worker output",
} as const;
export type UploadedAssessmentActivityKind = keyof typeof uploadedAssessmentActivityLabels;
export type UploadedAssessmentActivity = { kind: UploadedAssessmentActivityKind; at: string };
export type UploadedAssessmentTelemetry = {
  worker_heartbeat_at: string | null;
  latest_activity: UploadedAssessmentActivity | null;
};
export type UploadedAssessmentRunProgress = {
  status: UploadedAssessmentStatus;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  max_experiment_minutes?: number | null;
  experiment_extension_requested_at?: string;
  last_checkpoint_saved_at?: string | null;
  checkpoint_status?: UploadedAssessmentCheckpointStatus | null;
  worker_summary?: UploadedWorkerSummary;
  worker_summary_current?: boolean;
  wizard_question_step?: 2 | 3 | 4;
  wizard_step?: UploadedWizardStep;
  needs_inputs?: true;
  milestones: Partial<Record<UploadedAssessmentStage, string>>;
} & Partial<UploadedAssessmentTelemetry>;

export type UploadedAssessmentCheckpointStatus = "saved" | "paused" | "recovering";

export function isUploadedAssessmentCheckpointStatus(value: unknown): value is UploadedAssessmentCheckpointStatus {
  return value === "saved" || value === "paused" || value === "recovering";
}

export function isUploadedAssessmentActivityKind(value: unknown): value is UploadedAssessmentActivityKind {
  return typeof value === "string" && Object.hasOwn(uploadedAssessmentActivityLabels, value);
}

export function isWorkerTelemetryTimestamp(value: unknown): value is string {
  return typeof value === "string" && recordedWorkerTime(value) !== null;
}

export function assessmentExpectsWorkerHeartbeat(progress: UploadedAssessmentRunProgress) {
  const { generating, collecting, validating, saving } = progress.milestones;
  return progress.status === "running" && Boolean(generating && !collecting && !validating && !saving);
}
const uploadedAssessmentMilestoneLabels: Record<UploadedAssessmentStage, string> = {
  provisioning: "Starting virtual machine",
  preparing_worker: "Preparing worker environment",
  generating: "Running the Generator",
  collecting: "Collecting worker output",
  validating: "Validating the assessment",
  saving: "Saving the assessment",
};

export function uploadedAssessmentFailureMessage(progress?: UploadedAssessmentRunProgress | null) {
  const milestones = progress?.milestones;
  if (milestones?.saving) return "JumpServe could not save the assessment. The coordinator can retry the save using the retained evidence.";
  if (milestones?.validating) return "The assessment did not pass validation. The coordinator can recheck the retained report and evidence.";
  if (milestones?.collecting) return "The assessment stopped while collecting worker output.";
  if (milestones?.generating) return "The assessment stopped while running the Generator.";
  return "The assessment could not be completed.";
}

export function uploadedAssessmentWorkerSteps({ started_at, milestones }: UploadedAssessmentRunProgress) {
  const steps = started_at ? [{ label: "Preparing paper and guidance", at: started_at }] : [];
  for (const stage of uploadedAssessmentStages) {
    const at = milestones[stage];
    if (at) steps.push({ label: uploadedAssessmentMilestoneLabels[stage], at });
  }
  return steps;
}

export type InProgressAssessment = {
  assessment_id: string;
  status: Exclude<UploadedAssessmentStatus, "completed" | "failed">;
  requested_at: string;
};
export type PublicInProgressAssessment = InProgressAssessment & {
  initiated_by: string | null;
  can_view_progress: boolean;
};

export function isUploadedAssessmentStatus(value: unknown): value is UploadedAssessmentStatus {
  return value === "queued" || value === "running" || value === "awaiting_inputs" || value === "awaiting_continue" ||
    value === "awaiting_extension" || value === "completed" || value === "failed";
}

export function isUploadedAssessmentStage(value: unknown): value is UploadedAssessmentStage {
  return uploadedAssessmentStages.some(stage => stage === value);
}

export function isPaperSha256(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

export function localAssessmentSourcePage(assessmentId: string) {
  return researchAssessmentStepPath(assessmentId, "upload");
}

export async function fetchUploadedAssessmentProgress(assessmentId: string, token: string, signal: AbortSignal, scope: "owner" | "public" = "owner") {
  const query = new URLSearchParams({ action: "progress", assessment_id: assessmentId });
  if (scope === "public") query.set("scope", "public");
  const response = await fetch(`${LOCAL_ASSESSMENT_SOURCE_API}?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (response.status === 401 || response.status === 404) return null;
  const progress: UploadedAssessmentRunProgress = await response.json();
  if (!response.ok || !isUploadedAssessmentStatus(progress?.status) || typeof progress.requested_at !== "string" ||
      !progress.milestones || typeof progress.milestones !== "object" || Array.isArray(progress.milestones)) {
    throw new Error("Assessment progress is unavailable.");
  }
  return progress;
}

export async function readUploadedPaperTitle(assessmentId: string, token: string | null, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const query = new URLSearchParams({ action: "title", assessment_id: assessmentId });
  if (!token) query.set("scope", "public");
  const path = token ? LOCAL_ASSESSMENT_SOURCE_API : IN_PROGRESS_ASSESSMENTS_API;
  const response = await fetcher(`${path}?${query}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) return null;
  const data = await response.json();
  return typeof data?.title === "string" ? data.title.trim() || null : null;
}

export function localAssessmentSourceFilename(assessmentId: string) {
  return `paper-${assessmentId}.pdf`;
}

export function localAssessmentPrompt(assessmentId: string) {
  return `Use the JumpServe Generator skill (jumpserve-paper-assessment) for ${assessmentId}. Recreate the paper's testbed and run experiments to test its claims with fresh measurements. Use published figures and tables only as reference values.`;
}
