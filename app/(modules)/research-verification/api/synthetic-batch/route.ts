import { getGoogleUser } from "@/lib/auth";
import { getTrainingBatchHistorySource, loadTrainingBatchHistory } from "@/lib/synthetic-batch-server";
import { parseTrainingBatchPage } from "@/lib/training-batch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (value: unknown, status: number) => Response.json(value, {
  status, headers: { "Cache-Control": "private, no-store" },
});

export async function GET(request: Request) {
  const pages = new URL(request.url).searchParams.getAll("page");
  const page = pages.length === 0 ? 1 : pages.length === 1 ? parseTrainingBatchPage(pages[0]) : null;
  if (page === null) return json({ error: "Invalid training batch page." }, 400);

  const user = await getGoogleUser().catch(() => undefined);
  if (user === undefined) return json({ error: "JumpServe could not verify your sign-in." }, 503);
  if (!user) return json({ error: "Sign in with Google to view training batch history." }, 401);

  const source = getTrainingBatchHistorySource();
  const history = source ? await loadTrainingBatchHistory(source, page) : null;
  return history ? json(history, 200) : json({ error: "Training batch history could not be loaded." }, 503);
}
