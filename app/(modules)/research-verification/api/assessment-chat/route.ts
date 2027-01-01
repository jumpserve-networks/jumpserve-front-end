import { getGoogleUser } from "@/lib/auth";
import { ASSESSMENT_CHAT_BODY_LIMIT, isAssessmentChatStep, parseAssessmentChatRequest } from "@/lib/assessment-chat";
import { answerAssessmentQuestion, readAssessmentForChat } from "@/lib/assessment-chat-server";
import { BoundedBodyError, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { readAssessmentChatPrompt } from "@/lib/jumpserve-mcp-store";

export const runtime = "nodejs";

const json = (value: object, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });

export async function GET(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return json({ error: "Sign in to chat about this assessment." }, 401);
  const query = new URL(request.url).searchParams;
  const step = query.get("step");
  if (query.size !== 1 || !isAssessmentChatStep(step)) {
    return json({ error: "A valid assessment step is required." }, 400);
  }
  try {
    if (!await getGoogleUser(token)) return json({ error: "Sign in to chat about this assessment." }, 401);
    return json({ prompt: await readAssessmentChatPrompt(step) });
  } catch {
    return json({ error: "The suggested prompt is unavailable." }, 503);
  }
}

export async function POST(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return json({ error: "Sign in to chat about this assessment." }, 401);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "A JSON chat request is required." }, 415);
  }
  let input;
  try {
    input = parseAssessmentChatRequest(JSON.parse(await readBoundedBody(request, ASSESSMENT_CHAT_BODY_LIMIT)));
  } catch (error) {
    return json({ error: "The assessment chat request is invalid or too large." }, error instanceof BoundedBodyError ? error.status : 400);
  }
  if (!input) return json({ error: "A valid assessment, step, and chat message are required." }, 400);
  try {
    const user = await getGoogleUser(token);
    if (!user) return json({ error: "Sign in to chat about this assessment." }, 401);
    const bundle = await readAssessmentForChat(user.id, input.assessmentId, input.step);
    if (!bundle) return json({ error: input.step === "breakdown" ? "The paper breakdown is unavailable." : "This completed assessment is unavailable." }, 404);
    if (input.claimId && !bundle.claims.some(claim => claim.id === input.claimId)) {
      return json({ error: "This claim is unavailable." }, 404);
    }
    const response = await answerAssessmentQuestion(bundle, input.step, input.messages, request.signal,
      { id: user.id, assessmentId: input.assessmentId }, input.claimId);
    return json({ response });
  } catch {
    return json({ error: "Assessment chat is temporarily unavailable. Try again." }, 503);
  }
}
