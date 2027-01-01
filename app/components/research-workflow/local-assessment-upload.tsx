"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition, type FormEvent, type ReactNode, type Ref } from "react";
import { WorkerHeartbeat } from "@/app/components/platform-worker-heartbeat";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { readBrowserSession, requireAccessToken } from "@/lib/browser-auth";
import { assessmentExpectsWorkerHeartbeat, EXPERIMENT_TIME_ERROR, fetchUploadedAssessmentProgress, formatExperimentMinutes, isExperimentMinutes, isUploadedAssessmentStatus, LOCAL_ASSESSMENT_SOURCE_API, MAX_EXPERIMENT_MINUTES, PAPER_UPLOAD_BUCKET, readUploadedPaperTitle, uploadedAssessmentFailureMessage, uploadedAssessmentWorkerSteps, type AssessmentVisibility, type LocalAssessmentSource, type UploadedAssessmentRunProgress, type UploadedAssessmentStatus } from "@/lib/local-assessment-source";
import { workerHeartbeat } from "@/lib/platform-worker-heartbeat";
import type { PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { researchAssessmentPath, researchAssessmentStepPath } from "@/lib/research-pathways";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES, paperUploadMetadata } from "@/lib/research-paper-upload";
import { createClient } from "@/lib/supabase/client";
import { formatTrainingBatchDuration } from "@/lib/training-batch";
import { campaignProgressText, workerTaskLabels, type UploadedWorkerSummary } from "@/lib/uploaded-worker-summary";
import { cn } from "@/lib/utils";
import { AssessmentAdvancedOptions, ExperimentTimeSlider, experimentMinutesFromForm } from "./assessment-advanced-options";
import { AssessmentChatDrawer, AssessmentChatTrigger } from "./assessment-chat-drawer";
import { AssessmentMaterialsFields, hasSupportingMaterials, materialsFormValues, startWithSupportingMaterials } from "./assessment-materials-fields";
import { AssessmentVisibilityChoice } from "./assessment-visibility-choice";
import { AssessmentPaperPreview, continueHostedWizard, HostedExperimentPlan, HostedWizardQuestions, useHostedAssessmentWizard } from "./hosted-assessment-wizard";
import { PaperAssessmentSteps } from "./paper-assessment-steps";
import { useUploadedAssessments } from "./paper-uploads-provider";
import { SkillAssessmentHeader, type SkillAssessmentHeaderPaper } from "./skill-assessment-header";
import { UploadedWorkerHistory } from "./uploaded-worker-history";

async function requestSource(action: "reserve" | "verify" | "start", assessmentId: string, { sha256, byte_count }: LocalAssessmentSource, token: string, visibility?: AssessmentVisibility, maxExperimentMinutes?: number) {
  const response = await fetch(LOCAL_ASSESSMENT_SOURCE_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, assessment_id: assessmentId, sha256, byte_count, visibility, max_experiment_minutes: maxExperimentMinutes }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error ?? "JumpServe could not upload the PDF. Try again.");
  return result;
}

export function AssessmentStartUnavailable() {
  return <Button type="button" variant="secondary" disabled>Start assessment</Button>;
}

