import { recordedWorkerTime } from "./platform-worker-heartbeat";

export const MAX_SUMMARY_CAMPAIGNS = 12;

export const workerTaskLabels = {
  checking_evidence: "Checking the assessment evidence",
  repairing_report: "Repairing the assessment report",
  continuing_experiments: "Resuming unfinished experiments",
} as const;

export type UploadedWorkerTask = "generating" | keyof typeof workerTaskLabels;

export const campaignProgressLabels = {
  preparing: "Checking retained evidence",
  running: "Running",
  collecting: "Processing evidence for",
  saving: "Saving evidence for",
  waiting: "Waiting for a checkpoint before",
  failed: "Trial stopped",
  collector_repair: "Waiting for a collector repair",
  out_of_time: "Experiment time limit reached",
  finished: "Trial evidence saved",
  retained: "Retained evidence",
} as const;

export type CampaignProgress = {
  experiment: number;
  planned: number;
  completed: number;
  trial: number | null;
  state: keyof typeof campaignProgressLabels;
  at: string;
  last_completed_at: string | null;
};

export type UploadedWorkerSummary = {
  at: string;
  task: UploadedWorkerTask;
  claims_identified: number | null;
  claims_identified_at: string | null;
  protocol_frozen_at: string | null;
  campaigns: CampaignProgress[];
};

function isRecord(input: unknown): input is Record<string, unknown> {
  return Boolean(input) && typeof input === "object" && !Array.isArray(input);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && recordedWorkerTime(value) !== null;
}

function isCount(input: unknown, min: number, max: number): input is number {
  return typeof input === "number" && Number.isSafeInteger(input) && input >= min && input <= max;
}

export function parseCampaignProgress(input: unknown): CampaignProgress | null {
  if (!isRecord(input)) return null;
  const { experiment, planned, completed, trial, state, at, last_completed_at } = input;
  if (!isCount(experiment, 1, 100_000) || !isCount(planned, 1, 4096) ||
      !isCount(completed, 0, planned) || (trial !== null && !isCount(trial, 1, planned)) ||
      typeof state !== "string" || !Object.hasOwn(campaignProgressLabels, state) || !isTimestamp(at) ||
      (last_completed_at !== null && (!isTimestamp(last_completed_at) || Date.parse(last_completed_at) > Date.parse(at))) ||
      ((state === "running" || state === "collecting" || state === "saving" || state === "waiting") && trial === null)) return null;
  return { experiment, planned, completed, trial, state: state as CampaignProgress["state"], at, last_completed_at };
}

export function parseUploadedWorkerSummary(input: unknown): UploadedWorkerSummary | null {
  if (!isRecord(input)) return null;
  const { at, task, claims_identified, claims_identified_at, protocol_frozen_at, campaigns } = input;
  if (!isTimestamp(at) ||
      (task !== "generating" && (typeof task !== "string" || !Object.hasOwn(workerTaskLabels, task))) ||
      (claims_identified !== null && !isCount(claims_identified, 1, 100_000)) ||
      ((claims_identified === null) !== (claims_identified_at === null)) ||
      (claims_identified_at !== null && (!isTimestamp(claims_identified_at) || Date.parse(claims_identified_at) > Date.parse(at))) ||
      (protocol_frozen_at !== null && (!isTimestamp(protocol_frozen_at) || Date.parse(protocol_frozen_at) > Date.parse(at))) ||
      !Array.isArray(campaigns) || campaigns.length > MAX_SUMMARY_CAMPAIGNS ||
      (campaigns.length > 0 && protocol_frozen_at === null)) return null;
  const checked = [];
  const experiments = new Set<number>();
  for (const entry of campaigns) {
    const campaign = parseCampaignProgress(entry);
    if (!campaign || experiments.has(campaign.experiment) || Date.parse(campaign.at) > Date.parse(at)) return null;
    checked.push(campaign);
    experiments.add(campaign.experiment);
  }
  return { at, task: task as UploadedWorkerTask, claims_identified, claims_identified_at, protocol_frozen_at, campaigns: checked };
}

export function campaignProgressText(campaign: CampaignProgress) {
  const experiment = `experiment ${campaign.experiment}`;
  const trial = `${experiment}, trial ${campaign.trial} of ${campaign.planned}`;
  switch (campaign.state) {
    case "running": return `Running ${trial}`;
    case "collecting": return `Processing evidence for ${trial}`;
    case "saving": return `Saving evidence for ${trial}`;
    case "waiting": return `Waiting for a checkpoint before continuing ${trial}`;
    default: return `${campaignProgressLabels[campaign.state]} · Experiment ${campaign.experiment}`;
  }
}
