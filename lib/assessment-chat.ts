import { isResearchId } from "@/lib/research-experiment-queue";
import { PAPER_ASSESSMENT_STEPS, type PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { researchAssessmentStepPath } from "@/lib/research-pathways";
import { ASSESSMENT_CHAT_API_PATH } from "@/lib/test-modules";

export type AssessmentChatStep = PaperAssessmentStep;
export type AssessmentChatMessage = { role: "user" | "assistant"; content: string };
export type AssessmentChatContext = { assessmentId: string; step: AssessmentChatStep; userId: string };
export const ASSESSMENT_CHAT_MAX_MESSAGES = 7;
export const ASSESSMENT_CHAT_QUESTION_LIMIT = 4000;
export const ASSESSMENT_CHAT_ANSWER_LIMIT = 6000;
export const ASSESSMENT_CHAT_BODY_LIMIT = 208_000;

export function isAssessmentChatStep(value: unknown): value is AssessmentChatStep {
  return PAPER_ASSESSMENT_STEPS.some(step => step.id === value);
}

export function isAssessmentChatPrompt(value: unknown): value is string {
  return typeof value === "string" && value.length <= ASSESSMENT_CHAT_QUESTION_LIMIT && !!value.trim();
}

export function assessmentChatPath(assessmentPath: string, step: AssessmentChatStep) {
  return `${assessmentPath}/chat?${new URLSearchParams({ step })}`;
}

export function assessmentChatDrawerPath(assessmentId: string, step: AssessmentChatStep) {
  return `${researchAssessmentStepPath(assessmentId, step)}?chat=1`;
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
  if (!record(value) || Object.keys(value).sort().join(",") !== "assessment_id,messages,step") return null;
  const { assessment_id, step, messages } = value;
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
  return { assessmentId: assessment_id, step, messages: turns };
}

export async function sendAssessmentMessage(
  { assessmentId, step }: AssessmentChatContext, messages: AssessmentChatMessage[], token: string,
) {
  const response = await fetch(ASSESSMENT_CHAT_API_PATH, {
    method: "POST", cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ assessment_id: assessmentId, step, messages }),
    signal: AbortSignal.timeout(35_000),
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok || !record(result) || typeof result.response !== "string" || !result.response.trim()) {
    throw new Error(record(result) && typeof result.error === "string" ? result.error : "Assessment chat is temporarily unavailable.");
  }
  return result.response;
}
