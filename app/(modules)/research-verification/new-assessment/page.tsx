import { ResearchHeader } from "@/app/components/research-workflow/header";
import { AssessmentPrompt } from "@/app/components/research-workflow/assessment-prompt";
import { LocalAssessmentUpload, UploadedAssessmentProgress } from "@/app/components/research-workflow/local-assessment-upload";
import { PaperAssessmentSteps } from "@/app/components/research-workflow/paper-assessment-steps";
import { Button } from "@/app/components/ui/button";
import Link from "next/link";
import { redirect } from "next/navigation";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";
import { getGoogleUser } from "@/lib/auth";
import { readLocalAssessmentSource, readUploadedAssessmentStatus, uploadedAssessmentCoordinator } from "@/lib/jumpserve-mcp-store";
import { LOCAL_ASSESSMENT_SOURCE_API, localAssessmentPrompt, localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";
import { researchAssessmentPath } from "@/lib/research-pathways";

export const dynamic = "force-dynamic";

export default async function NewAssessment({ searchParams }: { searchParams: Promise<{ assessment?: string | string[] }> }) {
  const [owner, query] = await Promise.all([getGoogleUser(), searchParams]);
  const assessmentId = isResearchId(query.assessment) ? query.assessment : undefined;
  const resumePath = assessmentId ? localAssessmentSourcePage(assessmentId) : NEW_ASSESSMENT_PATH;
  const signIn = `/login?${new URLSearchParams({ next: resumePath })}`;
  const hosted = !!uploadedAssessmentCoordinator();
  const run = owner && assessmentId
    ? await readUploadedAssessmentStatus(owner.id, assessmentId).catch(() => undefined) : null;
  if (run === "completed" && assessmentId) redirect(researchAssessmentPath(assessmentId));
  const result = owner && assessmentId && !run ? await readLocalAssessmentSource(owner.id, assessmentId)
    .then(source => ({ source, error: source ? undefined : "This PDF is unavailable in your account. Upload the PDF to continue." }))
    .catch(() => ({ source: null, error: "Private PDF storage is temporarily unavailable. Reload the page to try again." })) : null;

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-6">
      <ResearchHeader title="Assess a Paper" />
      <PaperAssessmentSteps />
      <section className="content-panel space-y-3 rounded-xl border p-6" aria-labelledby="paper-upload">
        <h2 id="paper-upload" className="text-lg font-semibold">Upload the research paper</h2>
        {owner && assessmentId && (run || result?.source) ? <>
          <p className="break-all text-sm">Assessment ID <code>{assessmentId}</code></p>
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            <a href={`${LOCAL_ASSESSMENT_SOURCE_API}?assessment_id=${assessmentId}`} className="text-primary underline underline-offset-4">Download PDF</a>
            <Link href={NEW_ASSESSMENT_PATH} className="text-primary underline underline-offset-4">Upload another paper</Link>
          </div>
          {hosted || run ? <UploadedAssessmentProgress key={assessmentId} assessmentId={assessmentId} ownerId={owner.id} source={result?.source ?? null}
            status={run ?? null} unavailable={run === undefined} />
            : <AssessmentPrompt value={localAssessmentPrompt(assessmentId)} />}
        </> : <>
          <p className="text-sm text-muted-foreground">
            Upload an academic research paper in PDF format.
            {hosted ? " JumpServe will run experiments to verify the claims in the paper." : null}
          </p>
          {result?.error ? <p role="alert" className="text-sm text-destructive">{result.error}</p> : null}
          {owner ? <LocalAssessmentUpload ownerId={owner.id} hosted={hosted} /> : <Link href={signIn} className="text-primary underline underline-offset-4">Sign in with Google to upload</Link>}
        </>}
        {!hosted && !run ? <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="button" variant="secondary" disabled aria-describedby="assessment-start-unavailable">Start assessment</Button>
          <p id="assessment-start-unavailable" className="text-sm text-muted-foreground">Starting assessments from this site is unavailable in this environment.</p>
        </div> : null}
      </section>
    </main>
  );
}
