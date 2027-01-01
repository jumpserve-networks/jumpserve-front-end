import { isResearchId } from "@/lib/research-experiment-queue";
import { PAPER_ASSESSMENT_STEPS, type PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { researchAssessmentStepPath } from "@/lib/research-pathways";
import { ASSESSMENT_CHAT_API_PATH } from "@/lib/test-modules";

export type AssessmentChatStep = PaperAssessmentStep;
export type AssessmentChatMessage = { role: "user" | "assistant"; content: string };
export type AssessmentChatContext = { assessmentId: string; step: AssessmentChatStep; userId: string; claimId?: string };
export type AssessmentChatDraft = { claimId: string; text: string };
export const ASSESSMENT_CHAT_MAX_MESSAGES = 7;
export const ASSESSMENT_CHAT_QUESTION_LIMIT = 4000;
export const ASSESSMENT_CHAT_ANSWER_LIMIT = 6000;
export const ASSESSMENT_CHAT_BODY_LIMIT = 208_000;

export function isAssessmentChatStep(value: unknown): value is AssessmentChatStep {
  return PAPER_ASSESSMENT_STEPS.some(step => step.id === value);
}

export function isAssessmentChatClaimId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(value);
}

export function isAssessmentChatPrompt(value: unknown): value is string {
  return typeof value === "string" && value.length <= ASSESSMENT_CHAT_QUESTION_LIMIT && !!value.trim();
}

export function assessmentChatPath(assessmentPath: string, step: AssessmentChatStep) {
  return `${assessmentPath}/chat?${new URLSearchParams({ step })}`;
}

export function assessmentChatDrawerPath(assessmentId: string, step: AssessmentChatStep, claimId?: string) {
  const query = new URLSearchParams({ chat: "1" });
  if (step === "breakdown" && claimId) query.set("chatClaim", claimId);
  return `${researchAssessmentStepPath(assessmentId, step)}?${query}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function loadAssessmentChatPrompt(step: AssessmentChatStep, token: string, signal: AbortSignal) {
  const query = new URLSearchParams({ step });
  const response = await fetch(`${ASSESSMENT_CHAT_API_PATH}?${query}`, {
    cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const result: unknown = await response.json().catch(() => null);
  return response.ok && record(result) && isAssessmentChatPrompt(result.prompt) ? result.prompt : null;
}

export function parseAssessmentChatRequest(value: unknown) {
  if (!record(value)) return null;
  const { assessment_id, step, messages, claim_id } = value;
  const expected = claim_id === undefined ? "assessment_id,messages,step" : "assessment_id,claim_id,messages,step";
  if (Object.keys(value).sort().join(",") !== expected ||
      (claim_id !== undefined && (step !== "breakdown" || !isAssessmentChatClaimId(claim_id)))) return null;
  if (!isResearchId(assessment_id) || !isAssessmentChatStep(step) || !Array.isArray(messages) ||
      messages.length < 1 || messages.length > ASSESSMENT_CHAT_MAX_MESSAGES || messages.length % 2 === 0) return null;
  const turns: AssessmentChatMessage[] = [];
  for (const item of messages) {
    const role = turns.length % 2 === 0 ? "user" : "assistant";
    const limit = role === "user" ? ASSESSMENT_CHAT_QUESTION_LIMIT : ASSESSMENT_CHAT_ANSWER_LIMIT;
    if (!record(item) || Object.keys(item).length !== 2 || item.role !== role ||
        typeof item.content !== "string" || !item.content.trim() || item.content.length > limit) return null;
    turns.push({ role, content: item.content.trim() });
  }
  return { assessmentId: assessment_id, step, messages: turns, ...(typeof claim_id === "string" && { claimId: claim_id }) };
}

export async function sendAssessmentMessage(
  { assessmentId, step, claimId }: AssessmentChatContext, messages: AssessmentChatMessage[], token: string,
) {
  const response = await fetch(ASSESSMENT_CHAT_API_PATH, {
    method: "POST", cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ assessment_id: assessmentId, step, messages, ...(claimId && { claim_id: claimId }) }),
    signal: AbortSignal.timeout(35_000),
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok || !record(result) || typeof result.response !== "string" || !result.response.trim()) {
    throw new Error(record(result) && typeof result.error === "string" ? result.error : "Assessment chat is temporarily unavailable.");
  }
  return result.response;
}
