import { getGoogleUser } from "@/lib/auth";
import { readSavedAssessmentCatalog } from "@/lib/jumpserve-mcp-store";
import { decodeAssessmentCursor } from "@/lib/research-assessment-cursor";
import { ASSESSMENT_CATALOG_BATCH_SIZE, ASSESSMENT_PAGE_SIZE } from "@/lib/research-paper-catalog";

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
  const sizes = query.getAll("page_size");
  const lineage = query.getAll("lineage");
  // Older open tabs still request the previous sort batch size.
  const size = sizes[0];
  const pageSize = size === undefined ? ASSESSMENT_PAGE_SIZE : Number(size);
  if (values.length > 1 || before === null || scopes.length > 1 || (scope !== "mine" && scope !== "all" && scope !== "public") ||
      sizes.length > 1 || (size !== undefined && size !== "50" && size !== String(ASSESSMENT_CATALOG_BATCH_SIZE)) ||
      lineage.length > 1 || (lineage.length === 1 && lineage[0] !== "1") ||
      [...query.keys()].some(key => key !== "before" && key !== "scope" && key !== "page_size" && key !== "lineage")) {
    return json({ error: "The assessment page link is invalid." }, 400);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  try {
    if (scope === "public") return json(await readSavedAssessmentCatalog(undefined, before, scope, pageSize, lineage.length === 1));
    const user = token ? await getGoogleUser(token) : null;
    if (!user) return json({ error: "Sign in to view saved assessments." }, 401);
    return json(await readSavedAssessmentCatalog(user.id, before, scope, pageSize, lineage.length === 1));
  } catch {
    return json({ error: "Saved assessments are temporarily unavailable." }, 503);
  }
}
