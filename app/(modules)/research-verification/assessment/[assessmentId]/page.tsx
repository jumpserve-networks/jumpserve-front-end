import { notFound, redirect } from "next/navigation";
import { parsePaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { isResearchId } from "@/lib/research-experiment-queue";
import { researchAssessmentStepPath, researchSearchSuffix } from "@/lib/research-pathways";

export default async function AssessmentPage({ params, searchParams }: {
  params: Promise<{ assessmentId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ assessmentId }, input] = await Promise.all([params, searchParams]);
  if (!isResearchId(assessmentId)) notFound();
  const { job, gap, run, step } = input ?? {};
  if ([job, gap, run].some(value => value !== undefined && !isResearchId(value)) || (run && !gap)) notFound();
  const retiredVerifierStep = step === "verifier" || step === "verifier-results";
  const current = retiredVerifierStep ? "results" : parsePaperAssessmentStep(step) ?? "breakdown";
  const query = { ...input };
  delete query.step;
  if (retiredVerifierStep) delete query.verifier_before;
  redirect(researchAssessmentStepPath(assessmentId, current) + researchSearchSuffix(query));
}
