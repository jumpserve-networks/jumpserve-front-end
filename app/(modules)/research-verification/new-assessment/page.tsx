import Link from "next/link";
import { redirect } from "next/navigation";
import { ResearchHeader } from "@/app/components/research-workflow/header";
import { AssessmentStartUnavailable, LocalAssessmentUpload } from "@/app/components/research-workflow/local-assessment-upload";
import { getGoogleUser } from "@/lib/auth";
import { uploadedAssessmentCoordinator } from "@/lib/jumpserve-mcp-store";
import { localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";

export const dynamic = "force-dynamic";

export default async function NewAssessment({ searchParams }: { searchParams: Promise<{ assessment?: string | string[] }> }) {
  const { assessment } = await searchParams;
  if (isResearchId(assessment)) redirect(localAssessmentSourcePage(assessment));
  const owner = await getGoogleUser();
  const signIn = `/login?${new URLSearchParams({ next: NEW_ASSESSMENT_PATH })}`;
  const hosted = !!uploadedAssessmentCoordinator();

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-6">
      <ResearchHeader title="Assess a Paper" />
      <section className="content-panel space-y-3 rounded-xl border py-6" aria-labelledby="paper-upload">
        <h2 id="paper-upload" className="text-lg font-semibold">Upload the research paper</h2>
        <p className="text-sm text-muted-foreground">
          Upload an academic research paper in PDF format.
          {hosted ? " JumpServe will run experiments to verify the claims in the paper." : null}
        </p>
        {owner ? <LocalAssessmentUpload ownerId={owner.id} hosted={hosted} /> : <Link href={signIn} className="text-primary underline underline-offset-4">Sign in with Google to upload</Link>}
        {!hosted ? <AssessmentStartUnavailable /> : null}
      </section>
    </main>
  );
}
