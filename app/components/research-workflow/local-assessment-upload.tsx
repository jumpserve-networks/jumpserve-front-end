"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { requireAccessToken } from "@/lib/browser-auth";
import { isUploadedAssessmentStatus, LOCAL_ASSESSMENT_SOURCE_API, localAssessmentSourcePage, PAPER_UPLOAD_BUCKET, readUploadedPaperTitle, uploadedAssessmentStages, type AssessmentVisibility, type LocalAssessmentSource, type UploadedAssessmentRunProgress, type UploadedAssessmentStage, type UploadedAssessmentStatus } from "@/lib/local-assessment-source";
import { researchAssessmentPath } from "@/lib/research-pathways";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES, paperUploadMetadata } from "@/lib/research-paper-upload";
import { createClient } from "@/lib/supabase/client";
import { formatTrainingBatchDuration } from "@/lib/training-batch";
import { AssessmentMaterialsFields, hasSupportingMaterials, materialsFormValues, startWithSupportingMaterials } from "./assessment-materials-fields";
import { PaperAssessmentSteps } from "./paper-assessment-steps";
import { useUploadedAssessments } from "./paper-uploads-provider";
import { SkillAssessmentHeader, type SkillAssessmentHeaderPaper } from "./skill-assessment-header";

async function requestSource(action: "reserve" | "verify" | "start", assessmentId: string, { sha256, byte_count }: LocalAssessmentSource, token: string, visibility?: AssessmentVisibility) {
  const response = await fetch(LOCAL_ASSESSMENT_SOURCE_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, assessment_id: assessmentId, sha256, byte_count, visibility }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error ?? "JumpServe could not upload the PDF. Try again.");
  return result;
}

function VisibilityChoice({ visibility, onChange, disabled }: {
  visibility: AssessmentVisibility; onChange: (visibility: AssessmentVisibility) => void; disabled: boolean;
}) {
  return <fieldset disabled={disabled} className="space-y-2">
    <legend className="text-sm font-medium">Assessment visibility</legend>
    <div className="space-y-2 text-sm">
      <label className="flex items-start gap-2">
        <Input className="mt-0.5 size-4 shrink-0 border-0 p-0 accent-primary shadow-none dark:bg-transparent" type="radio" name="assessment-visibility" value="public"
          checked={visibility === "public"} onChange={() => onChange("public")} />
        <span><span className="font-medium">Public</span><span className="block text-muted-foreground">Anyone can view the completed assessment. Your uploaded PDF stays private.</span></span>
      </label>
      <label className="flex items-start gap-2">
        <Input className="mt-0.5 size-4 shrink-0 border-0 p-0 accent-primary shadow-none dark:bg-transparent" type="radio" name="assessment-visibility" value="private"
          checked={visibility === "private"} onChange={() => onChange("private")} />
        <span><span className="font-medium">Private</span><span className="block text-muted-foreground">Only you can view the assessment.</span></span>
      </label>
    </div>
  </fieldset>;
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
  const [hasMaterials, setHasMaterials] = useState(false);
  const reservation = useRef<{ id: string; sha256: string } | null>(null);
  const busy = Boolean(progress) || pendingNavigation;

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError("");
    setProgress("Checking PDF…");
    const form = new FormData(event.currentTarget);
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
    function report(message: string) {
      if (hostedId) track({ assessmentId: hostedId, ownerId, status: "uploading", fileName, message, visibility });
      else setProgress(message);
    }
    if (hostedId) {
      report("Checking PDF…");
      startNavigation(() => router.replace(localAssessmentSourcePage(hostedId)));
    }
    let verifiedSource: LocalAssessmentSource | undefined;
    try {
      const metadata = await paperUploadMetadata(file, LOCAL_ASSESSMENT_PDF_MAX_BYTES);
      const assessmentId = hostedId ?? (reservation.current?.sha256 === metadata.sha256 ? reservation.current.id : crypto.randomUUID());
      reservation.current = { id: assessmentId, sha256: metadata.sha256 };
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
      const status = withMaterials ? await startWithSupportingMaterials({ values: materials, sourceId: assessmentId, assessmentId, token })
        : (await requestSource("start", assessmentId, metadata, token, visibility)).status;
      if (!isUploadedAssessmentStatus(status)) throw new Error("JumpServe could not confirm the assessment start. Try again.");
      track({ assessmentId, ownerId, status, fileName });
      if (withMaterials) startNavigation(() => router.replace(localAssessmentSourcePage(assessmentId)));
    } catch (error) {
      const message = error instanceof Error ? error.message : "JumpServe could not upload the PDF. Try again.";
      if (hostedId) track({ assessmentId: hostedId, ownerId, status: "upload_failed", fileName, message, visibility, source: verifiedSource });
      else setError(message);
    } finally {
      setProgress("");
    }
  }

  return (
    <form onSubmit={upload} className="max-w-xl space-y-3">
      <label htmlFor="assessment-source-pdf" className="text-sm font-medium">Research paper PDF</label>
      <Input id="assessment-source-pdf" name="paper" type="file" accept=".pdf,application/pdf" required disabled={busy} aria-describedby="assessment-source-hint" />
      <p id="assessment-source-hint" className="text-sm text-muted-foreground">Up to {LOCAL_ASSESSMENT_PDF_MAX_BYTES / 1_000_000} MB. Your upload is private.</p>
      {materialsAvailable ? <details className="space-y-3 py-1">
          <summary className="cursor-pointer text-sm font-medium">Supporting materials (optional)</summary>
          <p className="text-xs text-muted-foreground">Assessments that use supporting materials start private.</p>
          <AssessmentMaterialsFields disabled={busy} onChange={value => {
            reservation.current = null;
            setHasMaterials(value);
          }} />
        </details> : null}
      <VisibilityChoice visibility={hasMaterials ? "private" : visibility} onChange={setVisibility} disabled={busy || hasMaterials} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy}>Upload and start assessment</Button>
        <span role="status" className="text-sm text-muted-foreground">{progress || (pendingNavigation ? "Opening assessment…" : "")}</span>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </form>
  );
}

