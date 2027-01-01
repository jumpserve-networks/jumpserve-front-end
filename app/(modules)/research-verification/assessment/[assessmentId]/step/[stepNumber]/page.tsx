import { notFound, redirect } from "next/navigation";
import { AssessmentChatDrawer, AssessmentChatTrigger } from "@/app/components/research-workflow/assessment-chat-drawer";
import { AssessmentDetail } from "@/app/components/research-workflow/assessment-detail";
import { AssessmentInputChat } from "@/app/components/research-workflow/assessment-input-chat";
import { SavedHostedWizardQuestions } from "@/app/components/research-workflow/hosted-assessment-wizard";
import { PublicUploadedAssessmentProgress, UploadedAssessmentProgress } from "@/app/components/research-workflow/local-assessment-upload";
import { PaperAssessment } from "@/app/components/research-workflow/paper-assessment";
import { PaperAssessmentSteps } from "@/app/components/research-workflow/paper-assessment-steps";
import { PaperReviewPanel } from "@/app/components/research-workflow/paper-review";
import { SharedLocalPaperAssessment } from "@/app/components/research-workflow/shared-local-paper-assessment";
import { SkillAssessment } from "@/app/components/research-workflow/skill-assessment";
import { SkillAssessmentHeader } from "@/app/components/research-workflow/skill-assessment-header";
import { isAssessmentChatClaimId } from "@/lib/assessment-chat";
import { getGoogleUser, requireGoogleUser } from "@/lib/auth";
import { assessmentMissingDependencies } from "@/lib/assessment-dependencies";
import { assessmentMaterialsContext, readCompletedSkillAssessment, readLocalAssessmentSource, readPublicInProgressPaperTitle, readPublicUploadedAssessmentProgress, readSharedSkillAssessment, readUploadedAssessmentRun, uploadedAssessmentStartsEnabled } from "@/lib/jumpserve-mcp-store";
import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import type { LocalAssessmentSource, UploadedAssessmentStatus } from "@/lib/local-assessment-source";
import { loadSharedLocalPaperAssessment } from "@/lib/local-paper-assessment-server";
import { parsePaperAssessmentStepNumber, type PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { isResearchId } from "@/lib/research-experiment-queue";
import { researchAssessmentPath, researchAssessmentStepPath, researchSearchSuffix } from "@/lib/research-pathways";

export const dynamic = "force-dynamic";
export const metadata = { title: "Assessment" };

const assessmentPageWidth = "mx-auto max-w-6xl px-4";

async function AssessmentUploadStep({ assessmentId, ownerId, paper, shared, pdfReady = true, uploadedRun, chatInitiallyOpen,
  current = "upload", verifiedSource }: {
  assessmentId: string;
  ownerId?: string;
  paper?: AssessmentBundle["paper"];
  shared: boolean;
  pdfReady?: boolean;
  uploadedRun: { status: UploadedAssessmentStatus; followUp: boolean } | null | undefined;
  chatInitiallyOpen: boolean;
  current?: PaperAssessmentStep;
  verifiedSource?: LocalAssessmentSource | null;
}) {
  const path = researchAssessmentPath(assessmentId);
  if (!ownerId && !paper) await requireGoogleUser(researchAssessmentStepPath(assessmentId, "upload"));
  if (current === "upload" && ownerId && !uploadedRun && !paper) {
    const progress = await readPublicUploadedAssessmentProgress(assessmentId).catch(() => null);
    if (progress) {
      const title = await readPublicInProgressPaperTitle(assessmentId).catch(() => null);
      return <main className={`${assessmentPageWidth} space-y-7 py-8`} data-testid="assessment-detail">
        <meta name="robots" content="noindex, nofollow" />
        <PublicUploadedAssessmentProgress key={`${ownerId}:${assessmentId}`} assessmentId={assessmentId}
          viewerId={ownerId} initialProgress={progress} title={title?.title} />
      </main>;
    }
  }
  const source = verifiedSource !== undefined ? verifiedSource
    : ownerId && !uploadedRun && !paper ? await readLocalAssessmentSource(ownerId, assessmentId).catch(() => undefined) : null;
  const unavailable = uploadedRun === undefined || source === undefined;
  const paperHeader = paper && { title: paper.title, authors: paper.authors, domain: paper.domain, url: paper.url };
  const pdfHref = (paper?.pdf_copy && pdfReady) || (!paper && (source || uploadedRun)) ? `${path}/paper` : undefined;

  return <main className={`${assessmentPageWidth} space-y-7 ${shared ? "py-6" : "py-8"}`} data-testid="assessment-detail">
    <meta name="robots" content="noindex, nofollow" />
    {ownerId && (uploadedRun || !paper) ? <UploadedAssessmentProgress key={assessmentId} assessmentId={assessmentId} ownerId={ownerId}
      source={source ?? null} status={uploadedRun?.status ?? null} followUp={uploadedRun?.followUp} unavailable={unavailable} hosted={uploadedAssessmentStartsEnabled()}
      paper={paperHeader} pdfHref={pdfHref} chatInitiallyOpen={chatInitiallyOpen} current={current} /> : paperHeader ? <>
      <PaperAssessmentSteps path={path} assessment implementation execution results />
      <AssessmentChatDrawer assessmentId={assessmentId} step="upload" defaultOpen={chatInitiallyOpen}>
        <SkillAssessmentHeader paper={paperHeader} pdfHref={pdfHref} chat={<AssessmentChatTrigger />} />
      </AssessmentChatDrawer>
      <section aria-label="Assessment progress" className="content-panel max-w-3xl rounded-xl border p-6">
        <p className="text-sm font-medium">Assessment complete.</p>
      </section>
    </> : null}
  </main>;
}

export default async function AssessmentStepPage({ params, searchParams }: {
  params: Promise<{ assessmentId: string; stepNumber: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ assessmentId, stepNumber }, input] = await Promise.all([params, searchParams]);
  const current = parsePaperAssessmentStepNumber(stepNumber);
  if (!isResearchId(assessmentId) || !current) notFound();
  const query = { ...input };
  delete query.step;
  const { job, gap, run } = query;
  if ([job, gap, run].some(value => value !== undefined && !isResearchId(value)) || (run && !gap)) notFound();
  const stepPath = researchAssessmentStepPath(assessmentId, current);
  if (input?.step !== undefined) redirect(stepPath + researchSearchSuffix(query));
  const chatInitiallyOpen = query.chat === "1";
  const chatClaimId = chatInitiallyOpen && current === "breakdown" && isAssessmentChatClaimId(query.chatClaim) ? query.chatClaim : undefined;
  delete query.chat;
  delete query.chatClaim;
  const followUp = current !== "upload" && Boolean(gap);
  if (followUp) await requireGoogleUser(stepPath + researchSearchSuffix(query));
  const [sharedSkill, user] = await Promise.all([
    followUp ? null : readSharedSkillAssessment(assessmentId).catch(() => null),
    followUp ? null : getGoogleUser().catch(() => null),
  ]);
  const [privateSkill, uploadedRun] = await Promise.all([
    user && !sharedSkill?.paper.pdf_copy
      ? readCompletedSkillAssessment(user.id, assessmentId, Boolean(sharedSkill)).catch(() => null) : null,
    user ? readUploadedAssessmentRun(user.id, assessmentId).catch(() => undefined) : null,
  ]);
  const bundle = privateSkill?.owner ? privateSkill.bundle : sharedSkill ?? privateSkill?.bundle;
  if (current === "upload") return AssessmentUploadStep({
    assessmentId, ownerId: user?.id, paper: bundle?.paper, shared: Boolean(sharedSkill), pdfReady: privateSkill?.pdfReady, uploadedRun, chatInitiallyOpen,
  });
  if (user && !bundle) {
    const verifiedSource = !uploadedRun && current === "breakdown"
      ? await readLocalAssessmentSource(user.id, assessmentId).catch(() => null) : null;
    if (uploadedRun || verifiedSource) {
      if (current === "results" && uploadedRun?.status !== "completed") {
        redirect(researchAssessmentStepPath(assessmentId, "execution") + researchSearchSuffix(query));
      }
      return AssessmentUploadStep({ assessmentId, ownerId: user.id, current, shared: false, uploadedRun, verifiedSource, chatInitiallyOpen });
    }
  }
  if (bundle) {
    const materials = current === "results" && user && privateSkill?.owner && uploadedAssessmentStartsEnabled()
      ? await assessmentMaterialsContext(user.id, assessmentId).catch(() => null) : null;
    const dependencies = current === "execution" && user && uploadedRun?.status === "completed" ? assessmentMissingDependencies(bundle) : [];
    const followUpMaterials = user && dependencies.length && uploadedAssessmentStartsEnabled()
      ? await assessmentMaterialsContext(user.id, assessmentId, true).catch(() => null) : null;
    const ownerContent = user && uploadedRun && current !== "results" ? <>
      <SavedHostedWizardQuestions assessmentId={assessmentId} ownerId={user.id}
        step={current === "breakdown" ? 2 : current === "implementation" ? 3 : 4} />
      {dependencies.map(claim => <AssessmentInputChat key={claim.id} assessmentId={assessmentId} ownerId={user.id}
        claims={[claim]} canProvide={Boolean(followUpMaterials?.available)} followUpId={followUpMaterials?.followUpId} />)}
    </> : null;
    return <main className={`${assessmentPageWidth} ${sharedSkill ? "py-6" : "py-8"}`} data-testid="assessment-detail">
      {!sharedSkill ? <meta name="robots" content="noindex, nofollow" /> : null}
      <SkillAssessment bundle={bundle} assessmentId={assessmentId} current={current} query={query} pdfReady={privateSkill?.pdfReady}
        chatInitiallyOpen={chatInitiallyOpen} {...(chatClaimId && { chatClaimId })} {...(ownerContent && { ownerContent })}
        {...(materials?.available && user ? { materialsOwner: { assessmentId, ownerId: user.id } } : {})} />
    </main>;
  }
  const local = gap ? { status: "absent" as const } : await loadSharedLocalPaperAssessment(assessmentId);
  if (local.status === "available" && user?.id !== local.owner) return <main className={`${assessmentPageWidth} space-y-6 py-6`} data-testid="assessment-detail">
    <SharedLocalPaperAssessment value={local.value} requested={current} header={<AssessmentDetail assessmentId={assessmentId} embedded />} />
  </main>;
  return <main className={`${assessmentPageWidth} space-y-6 py-6`} data-testid="assessment-detail">
    {local.status === "unavailable" ? <p role="alert" className="text-sm text-destructive">Shared local assessment details are temporarily unavailable.</p> : null}
    <PaperAssessment key={assessmentId} assessmentId={assessmentId} allowResume wizard embedded ownerOnly header={<AssessmentDetail assessmentId={assessmentId} gapId={gap as string | undefined} launchId={run as string | undefined} embedded />}><PaperReviewPanel assessmentId={assessmentId} /></PaperAssessment>
  </main>;
}
