import { getGoogleUser } from "@/lib/auth";
import { listInProgressAssessments } from "@/lib/jumpserve-mcp-store";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };
const signIn = () => Response.json({ error: "Sign in with Google to view your assessments in progress." }, { status: 401, headers });

export async function GET(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return signIn();

  try {
    const owner = await getGoogleUser(token);
    if (!owner) return signIn();
    const assessments = await listInProgressAssessments(owner.id);
    return Response.json({ assessments }, { headers });
  } catch {
    return Response.json({ error: "Assessments in progress are temporarily unavailable." }, { status: 503, headers });
  }
}
