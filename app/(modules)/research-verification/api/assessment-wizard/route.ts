import { getGoogleUser } from "@/lib/auth";
import { parsePrimaryClaimInventory } from "@/lib/assessment-primary-claims";
import { isWizardId, parseWizardAnswer, parseWizardState, WIZARD_REPLY_LIMIT } from "@/lib/hosted-assessment-wizard";
import { BoundedBodyError, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { answerHostedAssessmentQuestion, continueHostedAssessment, readHostedAssessmentWizard } from "@/lib/jumpserve-mcp-store";
import { isResearchId } from "@/lib/research-experiment-queue";

export const runtime = "nodejs";

const json = (value: object, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });

function session(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  return token ? getGoogleUser(token) : null;
}

export async function GET(request: Request) {
  const assessmentId = new URL(request.url).searchParams.get("assessment_id");
  if (!isResearchId(assessmentId)) return json({ error: "A valid assessment is required." }, 400);
  try {
    const owner = await session(request);
    if (!owner) return json({ error: "Sign in to view your assessment." }, 401);
    const wizard = await readHostedAssessmentWizard(owner.id, assessmentId);
    if (!wizard) return json({ error: "Assessment not found." }, 404);
    const claims = wizard.claims.length ? parsePrimaryClaimInventory(wizard.claims) : [];
    return json({ state: parseWizardState(wizard.state), claims });
  } catch {
    return json({ error: "Assessment details are temporarily unavailable." }, 503);
  }
}

export async function POST(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return json({ error: "A JSON reply is required." }, 415);
  }
  let input;
  try {
    input = JSON.parse(await readBoundedBody(request, WIZARD_REPLY_LIMIT));
  } catch (error) {
    return json({ error: "The reply is invalid or too large." }, error instanceof BoundedBodyError ? error.status : 400);
  }
  if (input?.action === "continue") {
    if (!isResearchId(input.assessment_id) || (input.step !== 2 && input.step !== 3) ||
        Object.keys(input).sort().join(",") !== "action,assessment_id,step") {
      return json({ error: "A valid assessment step is required." }, 400);
    }
    try {
      const owner = await session(request);
      if (!owner) return json({ error: "Sign in to continue your assessment." }, 401);
      return await continueHostedAssessment(owner.id, input.assessment_id, input.step)
        ? json({ status: "accepted" })
        : json({ error: "This step is not ready to continue." }, 409);
    } catch {
      return json({ error: "JumpServe could not confirm the next step. Try again." }, 503);
    }
  }
  const text = parseWizardAnswer(input?.text);
  if (!isResearchId(input?.assessment_id) || !isWizardId(input?.question_id) || text === undefined ||
      Object.keys(input).sort().join(",") !== "assessment_id,question_id,text") {
    return json({ error: "Enter a reply of up to 2,000 characters without credentials or private access links." }, 400);
  }
  try {
    const owner = await session(request);
    if (!owner) return json({ error: "Sign in to reply to JumpServe." }, 401);
    const answer = await answerHostedAssessmentQuestion(owner.id, input.assessment_id, input.question_id, text);
    if (!answer) return json({ error: "Question not found." }, 404);
    if (answer.conflict) return json({ error: "This question is no longer open. Refresh to see its latest status." }, 409);
    return json({ answer });
  } catch {
    return json({ error: "JumpServe could not save the reply. Try again." }, 503);
  }
}
