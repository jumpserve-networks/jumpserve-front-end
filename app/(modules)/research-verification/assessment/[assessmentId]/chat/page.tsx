import { notFound, redirect } from "next/navigation";
import { assessmentChatDrawerPath, assessmentChatPath, isAssessmentChatStep } from "@/lib/assessment-chat";
import { readAssessmentForChat } from "@/lib/assessment-chat-server";
import { requireGoogleUser } from "@/lib/auth";
import { isResearchId } from "@/lib/research-experiment-queue";
import { researchAssessmentPath } from "@/lib/research-pathways";

export const dynamic = "force-dynamic";
export const metadata = { title: "Chat with AI", robots: { index: false, follow: false } };

export default async function AssessmentChatPage({ params, searchParams }: {
  params: Promise<{ assessmentId: string }>;
  searchParams: Promise<{ step?: string | string[] }>;
}) {
  const [{ assessmentId }, { step }] = await Promise.all([params, searchParams]);
  if (!isResearchId(assessmentId) || !isAssessmentChatStep(step)) notFound();
  const path = researchAssessmentPath(assessmentId);
  const user = await requireGoogleUser(assessmentChatPath(path, step));
  const bundle = await readAssessmentForChat(user.id, assessmentId);
  if (!bundle) notFound();
  redirect(assessmentChatDrawerPath(assessmentId, step));
}
