import type { AssessmentBundle } from "./jumpserve-assessment-bundle.ts";

type Claim = AssessmentBundle["claims"][number];
export type PrimaryClaim = Pick<Claim, "id" | "page" | "claim" | "criterion"> & { scope: string };
const modes = ["original", "independent", "scoped", "replay"] as const;
const statuses = ["eligible", "partial", "qualification", "blocked", "ruled_out"] as const;
type Attempt = { mode: typeof modes[number]; status: typeof statuses[number]; detail: string; run_ids: string[] };
type Coverage = { id: string; design: string; attempts: Attempt[]; blocker: string | null };

export class PrimaryClaimError extends Error {}

function object(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new PrimaryClaimError("The primary claim record has invalid fields.");
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
    throw new PrimaryClaimError("The primary claim record has invalid text.");
  }
  return value;
}

function id(value: unknown) {
  const identifier = string(value, 40);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(identifier)) {
    throw new PrimaryClaimError("The primary claim record has an invalid ID.");
  }
  return identifier;
}

function list<T>(value: unknown, parse: (item: unknown) => T, limit: number): T[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new PrimaryClaimError("The primary claim record has an invalid list.");
  }
  return value.map(parse);
}

function unique<T>(values: T[]) {
  if (new Set(values).size !== values.length) throw new PrimaryClaimError("Primary claim record IDs must be unique.");
  return values;
}

export function parsePrimaryClaimInventory(value: unknown): PrimaryClaim[] {
  const claims = list(value, item => {
    const claim = object(item, ["id", "page", "claim", "criterion", "scope"]);
    const page = claim.page;
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > 10_000) {
      throw new PrimaryClaimError("Each primary claim needs a source page.");
    }
    return { id: id(claim.id), page, claim: string(claim.claim, 2000), criterion: string(claim.criterion, 2000),
      scope: string(claim.scope, 2000) };
  }, 100);
  if (!claims.length) throw new PrimaryClaimError("The Generator must inventory primary claims before completing.");
  unique(claims.map(claim => claim.id));
  return claims;
}

export function assembleHostedPrimaryClaimReport(inventory: PrimaryClaim[], input: unknown) {
  if (!input || typeof input !== "object" || !("claims" in input) || !Array.isArray(input.claims)) return input;
  const checkpoint = new Map(inventory.map(claim => [claim.id, claim]));
  const claims = input.claims.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const claim = value as Record<string, unknown>;
    const frozen = typeof claim.id === "string" ? checkpoint.get(claim.id) : undefined;
    if (!frozen) return claim;
    for (const field of ["page", "claim", "criterion"] as const) {
      if (Object.hasOwn(claim, field) && claim[field] !== frozen[field]) {
        throw new PrimaryClaimError(`Claim ${frozen.id} changed its checkpointed ${field}.`);
      }
    }
    if (Object.hasOwn(claim, "scope")) {
      throw new PrimaryClaimError(`Claim ${frozen.id} must keep scope in the checkpoint and describe test conditions in coverage.`);
    }
    return { ...claim, page: frozen.page, claim: frozen.claim, criterion: frozen.criterion };
  });
  return { ...input, claims };
}

function choice<T extends string>(value: unknown, options: readonly T[]): T {
  const match = options.find(option => option === value);
  if (!match) throw new PrimaryClaimError("The primary claim record has an invalid attempt classification.");
  return match;
}

function parseCoverage(value: unknown): Coverage[] {
  return list(value, item => {
    const claim = object(item, ["id", "design", "attempts", "blocker"]);
    const attempts = list(claim.attempts, item => {
      const attempt = object(item, ["mode", "status", "detail", "run_ids"]);
      return { mode: choice(attempt.mode, modes), status: choice(attempt.status, statuses),
        detail: string(attempt.detail, 2000), run_ids: unique(list(attempt.run_ids, id, 1000)) };
    }, 12);
    return { id: id(claim.id), design: string(claim.design, 4000), attempts,
      blocker: claim.blocker === null ? null : string(claim.blocker, 2000) };
  }, 100);
}

export function preparePrimaryClaimCoverage(inventory: PrimaryClaim[], input: unknown, bundle: AssessmentBundle) {
  const coverage = parseCoverage(input);
  const records = new Map(coverage.map(record => [record.id, record]));
  if (coverage.length !== inventory.length || records.size !== inventory.length) {
    throw new PrimaryClaimError("The Generator must account for every inventoried primary claim exactly once.");
  }
  const findings = new Map(bundle.claims.map(claim => [claim.id, claim]));
  const runs = new Map(bundle.runs.map(run => [run.id, run]));
  return inventory.map(claim => {
    const record = records.get(claim.id);
    const finding = findings.get(claim.id);
    if (!record || !finding || finding.page !== claim.page || finding.claim !== claim.claim ||
        finding.criterion !== claim.criterion) {
      throw new PrimaryClaimError(`The final assessment must preserve the inventoried primary claim and decision rule for ${claim.id}.`);
    }
    const conclusive = finding.outcome === "reproduced" || finding.outcome === "discrepant";
    for (const attempt of record.attempts) {
      const fresh = attempt.mode === "original" || attempt.mode === "independent";
      const canLink = attempt.mode !== "replay" && (attempt.status === "eligible" || attempt.status === "partial");
      if ((!canLink && attempt.run_ids.length) || (attempt.mode === "replay" && attempt.status === "qualification") ||
          (attempt.status === "eligible" && (!fresh || !attempt.run_ids.length)) ||
          attempt.run_ids.some(runId => !runs.get(runId)?.measurements.some(m => m.claim_id === claim.id))) {
        throw new PrimaryClaimError(`Claim ${claim.id} coverage references ineligible or unrelated measurement runs.`);
      }
    }
    if (conclusive ? record.blocker !== null || !record.attempts.some(attempt => attempt.status === "eligible")
      : !record.blocker || !record.attempts.some(attempt => attempt.mode === "independent" || attempt.mode === "scoped")) {
      throw new PrimaryClaimError(`Claim ${claim.id} coverage needs either eligible fresh evidence or a blocker with an alternative considered.`);
    }
    return { ...record, outcome: finding.outcome };
  });
}


export function summarizePrimaryClaimCoverage(coverage: ReturnType<typeof preparePrimaryClaimCoverage>) {
  const counts = { full_scope: 0, scoped: 0, qualification_only: 0, blocked: 0 };
  for (const claim of coverage) {
    if (claim.attempts.some(attempt => attempt.status === "eligible")) counts.full_scope++;
    else if (claim.attempts.some(attempt => attempt.status === "partial" && attempt.run_ids.length)) counts.scoped++;
    else if (claim.attempts.some(attempt => attempt.status === "qualification")) counts.qualification_only++;
    else counts.blocked++;
  }
  return { primary_claims: coverage.length, ...counts };
}
