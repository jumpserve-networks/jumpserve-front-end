import { isPaperSha256 } from "@/lib/local-assessment-source";
import { RESEARCH_WORKFLOW_MODULE_PATH } from "@/lib/test-modules";

export const ASSESSMENT_MATERIALS_API = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-materials`;
export const ASSESSMENT_MATERIALS_BUCKET = "research-assessment-materials";
export const MAX_MATERIAL_BYTES = 32_000_000;
export const MAX_REPOSITORY_BYTES = 16_000_000;
export const MAX_CLARIFICATION_LENGTH = 2000;
export const MAX_MATERIAL_CLAIMS = 50;
export const claimIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;

export type MaterialFile = { name: string; sha256: string; byte_count: number };
export type MaterialRepository = { url: string; revision: string };
export type MaterialClaim = { id: string; page: number; claim: string; criterion: string };
export type Materials = { file?: MaterialFile; repository?: MaterialRepository; clarification?: string };
export type MaterialsTarget = {
  claims: Array<MaterialClaim & { previous_finding?: string }>;
  experiments?: Array<{ title: string; claim_ids: string[]; prerequisites: string[]; steps: Array<{ title: string; instructions: string }> }>;
};
export type MaterialsSnapshot = Materials & { archive?: MaterialFile; target?: MaterialsTarget };
export type MaterialsReceipt = { fileName?: string; repository?: MaterialRepository; snapshotReady: boolean; clarificationProvided: boolean };

export function parseMaterialFile(value: unknown): MaterialFile | null {
  if (!value || typeof value !== "object") return null;
  const { name, sha256, byte_count } = value as MaterialFile;
  if (typeof name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,119}$/u.test(name) ||
      !isPaperSha256(sha256) || !Number.isSafeInteger(byte_count) || byte_count < 1 || byte_count > MAX_MATERIAL_BYTES) return null;
  return { name, sha256, byte_count };
}

export function githubMaterialRepository(url: string) {
  return /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,100})$/i.exec(url);
}

export function parseMaterialRepository(value: unknown): MaterialRepository | null {
  if (!value || typeof value !== "object") return null;
  const { url, revision } = value as MaterialRepository;
  if (typeof url !== "string" || url.length > 1000 || typeof revision !== "string" ||
      !/^[A-Za-z0-9._/-]{0,120}$/.test(revision)) return null;
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port ||
      parsed.search || parsed.hash) return null;
  if (parsed.hostname === "github.com") {
    const normalized = parsed.href.replace(/\/$|\.git\/?$/, "");
    if (!githubMaterialRepository(normalized) || !/^[a-f0-9]{40}$/i.test(revision)) return null;
    return { url: normalized, revision: revision.toLowerCase() };
  }
  return { url: parsed.href, revision };
}

export function assertMaterialsTarget(target: MaterialsTarget, claims: MaterialClaim[]) {
  const expected = new Map(target.claims.map(claim => [claim.id, claim]));
  if (claims.length !== expected.size || new Set(claims.map(claim => claim.id)).size !== expected.size ||
      claims.some(claim => {
        const original = expected.get(claim.id);
        return !original || original.page !== claim.page || original.claim !== claim.claim || original.criterion !== claim.criterion;
      })) throw new Error("The follow-up must use the selected claim identities and original decision rules.");
}
