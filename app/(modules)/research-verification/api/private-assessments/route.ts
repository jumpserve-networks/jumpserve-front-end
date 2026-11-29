import { getGoogleUser } from "@/lib/auth";
import { readPrivateAssessmentCatalog } from "@/lib/jumpserve-mcp-store";
import { decodeAssessmentCursor } from "@/lib/research-assessment-cursor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (value: unknown, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "private, no-store", Vary: "Authorization" },
});

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const values = query.getAll("before");
  const before = values.length ? decodeAssessmentCursor(values[0]) : undefined;
  const scopes = query.getAll("scope");
  const scope = scopes[0] ?? "mine";
  if (values.length > 1 || before === null || scopes.length > 1 || (scope !== "mine" && scope !== "all") ||
      [...query.keys()].some(key => key !== "before" && key !== "scope")) {
    return json({ error: "The assessment page link is invalid." }, 400);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  try {
    const user = token ? await getGoogleUser(token) : null;
    if (!user) return json({ error: "Sign in to view saved assessments." }, 401);
    return json(await readPrivateAssessmentCatalog(user.id, before, scope));
  } catch {
    return json({ error: "Private assessments are temporarily unavailable." }, 503);
  }
}
