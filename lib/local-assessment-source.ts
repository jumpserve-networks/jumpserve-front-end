import { NEW_ASSESSMENT_PATH, RESEARCH_WORKFLOW_MODULE_PATH } from "@/lib/test-modules";

export const LOCAL_ASSESSMENT_SOURCE_API = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-source`;
export const IN_PROGRESS_ASSESSMENTS_API = `${LOCAL_ASSESSMENT_SOURCE_API}/in-progress`;
export const PRIVATE_EVALUATION_RESULTS_API = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-results`;
export const PAPER_UPLOAD_BUCKET = "research-paper-uploads";

export type LocalAssessmentSource = { sha256: string; byte_count: number };
export type UploadedAssessmentStatus = "queued" | "running" | "completed" | "failed";
export const uploadedAssessmentStages = [
  "provisioning", "preparing_worker", "generating", "collecting", "validating", "saving",
] as const;
export type UploadedAssessmentStage = typeof uploadedAssessmentStages[number];
export type UploadedAssessmentRunProgress = {
  status: UploadedAssessmentStatus;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  milestones: Partial<Record<UploadedAssessmentStage, string>>;
};
export type InProgressAssessment = {
  assessment_id: string;
  status: "queued" | "running";
  requested_at: string;
};

export function isUploadedAssessmentStatus(value: unknown): value is UploadedAssessmentStatus {
  return value === "queued" || value === "running" || value === "completed" || value === "failed";
}

export function isUploadedAssessmentStage(value: unknown): value is UploadedAssessmentStage {
  return uploadedAssessmentStages.some(stage => stage === value);
}

export function isPaperSha256(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

export function localAssessmentSourcePage(assessmentId: string) {
  return `${NEW_ASSESSMENT_PATH}?assessment=${assessmentId}`;
}

export function localAssessmentSourceFilename(assessmentId: string) {
  return `paper-${assessmentId}.pdf`;
}

export function localAssessmentPrompt(assessmentId: string) {
  return `Use the JumpServe Generator skill (jumpserve-paper-assessment) for ${assessmentId}. Recreate the paper's testbed and run experiments to test its claims with fresh measurements. Use published figures and tables only as reference values.`;
}
