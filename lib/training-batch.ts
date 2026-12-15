import trainingSetLabels from "./training-sets.json" with { type: "json" };

export { trainingSetLabels };
export type TrainingSetId = keyof typeof trainingSetLabels;
export const DEFAULT_TRAINING_SET: TrainingSetId = "training-set-1";

export function isTrainingSetId(value: unknown): value is TrainingSetId {
  return typeof value === "string" && Object.hasOwn(trainingSetLabels, value);
}

export function isTrainingBatchId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

export function parseTrainingBatchId(value: string) {
  const id = Number(value);
  return isTrainingBatchId(id) && String(id) === value ? id : null;
}

export function parseTrainingBatchPage(value: string) {
  return /^[1-9][0-9]{0,7}$/.test(value) ? Number(value) : null;
}

export const trainingBatchSteps = ["generator", "verifier"] as const;
export type TrainingBatchStep = (typeof trainingBatchSteps)[number];
export const trainingBatchStepLabels: Record<TrainingBatchStep, string> = {
  generator: "Generator",
  verifier: "Verifier",
};

type TrainingBatchStepProgress = {
  status: "running" | "completed" | "stopped" | "interrupted";
  durationMs: number | null;
  startedAt?: string;
};

export type TrainingBatchPaper = {
  id: string;
  fileName: string;
  status: "pending" | "generating" | "verifying" | "passed" | "completed" | "generation_error" | "verification_error" | "stopped" | "interrupted";
  assessmentId: string | null;
  score: { earned: number; maximum: number } | null;
  steps?: Partial<Record<TrainingBatchStep, TrainingBatchStepProgress>>;
};

export function projectTrainingBatchSteps(value: unknown): TrainingBatchPaper["steps"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const steps: NonNullable<TrainingBatchPaper["steps"]> = {};
  for (const role of trainingBatchSteps) {
    const entry = (value as Record<string, unknown>)[role];
    if (typeof entry !== "object" || entry === null) continue;
    const { status, durationMs, startedAt } = entry as Partial<TrainingBatchStepProgress>;
    if (status !== "running" && status !== "completed" && status !== "stopped" && status !== "interrupted") continue;
    const startTime = typeof startedAt === "string" && startedAt.length === 24 ? Date.parse(startedAt) : NaN;
    steps[role] = {
      status,
      durationMs: status !== "running" && typeof durationMs === "number" &&
        Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : null,
      ...(Number.isFinite(startTime) && new Date(startTime).toISOString() === startedAt ? { startedAt } : {}),
    };
  }
  return steps;
}

export function formatTrainingBatchDuration(milliseconds: number) {
  const elapsedSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  const minutesText = `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const secondsText = `${seconds} second${seconds === 1 ? "" : "s"}`;
  if (hours) return `${hours} hour${hours === 1 ? "" : "s"} ${minutesText} ${secondsText}`;
  return minutes ? `${minutesText} ${secondsText}` : secondsText;
}

export type TrainingBatchSnapshot = {
  status: "preparing" | "running" | "passed" | "completed" | "stopped" | "failed" | "interrupted" | "busy";
  trainingSet?: TrainingSetId;
  activityAvailable?: boolean;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  stopPhase: "generating" | "verifying" | "saving_generator" | "saving_verifier" | null;
  versions: { generator: number | null; verifier: number | null };
  papers: TrainingBatchPaper[];
};

export type TrainingBatch = Omit<TrainingBatchSnapshot, "status" | "updatedAt"> & {
  id: number;
  trainingSet: TrainingSetId;
  canViewAssessmentLinks?: true;
  canStop?: true;
  status: TrainingBatchSnapshot["status"] | "requested" | "unconfirmed";
  requestedAt: string | null;
  updatedAt: string | null;
  stale: boolean;
};

export type TrainingBatchHistoryPage = {
  hasMore: boolean;
  batches: (Pick<TrainingBatch, "id" | "trainingSet" | "status"> & {
    recordedAt: string | null;
    passed: number;
    total: number;
    papers: Pick<TrainingBatchPaper, "id" | "fileName" | "status">[];
  })[];
};

export const trainingBatchStatusLabels: Record<TrainingBatch["status"], string> = {
  requested: "Waiting for the coordinator",
  unconfirmed: "Start unconfirmed",
  preparing: "Preparing the batch",
  running: "Running",
  passed: "Passed",
  completed: "Completed",
  stopped: "Stopped",
  failed: "Batch failed",
  interrupted: "Interrupted",
  busy: "Another batch is already running",
};

export function isTrainingBatchActive(status: TrainingBatch["status"]) {
  return status === "requested" || status === "unconfirmed" || status === "preparing" || status === "running";
}

export function isTrainingBatchStoppable(status: TrainingBatch["status"]) {
  return status === "preparing" || status === "running";
}
