import { getGoogleUser } from "@/lib/auth";
import { listInProgressAssessments, listPublicInProgressAssessments, readPublicInProgressPaperTitle } from "@/lib/jumpserve-mcp-store";
import { isResearchId } from "@/lib/research-experiment-queue";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
const signIn = () => Response.json({ error: "Sign in with Google to view your assessments in progress." }, { status: 401, headers });

export async function GET(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const query = new URL(request.url).searchParams;

  try {
    if (query.get("scope") === "public") {
      const action = query.get("action");
      if (action === "title") {
        const id = query.get("assessment_id");
        if (!isResearchId(id)) return Response.json({ error: "Invalid assessment ID." }, { status: 400, headers });
        const paper = await readPublicInProgressPaperTitle(id);
        return paper ? Response.json(paper, { headers }) : Response.json({ error: "Paper title unavailable." }, { status: 404, headers });
      }
      if (action !== null) return Response.json({ error: "Invalid assessment action." }, { status: 400, headers });
      const viewer = token ? await getGoogleUser(token).catch(() => null) : null;
      return Response.json({ assessments: await listPublicInProgressAssessments(viewer?.id) }, { headers });
    }
    if (!token) return signIn();
    const owner = await getGoogleUser(token);
    if (!owner) return signIn();
    const assessments = await listInProgressAssessments(owner.id);
    return Response.json({ assessments }, { headers });
  } catch {
    return Response.json({ error: "Assessments in progress are temporarily unavailable." }, { status: 503, headers });
  }
}