export function LocalAssessmentUpload({ ownerId, materialsAvailable }: { ownerId: string; materialsAvailable: boolean }) {
  const router = useRouter();
  const { track } = useUploadedAssessments();
  const [pendingNavigation, startNavigation] = useTransition();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [visibility, setVisibility] = useState<AssessmentVisibility>("public");
  const reservation = useRef<{ id: string; sha256: string } | null>(null);
  const busy = Boolean(progress) || pendingNavigation;

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError("");
    setProgress("Checking PDF…");
    const form = new FormData(event.currentTarget);
    const maxExperimentMinutes = experimentMinutesFromForm(form);
    if (!isExperimentMinutes(maxExperimentMinutes)) {
      setError(EXPERIMENT_TIME_ERROR);
      setProgress("");
      return;
    }
    const file = form.get("paper");
    if (!(file instanceof File)) {
      setError("Choose a PDF to upload.");
      setProgress("");
      return;
    }
    const fileName = file.name;
    const materials = materialsFormValues(form);
    const withMaterials = materialsAvailable && hasSupportingMaterials(materials);
    const hostedId = withMaterials ? undefined : crypto.randomUUID();
    let trackedId = hostedId;
    let verifiedSource: LocalAssessmentSource | undefined;
    function report(message: string) {
      if (withMaterials) setProgress(message);
      if (trackedId) track({ assessmentId: trackedId, ownerId, status: "uploading", fileName, message, visibility,
        maxExperimentMinutes, source: withMaterials ? undefined : verifiedSource });
    }
    if (hostedId) {
      report("Checking PDF…");
    }
    try {
      const metadata = await paperUploadMetadata(file, LOCAL_ASSESSMENT_PDF_MAX_BYTES);
      const assessmentId = hostedId ?? (reservation.current?.sha256 === metadata.sha256 ? reservation.current.id : crypto.randomUUID());
      reservation.current = { id: assessmentId, sha256: metadata.sha256 };
      trackedId = assessmentId;
      report("Preparing upload…");
      const token = await requireAccessToken("Sign in with Google to upload a paper.", ownerId);
      const ticket = await requestSource("reserve", assessmentId, metadata, token);
      let uploadError: string | undefined;
      if (ticket.status === "pending") {
        report("Uploading PDF…");
        try {
          const pdf = file.slice(0, file.size, "application/pdf");
          const { error } = await createClient().storage.from(PAPER_UPLOAD_BUCKET)
            .uploadToSignedUrl(ticket.path, ticket.token, pdf, { contentType: "application/pdf", upsert: false });
          uploadError = error?.message;
        } catch {
          uploadError = "Could not reach private PDF storage.";
        }
      }
      report("Verifying PDF…");
      try {
        // A lost response or simultaneous upload can still leave the exact PDF in storage.
        await requestSource("verify", assessmentId, metadata, token);
      } catch (error) {
        throw uploadError ? new Error(`PDF upload could not be confirmed. ${uploadError}`) : error;
      }
      verifiedSource = metadata;
      report(withMaterials ? "Preparing supporting materials…" : "Queuing assessment…");
      if (hostedId) startNavigation(() => router.replace(researchAssessmentStepPath(hostedId, "breakdown")));
      const status = withMaterials ? await startWithSupportingMaterials({ values: materials, sourceId: assessmentId, assessmentId, token, visibility, maxExperimentMinutes })
        : (await requestSource("start", assessmentId, metadata, token, visibility, maxExperimentMinutes)).status;
      if (!isUploadedAssessmentStatus(status)) throw new Error("JumpServe could not confirm the assessment start. Try again.");
      track({ assessmentId, ownerId, status, fileName });
      if (withMaterials) startNavigation(() => router.replace(researchAssessmentStepPath(assessmentId, "breakdown")));
    } catch (error) {
      const message = error instanceof Error ? error.message : "JumpServe could not upload the PDF. Try again.";
      if (trackedId) track({ assessmentId: trackedId, ownerId, status: "upload_failed", fileName, message, visibility,
        maxExperimentMinutes, source: withMaterials ? undefined : verifiedSource });
      if (!hostedId) setError(message);
    } finally {
      setProgress("");
    }
  }

  return (
    <form onSubmit={upload} className="max-w-xl space-y-3">
      <label htmlFor="assessment-source-pdf" className="text-sm font-medium">Research paper PDF</label>
      <Input id="assessment-source-pdf" name="paper" type="file" accept=".pdf,application/pdf" required disabled={busy} aria-describedby="assessment-source-hint" />
      <p id="assessment-source-hint" className="text-sm text-muted-foreground">Up to {LOCAL_ASSESSMENT_PDF_MAX_BYTES / 1_000_000} MB.</p>
      <AssessmentAdvancedOptions disabled={busy} slider>
        <div className="border-t pt-3">
          <AssessmentVisibilityChoice visibility={visibility} onChange={setVisibility} disabled={busy} />
        </div>
        {materialsAvailable ? <section className="space-y-3 border-t pt-3" aria-labelledby="assessment-supporting-materials">
          <h3 id="assessment-supporting-materials" className="text-sm font-medium">Supporting materials (optional)</h3>
          <AssessmentMaterialsFields disabled={busy} onChange={() => { reservation.current = null; }} />
        </section> : null}
      </AssessmentAdvancedOptions>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy}>Upload and start assessment</Button>
        <span role="status" className="text-sm text-muted-foreground">{progress || (pendingNavigation ? "Opening assessment…" : "")}</span>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </form>
  );
}

