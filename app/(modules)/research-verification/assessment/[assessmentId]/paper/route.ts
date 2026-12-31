import { getGoogleUser } from "@/lib/auth";
import { assessmentPdfDownload, localAssessmentSourceDownload } from "@/lib/jumpserve-mcp-store";
import { isResearchId } from "@/lib/research-experiment-queue";

export const runtime = "nodejs";

export async function GET(_request: Request, { params }: { params: Promise<{ assessmentId: string }> }) {
  const { assessmentId } = await params;
  if (!isResearchId(assessmentId)) return new Response(null, { status: 404 });
  const shared = await assessmentPdfDownload(assessmentId);
  if (shared.status !== 404) return shared;
  const owner = await getGoogleUser();
  if (!owner) return shared;
  const attachment = await assessmentPdfDownload(assessmentId, owner.id);
  if (attachment.status !== 404) return attachment;
  const source = await localAssessmentSourceDownload(owner.id, assessmentId).catch(() => null);
  return source ? new Response(null, { status: 303, headers: {
    "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", Location: source,
  } }) : attachment;
}
