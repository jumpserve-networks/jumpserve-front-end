import { createHash } from "node:crypto";
import shareableText from "../skills/jumpserve-paper-assessment/references/shareable-text.json" with { type: "json" };

export const RUN_EVIDENCE_PAGE_CHARS = 8000;
export const RUN_EVIDENCE_PAGES_PER_OBJECT = 16;
export const RUN_EVIDENCE_OBJECT_CHARS = RUN_EVIDENCE_PAGE_CHARS * RUN_EVIDENCE_PAGES_PER_OBJECT;
export const MAX_RUN_RECEIPT_BYTES = 256_000;
// Match the upper bound on raw evidence inspected by the experiment checker.
export const MAX_RUN_OBSERVATION_BYTES = 128 * 1024 * 1024;

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const sensitive = new RegExp(shareableText.privatePattern, "gi");
const controls = new RegExp(shareableText.controlPattern, "g");

export function redactRunEvidence(text: string) {
  return text.replace(sensitive, "[redacted]").replace(controls, "");
}

function object(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function runEvidencePage(value: string, page: number) {
  const start = page * RUN_EVIDENCE_PAGE_CHARS;
  const text = value.slice(start, start + RUN_EVIDENCE_PAGE_CHARS);
  return { text, page, next_page: start + text.length < value.length ? page + 1 : null };
}

export function parseRunEvidenceReceipt(json: unknown, runId: string, digest: string) {
  if (typeof json !== "string" || Buffer.byteLength(json) > MAX_RUN_RECEIPT_BYTES ||
      createHash("sha256").update(json).digest("hex") !== digest) return null;
  let receipt: unknown;
  try { receipt = JSON.parse(json); } catch { return null; }
  if (!object(receipt) || receipt.run_id !== runId || receipt.origin !== "testbed" ||
      (receipt.status !== "completed" && receipt.status !== "partial") ||
      typeof receipt.command !== "string" || typeof receipt.testbed !== "string" || !Array.isArray(receipt.observations)) return null;
  const observations: { path: string; sha256: string }[] = [];
  for (const observation of receipt.observations) {
    if (!object(observation) || typeof observation.path !== "string" || !observation.path ||
        typeof observation.sha256 !== "string" || !shaPattern.test(observation.sha256)) return null;
    observations.push({ path: observation.path, sha256: observation.sha256 });
  }
  return { status: receipt.status, command: receipt.command, testbed: receipt.testbed, observations } as const;
}

export type RunEvidenceIndex = {
  status: "completed" | "partial";
  command: string;
  testbed: string;
  observations: { sha256: string; pages: number }[];
};

export function parseRunEvidenceWrite(runId: unknown, digest: unknown, input: unknown) {
  if (typeof runId !== "string" || !idPattern.test(runId) || typeof digest !== "string" || !shaPattern.test(digest) || !object(input)) return null;
  if (Object.keys(input).sort().join(",") === "observation,page,text") {
    const { observation, page, text } = input;
    if (!nonnegative(observation) || !nonnegative(page) || typeof text !== "string" ||
      text.length < 1 || text.length > RUN_EVIDENCE_OBJECT_CHARS) return null;
    return { runId, digest, part: `observation-${observation}-${page}`, data: { text: redactRunEvidence(text) } };
  }
  const { pages } = input;
  if (Object.keys(input).sort().join(",") !== "pages,receipt" || !Array.isArray(pages) || !pages.every(nonnegative)) return null;
  const receipt = parseRunEvidenceReceipt(input.receipt, runId, digest);
  if (!receipt || receipt.observations.length !== pages.length) return null;
  const data: RunEvidenceIndex = { status: receipt.status, command: redactRunEvidence(receipt.command),
    testbed: redactRunEvidence(receipt.testbed), observations: receipt.observations.map(({ sha256 }, index) => ({
      sha256, pages: pages[index],
    })) };
  return { runId, digest, part: "index", data };
}