export function UploadedAssessmentProgress({ assessmentId, ownerId, source, status, followUp, unavailable, hosted, paper, pdfHref,
  chatInitiallyOpen, current = "upload" }: {
  assessmentId: string;
  ownerId: string;
  source: LocalAssessmentSource | null;
  status: UploadedAssessmentStatus | null;
  followUp?: boolean;
  unavailable: boolean;
  hosted: boolean;
  paper?: SkillAssessmentHeaderPaper;
  pdfHref?: string;
  chatInitiallyOpen?: boolean;
  current?: PaperAssessmentStep;
}) {
  const router = useRouter();
  const { runs, track, advanceStep, progressRequest, clearProgressRequest } = useUploadedAssessments();
  const progressPanel = useRef<HTMLElement>(null);
  const progressBorder = useRef<SVGRectElement>(null);
  const highlight = useRef<Animation | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  const advanceInFlight = useRef(false);
  const [visibility, setVisibility] = useState<AssessmentVisibility | undefined>();
  const [error, setError] = useState("");
  const [sourceTitle, setSourceTitle] = useState<string | null>(null);
  const notice = runs.find(run => run.assessmentId === assessmentId && run.ownerId === ownerId);
  const upload = notice?.status === "uploading" || notice?.status === "upload_failed" ? notice : null;
  const currentStatus = isUploadedAssessmentStatus(notice?.status) ? notice.status : status;
  const detail = notice && "progress" in notice ? notice.progress : undefined;
  const detailUnavailable = notice && "unavailable" in notice && notice.unavailable;
  const verifiedSource = source ?? upload?.source;
  const selectedVisibility = visibility ?? upload?.visibility ?? "public";
  const missingStatus = unavailable && !upload && (hosted || !verifiedSource);
  const refresh = missingStatus && !currentStatus;
  const completed = currentStatus === "completed";
  const stepsAvailable = completed;
  const active = currentStatus === "queued" || currentStatus === "running";
  const step = current === "breakdown" ? 2 : current === "implementation" ? 3 : current === "execution" ? 4 : null;
  const workerStep = detail?.wizard_step;
  const preparing = step === 2 || step === 3;
  const compact = step === 2;
  const paused = currentStatus === "awaiting_continue" || currentStatus === "awaiting_inputs";
  const wizard = useHostedAssessmentWizard(assessmentId, ownerId, step !== null && Boolean(currentStatus),
    active || paused || currentStatus === "awaiting_extension");
  const pending = Object.values(wizard.state.questions ?? {}).filter(question => !Object.hasOwn(wizard.state.answers, question.id));
  const paperReady = wizard.claims.length > 0 && !pending.some(question => question.step === 2);
  const chatReady = Boolean(paper) && completed || current === "breakdown" && wizard.claims.length > 0;
  const overview = wizard.state.overview;
  const planReady = Boolean(wizard.state.experiments?.length) && !pending.some(question => question.step <= 3);
  const paperTitle = paper?.title;
  const readSourceTitle = !paperTitle && !currentStatus && !upload && Boolean(verifiedSource);

  useEffect(() => {
    if (progressRequest?.assessmentId !== assessmentId || progressRequest.ownerId !== ownerId) return;
    const panel = progressPanel.current;
    if (!panel) return;
    panel.scrollIntoView?.({ block: "nearest" });
    highlight.current?.cancel();
    highlight.current = progressBorder.current?.animate?.([
      { strokeDashoffset: "100", opacity: 1 },
      { strokeDashoffset: "0", opacity: 1, offset: 0.4 },
      { strokeDashoffset: "0", opacity: 1, offset: 0.75 },
      { strokeDashoffset: "0", opacity: 0 },
    ], { duration: 2400, fill: "none" });
    clearProgressRequest(progressRequest);
  }, [assessmentId, ownerId, progressRequest, clearProgressRequest]);

  useEffect(() => () => highlight.current?.cancel(), []);

  useEffect(() => {
    if (!readSourceTitle) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requireAccessToken("Sign in to view the paper title.", ownerId)
      .then(token => readUploadedPaperTitle(assessmentId, token, signal))
      .then(title => { if (!signal.aborted) setSourceTitle(title); })
      .catch(() => { /* Keep the upload filename when the paper title is unavailable. */ });
    return () => controller.abort();
  }, [assessmentId, ownerId, readSourceTitle]);

  useEffect(() => {
    if (completed && !paper) router.refresh();
  }, [completed, paper, router]);

  useEffect(() => {
    if (status) track({ assessmentId, ownerId, status, followUp, paperTitle, silent: status === "completed" });
  }, [assessmentId, ownerId, status, followUp, paperTitle, track]);

  useEffect(() => {
    if (!refresh) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 5000);
    return () => window.clearInterval(interval);
  }, [refresh, router]);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hosted || !verifiedSource || starting) return;
    const maxExperimentMinutes = experimentMinutesFromForm(new FormData(event.currentTarget));
    if (!isExperimentMinutes(maxExperimentMinutes)) {
      setError(EXPERIMENT_TIME_ERROR);
      return;
    }
    setStarting(true);
    setError("");
    try {
      const token = await requireAccessToken("Sign in with Google to start the assessment.", ownerId);
      const result = await requestSource("start", assessmentId, verifiedSource, token, selectedVisibility, maxExperimentMinutes);
      if (isUploadedAssessmentStatus(result.status)) track({ assessmentId, ownerId, status: result.status, paperTitle: sourceTitle ?? undefined });
      else router.refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not start the assessment. Try again.");
    } finally {
      setStarting(false);
    }
  }

  async function advance(from: 2 | 3) {
    if (advanceInFlight.current) return;
    advanceInFlight.current = true;
    setAdvancing(true);
    setError("");
    try {
      await continueHostedWizard(assessmentId, ownerId, from);
      advanceStep(assessmentId, ownerId, from);
      router.push(researchAssessmentStepPath(assessmentId, from === 2 ? "implementation" : "execution"));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "JumpServe could not confirm the next step. Try again.");
    } finally {
      advanceInFlight.current = false;
      setAdvancing(false);
    }
  }

  const path = researchAssessmentPath(assessmentId);
  const sourceDownload = currentStatus || verifiedSource ? `${LOCAL_ASSESSMENT_SOURCE_API}?assessment_id=${assessmentId}` : undefined;
  const paperPdf = pdfHref ?? sourceDownload;
  const needsApproval = preparing && workerStep === step && currentStatus === "awaiting_continue" &&
    (step === 2 ? paperReady : planReady);
  const canOpenPlan = workerStep ? workerStep >= 3 : !paused && Boolean(detail) && paperReady;
  const canOpenExecution = workerStep ? workerStep === 4 : !paused && Boolean(detail) && planReady;
  const next = current === "breakdown" && canOpenPlan ? "implementation" :
    current === "implementation" && canOpenExecution ? "execution" : current === "execution" && completed ? "results" : null;
  const preparingThisStep = preparing && (!workerStep || workerStep === step);
  let compactStatus = upload?.message ?? "Preparing your assessment…";
  if (currentStatus === "failed") compactStatus = "This assessment stopped.";
  else if (completed || workerStep && workerStep > 2) compactStatus = "Paper breakdown ready.";
  else if (currentStatus === "awaiting_inputs" && preparingThisStep) compactStatus = "Waiting for your reply.";
  else if (currentStatus === "awaiting_continue" && preparingThisStep) compactStatus = "Paper breakdown ready. Worker stopped.";
  else if (detailUnavailable || wizard.unavailable) compactStatus = "Progress is temporarily unavailable.";
  else if (currentStatus === "queued") compactStatus = "Waiting for a worker.";
  else if (currentStatus === "running") compactStatus = paperReady ? "Paper breakdown ready." : "Reading the paper…";
  const questionStep = pending.find(question => question.step !== step)?.step;
  const uploadStart = !currentStatus && !refresh && verifiedSource && upload?.status !== "uploading" &&
    (hosted ? <form className="space-y-2" onSubmit={start}>
      <AssessmentVisibilityChoice visibility={selectedVisibility} onChange={setVisibility} disabled={starting} />
      <AssessmentAdvancedOptions defaultMinutes={upload?.maxExperimentMinutes} disabled={starting} />
      <Button type="submit" disabled={starting}>{starting ? "Queuing assessment…" : "Start assessment"}</Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </form> : <AssessmentStartUnavailable />);
  return <AssessmentChatDrawer key={`${assessmentId}:${current}`} assessmentId={assessmentId} step={current}
    defaultOpen={chatInitiallyOpen} available={chatReady}>
    <PaperAssessmentSteps current={current} path={path} executionTitle="Experiment Activity" assessment={stepsAvailable || Boolean(verifiedSource || currentStatus)}
      implementation={stepsAvailable || canOpenPlan || current === "implementation"}
      execution={stepsAvailable || canOpenExecution || current === "execution" || currentStatus === "awaiting_extension"}
      results={stepsAvailable} />
    <SkillAssessmentHeader paper={paper ?? { title: notice?.paperTitle ?? sourceTitle ?? notice?.fileName ?? "Assess a Paper" }}
      chat={chatReady ? <AssessmentChatTrigger /> : null} pdfHref={paperPdf} />
    {compact ? <section ref={progressPanel} className="scroll-mt-24">
      <p role={currentStatus === "failed" ? "alert" : "status"} className="text-sm text-muted-foreground">{compactStatus}</p>
      {uploadStart}
    </section> : null}
    {step !== null ? <HostedWizardQuestions assessmentId={assessmentId} ownerId={ownerId} step={step}
      wizard={wizard} closed={completed || currentStatus === "failed"} /> : null}
    {questionStep && (active || paused) ? <Link className="text-sm text-primary underline underline-offset-4"
      href={`${path}/step/${questionStep}`}>Answer JumpServe’s question on Step {questionStep}</Link> : null}
    {step !== null && !compact && wizard.unavailable ? <p role="status" className="text-sm text-muted-foreground">
      Assessment details are temporarily unavailable.
    </p> : null}
    {current === "breakdown" ? <>
      {paperReady && overview ? <section aria-label="Paper breakdown" className="space-y-4">
        <h2 className="text-lg font-semibold">Paper Breakdown</h2>
        <p className="whitespace-pre-wrap">{overview.text}</p>
        <p className="text-xs text-muted-foreground">PDF pages {overview.pages.join(", ")}</p>
      </section> : null}
      {paperPdf ? <AssessmentPaperPreview pdfHref={paperPdf} claims={wizard.claims} /> : null}
    </> : null}
    {(current === "implementation" || current === "execution") && planReady && wizard.state.experiments ?
      <HostedExperimentPlan assessmentId={assessmentId} experiments={wizard.state.experiments}
        activity={wizard.state.activity} summary={detail?.worker_summary} running={current === "execution"} /> : null}
    {needsApproval ? <Button type="button" disabled={advancing} onClick={() => void advance(step)}>
      {advancing ? "Continuing…" : "Continue"}
    </Button> : next ? <Button nativeButton={false} render={<Link href={researchAssessmentStepPath(assessmentId, next)} />}>
      Continue
    </Button> : null}
    {preparing && error && currentStatus ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {!compact ? <AssessmentProgressPanel progress={currentStatus === "running" && (current === "execution" || current === "upload") ? detail : null}
      panelRef={progressPanel} borderRef={progressBorder}>
      {currentStatus ? <>
        {completed ? <p role="status" className="text-sm font-medium">Assessment complete.</p> : null}
        {workerStep === 3 && step === 3 && paused ? <p role="status" className="text-sm">
          {currentStatus === "awaiting_continue" ? "Experiment plan ready. Worker stopped." : "Waiting for your reply."}
        </p> : null}
        {paused && workerStep && workerStep !== 4 ? <Link className="text-sm text-primary underline underline-offset-4"
          href={researchAssessmentStepPath(assessmentId, workerStep === 2 ? "breakdown" : "implementation")}>
          Review Step {workerStep}
        </Link> : null}
        {(current === "execution" || current === "upload") && currentStatus === "awaiting_extension" && detail?.experiment_extension_requested_at &&
          isExperimentMinutes(detail.max_experiment_minutes) ? <AssessmentTimeExtension
            key={detail.experiment_extension_requested_at} assessmentId={assessmentId} ownerId={ownerId}
            requestedAt={detail.experiment_extension_requested_at} currentMinutes={detail.max_experiment_minutes} /> : null}
        {currentStatus === "failed" ? <p role="alert" className="text-sm text-destructive">
          {uploadedAssessmentFailureMessage(detail)}
        </p> : null}
        {detail ? <UploadedAssessmentTimeline progress={detail} status={currentStatus} updatesUnavailable={detailUnavailable} /> : active
          ? <p role="status" className="text-sm text-muted-foreground">
            {currentStatus === "queued" ? "Waiting for a virtual machine worker." : "The assessment is running."}
          </p> : null}
        {detailUnavailable ? <p role="status" className="text-sm text-muted-foreground">
          {detail ? "Updates are temporarily unavailable. Showing the last recorded progress." : "Detailed progress is temporarily unavailable."}
        </p> : null}
        {active ? <p className="text-sm text-muted-foreground">You can navigate away from this page.  The assessment will continue in the background.</p> : null}
        <UploadedWorkerHistory key={ownerId + assessmentId} assessmentId={assessmentId} ownerId={ownerId} active={active} />
      </> : <>
        {upload ? <p role={upload.status === "upload_failed" ? "alert" : "status"}
          className={upload.status === "upload_failed" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{upload.message}</p> : null}
        {refresh ? <p role="status" className="text-sm text-muted-foreground">Assessment progress is temporarily unavailable. Retrying…</p> : null}
        {!refresh && !upload && !verifiedSource ? <p className="text-sm text-muted-foreground">No upload progress is available for this assessment.</p> : null}
        {uploadStart}
      </>}
    </AssessmentProgressPanel> : null}
  </AssessmentChatDrawer>;
}

function AssessmentProgressPanel({ progress, panelRef, borderRef, children }: {
  progress?: UploadedAssessmentRunProgress | null;
  panelRef?: Ref<HTMLElement>;
  borderRef?: Ref<SVGRectElement>;
  children: ReactNode;
}) {
  const showHeartbeat = progress && assessmentExpectsWorkerHeartbeat(progress);

  return <section ref={panelRef} aria-labelledby="paper-upload-progress"
    className={cn("content-panel relative scroll-mt-20 rounded-xl border p-6", showHeartbeat ? "@container" : "max-w-3xl")}>
    {borderRef ? <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full overflow-visible text-primary">
      <rect ref={borderRef} width="100%" height="100%" rx={6} pathLength={100} fill="none"
        stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeDasharray={100} strokeDashoffset={100} opacity={0} />
    </svg> : null}
    <div className={cn("grid gap-3", showHeartbeat && "@3xl:grid-cols-[minmax(0,1fr)_14rem] @3xl:gap-x-8")}>
      <h2 id="paper-upload-progress" className="text-lg font-semibold">Assessment progress</h2>
      {showHeartbeat ? <aside aria-labelledby="paper-worker-heartbeat"
        className="min-w-0 @3xl:col-start-2 @3xl:row-span-2 @3xl:row-start-1 @3xl:self-start @3xl:border-l @3xl:pl-4">
        <h3 id="paper-worker-heartbeat" className="text-sm font-medium">Worker heartbeat</h3>
        <WorkerHeartbeat seenAt={progress.worker_heartbeat_at} />
      </aside> : null}
      <div className="min-w-0 space-y-3">{children}</div>
    </div>
  </section>;
}

function AssessmentTimeExtension({ assessmentId, ownerId, requestedAt, currentMinutes }: {
  assessmentId: string;
  ownerId: string;
  requestedAt: string;
  currentMinutes: number;
}) {
  const maximum = MAX_EXPERIMENT_MINUTES - currentMinutes;
  const [minutes, setMinutes] = useState(Math.min(30, maximum));
  const [submitting, setSubmitting] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");

  async function answer(additionalMinutes: number) {
    if (submitting || confirmed) return;
    setSubmitting(true);
    setError("");
    try {
      const token = await requireAccessToken("Sign in to respond to the time extension.", ownerId);
      const response = await fetch(LOCAL_ASSESSMENT_SOURCE_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ action: "answer_time_extension", assessment_id: assessmentId,
          requested_at: requestedAt, additional_minutes: additionalMinutes }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.status !== "accepted") {
        throw new Error(result?.error ?? "JumpServe could not confirm your time extension decision.");
      }
      setConfirmed(true);
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not save your decision. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return <section className="space-y-3 border-b pb-4" aria-labelledby="assessment-extension-heading">
    <h3 id="assessment-extension-heading" className="font-semibold">Extend the experiment time?</h3>
    <p className="text-sm text-muted-foreground">
      The assessment paused at its current time limit with experiments still to do. More time starts when a worker resumes from the checkpoint.
    </p>
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      if (isExperimentMinutes(minutes) && minutes <= maximum) void answer(minutes);
    }}>
      {maximum > 0 ? <ExperimentTimeSlider label="Additional experiment time" minutes={minutes} onChange={setMinutes}
        maximum={maximum} step={1} disabled={submitting || confirmed} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={maximum < 1 || submitting || confirmed}>Extend time</Button>
        <Button type="button" variant="outline" disabled={submitting || confirmed} onClick={() => void answer(0)}>
          Finish with saved evidence
        </Button>
      </div>
    </form>
    {confirmed ? <p role="status" className="text-sm">Decision saved. Waiting for a worker.</p> : null}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </section>;
}

export function PublicUploadedAssessmentProgress({ assessmentId, viewerId, initialProgress, title }: {
  assessmentId: string;
  viewerId: string;
  initialProgress: UploadedAssessmentRunProgress;
  title?: string | null;
}) {
  const router = useRouter();
  const [progress, setProgress] = useState<UploadedAssessmentRunProgress | null>(initialProgress);
  const [unavailable, setUnavailable] = useState(false);
  const active = !!progress && progress.status !== "completed" && progress.status !== "failed";

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const session = await readBrowserSession();
          signal.throwIfAborted();
          const next = session?.user.id === viewerId
            ? await fetchUploadedAssessmentProgress(assessmentId, session.access_token, signal, "public") : null;
          if (signal.aborted) return;
          setProgress(next);
          setUnavailable(false);
          if (!next || next.status === "failed") return;
          if (next.status === "completed") {
            router.refresh();
            return;
          }
        } catch {
          if (!signal.aborted) setUnavailable(true);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 5000);
    }
    timer = window.setTimeout(refresh, 5000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, assessmentId, router, viewerId]);

  return <>
    <PaperAssessmentSteps path={researchAssessmentPath(assessmentId)} />
    <SkillAssessmentHeader paper={{ title: (progress && title) || "Assess a Paper" }} />
    <AssessmentProgressPanel progress={progress}>
      {progress ? <>
        {progress.status === "completed" ? <p role="status" className="text-sm font-medium">Assessment complete.</p> : null}
        {progress.status.startsWith("awaiting_") ? <p role="status" className="text-sm">Assessment paused for the owner’s decision.</p> : null}
        {progress.status === "failed" ? <p role="alert" className="text-sm text-destructive">{uploadedAssessmentFailureMessage(progress)}</p> : null}
        <UploadedAssessmentTimeline progress={progress} status={progress.status} updatesUnavailable={unavailable} />
        {unavailable ? <p role="status" className="text-sm text-muted-foreground">Updates are temporarily unavailable. Showing the last recorded progress.</p> : null}
      </> : <p role="status" className="text-sm text-muted-foreground">Assessment progress is no longer available.</p>}
    </AssessmentProgressPanel>
  </>;
}

