import { LOCAL_ASSESSMENT_SOURCE_API, uploadedAssessmentActivityLabels } from "./local-assessment-source";
import { recordedWorkerTime } from "./platform-worker-heartbeat";
import { campaignProgressText, parseCampaignProgress, workerTaskLabels, type CampaignProgress } from "./uploaded-worker-summary";

export const WORKER_HISTORY_PAGE_SIZE = 50;
export const WORKER_HISTORY_BATCH_SIZE = 50;
export const WORKER_HISTORY_DISPLAY_PAGE_SIZE = 5;
export type WorkerHistoryPage = number | "last";

const workerLabels = {
  ...uploadedAssessmentActivityLabels,
  ...workerTaskLabels,
  environment_building: "Preparing worker environment",
  codex_started: "Started the Generator",
  worker_completed: "Finished worker execution",
  generating: "Resumed the Generator",
  protocol_frozen: "Froze the experiment protocol",
  checkpoint_saved: "Saved a checkpoint",
  checkpoint_paused: "Paused for checkpoint storage",
  dependency_staging_unavailable: "Public dependency staging unavailable",
  aws_testbed_started: "Requested a live AWS experiment lease",
  aws_testbed_completed: "Collected live AWS evidence and verified cleanup",
  aws_testbed_incomplete: "Live AWS experiment ended before completion",
} as const;

const runLabels = {
  queued: "Queued for a worker",
  running: "Preparing paper and guidance",
  awaiting_inputs: "Worker stopped and is waiting for your reply",
  awaiting_continue: "Worker stopped and is waiting for you to continue",
  awaiting_extension: "Paused for a time extension decision",
  completed: "Saved the assessment",
  failed: "Assessment failed",
  worker_restarted: "Started a replacement worker",
  provisioning: "Starting virtual machine",
  validating: "Validating the assessment",
  saving: "Saving the assessment",
  checkpoint_recovering: "Recovering retained evidence",
} as const;

const labels = { ...workerLabels, ...runLabels };
type FixedStatus = keyof typeof labels;
export type WorkerHistoryEvent =
  | { at: string; status: FixedStatus }
  | { at: string; status: "claims_identified"; count: number }
  | { at: string; status: "campaign"; campaign: CampaignProgress };
export type WorkerHistoryEntry = WorkerHistoryEvent & { id: number };
export type WorkerHistoryWrite = { position: number; event: WorkerHistoryEvent };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseEvent(input: unknown, workerOnly = false): WorkerHistoryEvent | null {
  if (!isRecord(input)) return null;
  const { status, at } = input;
  if (typeof at !== "string" || recordedWorkerTime(at) === null || typeof status !== "string") return null;
  if (status === "campaign") {
    const campaign = parseCampaignProgress(input.campaign);
    return campaign?.at === at ? { at, status, campaign } : null;
  }
  if (status === "claims_identified") {
    const { count } = input;
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0 && count <= 100_000
      ? { at, status, count } : null;
  }
  return Object.hasOwn(workerOnly ? workerLabels : labels, status) ? { at, status: status as FixedStatus } : null;
}

export function parseWorkerHistoryBatch(input: unknown): WorkerHistoryWrite[] | null {
  if (!Array.isArray(input) || input.length < 1 || input.length > WORKER_HISTORY_BATCH_SIZE) return null;
  const records = [];
  let lastPosition = 0;
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    const { position } = entry;
    const event = parseEvent(entry.event, true);
    if (typeof position !== "number" || !Number.isSafeInteger(position) || position <= lastPosition || !event) return null;
    records.push({ position, event });
    lastPosition = position;
  }
  return records;
}

export function parseWorkerHistoryEntry(input: unknown): WorkerHistoryEntry | null {
  if (!isRecord(input) || typeof input.id !== "number" || !Number.isSafeInteger(input.id) || input.id < 1) return null;
  const event = parseEvent(input.event);
  return event ? { ...event, id: input.id } : null;
}

export function workerHistoryLabel(entry: WorkerHistoryEntry) {
  if (entry.status === "claims_identified") return `Identified ${entry.count} primary ${entry.count === 1 ? "claim" : "claims"}`;
  if (entry.status === "campaign") {
    const { campaign } = entry;
    return `${campaignProgressText(campaign)} · ${campaign.completed} of ${campaign.planned} trials saved`;
  }
  return labels[entry.status];
}

export async function fetchUploadedWorkerHistory(assessmentId: string, token: string, signal: AbortSignal, page: WorkerHistoryPage) {
  const query = new URLSearchParams({ action: "worker-history", assessment_id: assessmentId, page: String(page) });
  const response = await fetch(`${LOCAL_ASSESSMENT_SOURCE_API}?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error("Worker activity history is temporarily unavailable.");
  const history = await response.json();
  const pageNumber: unknown = page === "last" ? history?.page : page;
  if (!Array.isArray(history?.entries) || typeof history.hasMore !== "boolean" ||
      typeof pageNumber !== "number" || !Number.isSafeInteger(pageNumber) || pageNumber < 0) {
    throw new Error("Worker activity history is temporarily unavailable.");
  }
  return { entries: history.entries as WorkerHistoryEntry[], hasMore: history.hasMore, page: pageNumber };
}