export function UploadedAssessmentProgress({ assessmentId, ownerId, source, status, unavailable, hosted, paper, pdfHref, chatInitiallyOpen }: {
  assessmentId: string;
  ownerId: string;
  source: LocalAssessmentSource | null;
  status: UploadedAssessmentStatus | null;
  unavailable: boolean;
  hosted: boolean;
  paper?: SkillAssessmentHeaderPaper;
  pdfHref?: string;
  chatInitiallyOpen?: boolean;
}) {
  const router = useRouter();
  const { runs, track } = useUploadedAssessments();
  const [starting, setStarting] = useState(false);
  const [visibility, setVisibility] = useState<AssessmentVisibility | undefined>();
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<UploadedAssessmentRunProgress | null>(null);
  const [detailUnavailable, setDetailUnavailable] = useState(false);
  const [sourceTitle, setSourceTitle] = useState<string | null>(null);
  const notice = runs.find(run => run.assessmentId === assessmentId && run.ownerId === ownerId);
  const upload = notice?.status === "uploading" || notice?.status === "upload_failed" ? notice : null;
  const trackedStatus = isUploadedAssessmentStatus(notice?.status) ? notice.status : status;
  const currentStatus = trackedStatus === "completed" || trackedStatus === "failed" ? trackedStatus : detail?.status ?? trackedStatus;
  const verifiedSource = source ?? upload?.source;
  const selectedVisibility = visibility ?? upload?.visibility ?? "public";
  const missingStatus = unavailable && !upload && (hosted || !verifiedSource);
  const monitor = Boolean(trackedStatus) || missingStatus;
  const refresh = missingStatus && !currentStatus;
  const completed = currentStatus === "completed";
  const active = currentStatus === "queued" || currentStatus === "running";
  const readSourceTitle = !paper && Boolean(currentStatus || verifiedSource);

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
    if (status) track({ assessmentId, ownerId, status });
  }, [assessmentId, ownerId, status, track]);

  useEffect(() => {
    if (!monitor) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      if (!document.hidden) {
        try {
          const token = await requireAccessToken("Sign in to check your assessment.", ownerId);
          signal.throwIfAborted();
          const query = new URLSearchParams({ action: "progress", assessment_id: assessmentId });
          const response = await fetch(`${LOCAL_ASSESSMENT_SOURCE_API}?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          });
          const update: UploadedAssessmentRunProgress = await response.json();
          if (!response.ok || !isUploadedAssessmentStatus(update?.status) ||
              typeof update.requested_at !== "string" || !update.milestones) {
            throw new Error("Assessment progress is unavailable.");
          }
          if (signal.aborted) return;
          setDetail(update);
          setDetailUnavailable(false);
          if (update.status === "completed" || update.status === "failed") return;
        } catch {
          if (!signal.aborted) setDetailUnavailable(true);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(poll, 5000);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [assessmentId, monitor, ownerId]);

  useEffect(() => {
    if (!refresh) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 5000);
    return () => window.clearInterval(interval);
  }, [refresh, router]);

  async function start() {
    if (!hosted || !verifiedSource || starting) return;
    setStarting(true);
    setError("");
    try {
      const token = await requireAccessToken("Sign in with Google to start the assessment.", ownerId);
      const result = await requestSource("start", assessmentId, verifiedSource, token, selectedVisibility);
      if (isUploadedAssessmentStatus(result.status)) track({ assessmentId, ownerId, status: result.status });
      else router.refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not start the assessment. Try again.");
    } finally {
      setStarting(false);
    }
  }

  const path = researchAssessmentPath(assessmentId);
  const sourceDownload = currentStatus || verifiedSource ? `${LOCAL_ASSESSMENT_SOURCE_API}?assessment_id=${assessmentId}` : undefined;
  return <>
    <PaperAssessmentSteps path={path} assessment={completed} implementation={completed} execution={completed} results={completed} />
    <SkillAssessmentHeader paper={paper ?? { title: sourceTitle ?? notice?.fileName ?? "Assess a Paper" }} assessmentId={assessmentId}
      step="upload" chatReady={Boolean(paper)} chatInitiallyOpen={chatInitiallyOpen} pdfHref={pdfHref ?? sourceDownload} />
    <section className="content-panel space-y-3 rounded-xl border p-6" aria-labelledby="paper-upload-progress">
      <h2 id="paper-upload-progress" className="text-lg font-semibold">Assessment progress</h2>
      {currentStatus ? <div className="space-y-3">
        {completed ? <p role="status" className="text-sm font-medium">Assessment complete.</p> : null}
        {currentStatus === "failed" ? <p role="alert" className="text-sm text-destructive">
          The assessment could not be completed. Upload the paper again to start a new run.
        </p> : null}
        {detail ? <UploadedAssessmentTimeline progress={detail} status={currentStatus} /> : active
          ? <p role="status" className="text-sm text-muted-foreground">
            {currentStatus === "queued" ? "Waiting for a virtual machine worker." : "The assessment is running."}
          </p> : null}
        {detailUnavailable ? <p role="status" className="text-sm text-muted-foreground">
          {detail ? "Updates are temporarily unavailable. Showing the last recorded progress." : "Detailed progress is temporarily unavailable."}
        </p> : null}
        {active ? <p className="text-sm text-muted-foreground">The assessment continues in the background.</p> : null}
      </div> : <>
        {upload ? <p role={upload.status === "upload_failed" ? "alert" : "status"}
          className={upload.status === "upload_failed" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{upload.message}</p> : null}
        {refresh ? <p role="status" className="text-sm text-muted-foreground">Assessment progress is temporarily unavailable. Retrying…</p> : null}
        {!refresh && !upload && !verifiedSource ? <p className="text-sm text-muted-foreground">No upload progress is available for this assessment.</p> : null}
        {!refresh && verifiedSource && upload?.status !== "uploading" ? hosted ? <div className="space-y-2">
          <VisibilityChoice visibility={selectedVisibility} onChange={setVisibility} disabled={starting} />
          <Button onClick={start} disabled={starting}>{starting ? "Queuing assessment…" : "Start assessment"}</Button>
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        </div> : <AssessmentStartUnavailable /> : null}
      </>}
    </section>
  </>;
}

const milestoneLabels: Record<UploadedAssessmentStage, string> = {
  provisioning: "Starting virtual machine",
  preparing_worker: "Preparing worker environment",
  generating: "Running the Generator",
  collecting: "Collecting worker output",
  validating: "Validating the assessment",
  saving: "Saving the assessment",
};

function UploadedAssessmentTimeline({ progress, status }: { progress: UploadedAssessmentRunProgress; status: UploadedAssessmentStatus }) {
  const active = status === "queued" || status === "running";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const steps = [{ label: "Queued for a worker", at: progress.requested_at }];
  if (progress.started_at) steps.push({ label: "Preparing paper and guidance", at: progress.started_at });
  for (const stage of uploadedAssessmentStages) {
    const at = progress.milestones[stage];
    if (at) steps.push({ label: milestoneLabels[stage], at });
  }
  const end = progress.finished_at ? Date.parse(progress.finished_at) : active ? now : NaN;
  const elapsed = end - Date.parse(progress.requested_at);

  return <section aria-label="Assessment timeline" className="space-y-3 border-t pt-4">
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h3 className="font-semibold">Run progress</h3>
      {Number.isFinite(elapsed) ? <p className="text-sm tabular-nums text-muted-foreground">
        {formatTrainingBatchDuration(Math.max(0, elapsed))} elapsed
      </p> : null}
    </div>
    <ol className="space-y-2 border-l pl-4">
      {steps.map(({ label, at }, index) => {
        const last = index === steps.length - 1;
        return <li key={label} aria-current={last && active ? "step" : undefined}
          className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
          <span className={last ? "font-medium" : "text-muted-foreground"}>{label}{last && !active ? " (last recorded stage)" : ""}</span>
          <time className="tabular-nums text-muted-foreground" dateTime={at}>{new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}</time>
        </li>;
      })}
    </ol>
  </section>;
}