function UploadedAssessmentTimeline({ progress, status, updatesUnavailable }: {
  progress: UploadedAssessmentRunProgress;
  status: UploadedAssessmentStatus;
  updatesUnavailable?: boolean;
}) {
  const active = status === "queued" || status === "running";
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const initial = window.setTimeout(tick, 0);
    const timer = active ? window.setInterval(tick, 1000) : undefined;
    return () => { window.clearTimeout(initial); window.clearInterval(timer); };
  }, [active]);

  const queued = { label: "Queued for a worker", at: progress.requested_at };
  const stages = uploadedAssessmentWorkerSteps(progress);
  const stage = status === "queued" ? queued : stages.at(-1) ?? queued;
  const steps = [queued, ...stages].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const end = progress.finished_at ? Date.parse(progress.finished_at) : active ? now ?? NaN : NaN;
  const elapsed = end - Date.parse(progress.requested_at);
  const delayed = status === "queued" && !progress.started_at && !updatesUnavailable && elapsed >= 5 * 60_000;
  const timeLimit = isExperimentMinutes(progress.max_experiment_minutes) ? formatExperimentMinutes(progress.max_experiment_minutes) : null;
  const hasTiming = Number.isFinite(elapsed) || timeLimit !== null;
  const time = (at: string) => now === null ? "…" : new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

  const summary = progress.worker_summary;
  const live = status === "running" && !updatesUnavailable;
  const expectsHeartbeat = assessmentExpectsWorkerHeartbeat(progress);
  const checkpointTask = live && (progress.checkpoint_status === "paused" ? "Waiting for checkpoint storage"
    : progress.checkpoint_status === "recovering" ? "Recovering retained evidence" : undefined);
  const recordedTasks = summary && status !== "queued" && (expectsHeartbeat || !live) ? recordedWorkerTasks(summary) : null;
  const workerCurrent = recordedTasks && live && progress.worker_summary_current &&
    workerHeartbeat(progress.worker_heartbeat_at, now).state === "fresh";
  const tasks = checkpointTask ? [{ label: checkpointTask, at: null }] : recordedTasks ?? [{ label: stage.label, at: null }];
  const taskHeading = checkpointTask || workerCurrent ? "Working on"
    : recordedTasks ? "Last recorded activity"
    : active && !updatesUnavailable ? "Current stage" : "Last recorded stage";
  const milestones = summary ? [
    ...(summary.claims_identified_at ? [{
      label: `Identified ${summary.claims_identified} primary ${summary.claims_identified === 1 ? "claim" : "claims"}`,
      at: summary.claims_identified_at,
    }] : []),
    ...(summary.protocol_frozen_at ? [{ label: "Froze the experiment protocol", at: summary.protocol_frozen_at }] : []),
    ...summary.campaigns.filter(campaign => campaign.completed > 0 && campaign.last_completed_at).map(campaign => ({
      label: `Experiment ${campaign.experiment} · Evidence saved for ${campaign.completed} of ${campaign.planned} trials`,
      at: campaign.last_completed_at,
    })),
  ].sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "")).slice(-6) : [];

  return <section aria-label="Assessment timeline" className="space-y-3 border-t pt-4">
    {delayed ? <p role="status" className="text-sm text-muted-foreground">
      Worker assignment is taking longer than usual. Your assessment is still in the queue.
    </p> : null}
    {status !== "completed" || hasTiming ? <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      {status !== "completed" ? <div className="min-w-0 space-y-1">
        <h3 className="text-sm font-medium">{taskHeading}</h3>
        <ul className="space-y-1">
          {tasks.map(({ label, at }) => <li key={label} className="flex flex-wrap items-baseline gap-x-3 text-sm">
            <span>{label}</span>
            {at ? <time className="tabular-nums text-muted-foreground" dateTime={at}>{time(at)}</time> : null}
          </li>)}
        </ul>
      </div> : null}
      {hasTiming ? <div className="space-y-1 text-sm text-muted-foreground">
        {Number.isFinite(elapsed) ? <p className="tabular-nums">{formatTrainingBatchDuration(Math.max(0, elapsed))} elapsed</p> : null}
        {timeLimit ? <p>Maximum experiment time <span className="font-medium text-foreground">{timeLimit}</span></p> : null}
      </div> : null}
    </div> : null}
    {progress.last_checkpoint_saved_at || progress.checkpoint_status ? <div className="space-y-1">
      <p className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
        <span className="font-medium">Last checkpoint saved</span>
        {progress.last_checkpoint_saved_at
          ? <time className="tabular-nums text-muted-foreground" dateTime={progress.last_checkpoint_saved_at}>
            {now === null ? "…" : new Date(progress.last_checkpoint_saved_at).toLocaleString()}
          </time>
          : <span className="text-muted-foreground">Awaiting the first checkpoint</span>}
      </p>
      {progress.checkpoint_status === "paused" ? <p className="text-sm text-muted-foreground">
        Checkpoint storage is unavailable. The worker will wait before starting another trial.
      </p> : null}
      {progress.checkpoint_status === "recovering" ? <p className="text-sm text-muted-foreground">
        Resuming the assessment from retained evidence.
      </p> : null}
    </div> : null}
    {milestones.length > 0 ? <div className="space-y-1 border-t pt-3">
      <h3 className="text-sm font-medium">Completed milestones</h3>
      <ul className="space-y-1">
        {milestones.map(({ label, at }) => <li key={label} className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
          <span>{label}</span>
          {at ? <time className="tabular-nums text-muted-foreground" dateTime={at}>{time(at)}</time> : null}
        </li>)}
      </ul>
    </div> : null}
    <details>
      <summary className="w-fit cursor-pointer text-sm font-medium">Run stages</summary>
      <ol className="mt-2 space-y-2 border-l pl-4">
        {steps.map(step => <li key={step.label} aria-current={active && step === stage ? "step" : undefined}
          className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
          <span className={step === stage ? "font-medium" : "text-muted-foreground"}>{step.label}{step === stage && !active ? " (last recorded stage)" : ""}</span>
          <time className="tabular-nums text-muted-foreground" dateTime={step.at}>{time(step.at)}</time>
        </li>)}
      </ol>
    </details>
  </section>;
}

function recordedWorkerTasks(summary: UploadedWorkerSummary) {
  if (summary.task === "generating" || summary.task === "continuing_experiments") {
    const recorded = summary.campaigns.filter(campaign => campaign.state !== "retained" && campaign.state !== "finished");
    if (recorded.length) {
      return recorded.slice(0, 3).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        .map(campaign => ({ label: campaignProgressText(campaign), at: campaign.at }));
    }
  }
  const label = summary.task !== "generating" ? workerTaskLabels[summary.task]
    : summary.protocol_frozen_at ? "Running the experiment plan"
    : summary.claims_identified ? "Preparing the experiment protocol" : "Identifying primary claims";
  return [{ label, at: summary.at }];
}
