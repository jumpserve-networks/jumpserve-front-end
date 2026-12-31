"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { CheckCircle2, CircleAlert, LoaderCircle, X } from "lucide-react";
import { Button, buttonVariants } from "@/app/components/ui/button";
import { useUserPreferences } from "@/app/components/user-preferences";
import { PaperUploadManager } from "@/lib/paper-upload-manager";
import { paperIntakeRequest } from "@/lib/paper-intake-client";
import { createClient } from "@/lib/supabase/client";
import { researchAssessmentPath, researchAssessmentStepPath } from "@/lib/research-pathways";
import { assessmentActivityHeading, type AssessmentActivity } from "@/lib/assessment-notifications";
import { cn } from "@/lib/utils";
import { PaperWorkManager } from "@/lib/paper-work-manager";
import { paperWorkStatus, advancePaperReviews } from "@/lib/paper-work-client";
import { PaperWorkScope, PaperWorkNotices } from "./paper-work-provider";
import { requireAccessToken } from "@/lib/browser-auth";
import { fetchUploadedAssessmentProgress, readUploadedPaperTitle, uploadedAssessmentStages, uploadedAssessmentWorkerSteps, type AssessmentVisibility, type LocalAssessmentSource, type UploadedAssessmentRunProgress, type UploadedAssessmentStatus } from "@/lib/local-assessment-source";

const Context = createContext<PaperUploadManager | null>(null);
type UploadedPaper = {
  assessmentId: string;
  ownerId: string;
  fileName?: string;
  paperTitle?: string;
  dismissed?: boolean;
};
type UploadedRun = UploadedPaper & {
  status: UploadedAssessmentStatus;
  followUp?: boolean;
  unavailable?: boolean;
  progress?: UploadedAssessmentRunProgress;
};
type UploadedTransfer = UploadedPaper & {
  status: "uploading" | "upload_failed";
  message: string;
  visibility: AssessmentVisibility;
  maxExperimentMinutes?: number;
  source?: LocalAssessmentSource;
};
type UploadedActivity = UploadedRun | UploadedTransfer;
type ProgressRequest = Pick<UploadedPaper, "assessmentId" | "ownerId">;

function isUploadedTransfer(run: UploadedActivity): run is UploadedTransfer {
  return run.status === "uploading" || run.status === "upload_failed";
}

const UploadedRuns = createContext<{
  runs: UploadedActivity[];
  track: (run: UploadedActivity) => void;
  progressRequest: ProgressRequest | null;
  clearProgressRequest: (request: ProgressRequest) => void;
} | null>(null);

function MonitorUploadedAssessment({ assessmentId, ownerId, pollProgress, loadTitle, onProgress, onTitle }: {
  assessmentId: string;
  ownerId: string;
  pollProgress: boolean;
  loadTitle: boolean;
  onProgress: (assessmentId: string, ownerId: string, progress: UploadedAssessmentRunProgress | null) => void;
  onTitle: (assessmentId: string, ownerId: string, title: string) => void;
}) {
  useEffect(() => {
    if (!pollProgress) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const token = await requireAccessToken("Sign in to check your assessment.", ownerId);
          signal.throwIfAborted();
          const progress = await fetchUploadedAssessmentProgress(assessmentId, token, signal);
          if (signal.aborted) return;
          onProgress(assessmentId, ownerId, progress);
          if (progress?.status === "completed" || progress?.status === "failed") return;
        } catch {
          if (!signal.aborted) onProgress(assessmentId, ownerId, null);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [assessmentId, ownerId, pollProgress, onProgress]);

  useEffect(() => {
    if (!loadTitle) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requireAccessToken("Sign in to view the paper title.", ownerId)
      .then(token => {
        signal.throwIfAborted();
        return readUploadedPaperTitle(assessmentId, token, signal);
      })
      .then(title => { if (title && !signal.aborted) onTitle(assessmentId, ownerId, title); })
      .catch(() => { /* Keep the current toast label when the paper title is unavailable. */ });
    return () => controller.abort();
  }, [assessmentId, ownerId, loadTitle, onTitle]);
  return null;
}

const uploadedStatus = {
  queued: ["queued", "Waiting for a virtual machine worker."],
  running: ["running", "A virtual machine has been started to assess this paper."],
  awaiting_extension: ["needs more time", "Open the assessment to extend the experiment time or finish with saved evidence."],
  completed: ["complete", "Your results are saved in JumpServe."],
  failed: ["failed", "Open the assessment details to upload the paper again."],
} as const;

function UploadedAssessmentNotice({ run, onDismiss, onViewProgress }: {
  run: UploadedActivity;
  onDismiss: () => void;
  onViewProgress: () => void;
}) {
  const transfer = isUploadedTransfer(run);
  const completed = run.status === "completed";
  const needsInputs = completed && !transfer && run.progress?.needs_inputs === true;
  const [label, description] = needsInputs
    ? ["needs your input", "I saved the work so far. Can you help with what’s missing?"]
    : transfer
    ? [run.status === "upload_failed" ? "Assessment could not start" : "Starting assessment", run.message]
    : uploadedStatus[run.status];
  const title = transfer ? label : `${run.followUp ? "Follow-up assessment" : "Assessment"} ${label}`;
  const paperTitle = run.paperTitle ?? run.fileName;
  const pending = run.status === "uploading" || run.status === "queued" || run.status === "running";
  const unavailable = pending && !transfer && run.unavailable;
  const stage = run.status === "running" && run.progress
    ? uploadedAssessmentWorkerSteps(run.progress).at(-1)?.label : undefined;
  const Icon = unavailable || needsInputs ? CircleAlert : pending ? LoaderCircle : completed ? CheckCircle2 : CircleAlert;
  const destination = transfer && !run.source ? "upload" : needsInputs || run.status === "awaiting_extension" ? "execution"
    : pending || completed ? "breakdown" : "upload";
  return <article data-uploaded-assessment-notice={run.assessmentId} aria-atomic="true" className="content-panel space-y-2 rounded-xl border border-primary/40 bg-card p-4 text-card-foreground shadow-lg">
    <div className="flex items-start justify-between gap-3">
      <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden="true" className={cn("size-4 shrink-0 text-primary", pending && !unavailable && "animate-spin")} />
        {title}
      </h2>
      <Button variant="ghost" size="icon-sm" className="-mt-1 shrink-0" aria-label={`Dismiss assessment status${paperTitle ? ` for ${paperTitle}` : ""}`} onClick={onDismiss}>
        <X aria-hidden="true" />
      </Button>
    </div>
    {paperTitle ? <p className="break-words text-sm font-medium">{paperTitle}</p> : null}
    {stage || !unavailable ? <p className="text-sm text-muted-foreground">{stage ?? description}</p> : null}
    {unavailable ? <p className="text-sm text-muted-foreground">Status is temporarily unavailable. Retrying…</p> : null}
    <Link prefetch={false} href={researchAssessmentStepPath(run.assessmentId, destination)}
      scroll={pending ? false : undefined} onClick={completed ? onDismiss : pending ? event => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (event.currentTarget.pathname === window.location.pathname) event.preventDefault();
        onViewProgress();
      } : undefined} className={buttonVariants({ size: "sm" })}>
      {needsInputs ? "Reply to JumpServe" : completed ? "View assessment" : pending ? "View progress" : "View details"}
    </Link>
  </article>;
}

function AssessmentNotice({ activity, stale, onDismiss }: { activity: AssessmentActivity; stale: boolean; onDismiss: () => void }) {
  const pending = activity.phase !== "finished" && activity.status !== "unavailable" && !stale;
  const success = activity.phase === "finished" && activity.status === "completed";
  const Icon = pending ? LoaderCircle : success ? CheckCircle2 : CircleAlert;
  return <article data-assessment-notice={activity.id} aria-atomic="true" className="content-panel space-y-3 rounded-xl border border-primary/40 bg-card p-4 text-card-foreground shadow-lg">
    <div className="flex items-start justify-between gap-3"><div className="flex min-w-0 items-start gap-2"><span aria-hidden="true" className={cn("mt-0.5 shrink-0 text-primary", pending && "animate-spin")}><Icon className="size-4" /></span><h2 className="text-sm font-semibold">{assessmentActivityHeading(activity)}</h2></div><Button variant="ghost" size="icon-sm" className="shrink-0 text-foreground" aria-label={`Dismiss assessment notification for ${activity.title}`} onClick={onDismiss}><X aria-hidden="true" /></Button></div>
    <p className="break-words text-sm font-medium">{activity.title}</p>
    {stale ? <p className="text-sm text-warning">Status is temporarily unavailable. {activity.counts ? "The last recorded progress is shown." : "JumpServe will retry automatically."}{activity.statusError ? <span className="mt-1 block">{activity.statusError}</span> : null}</p> : null}
    {activity.status === "unavailable" ? <p className="text-sm text-muted-foreground">Current assessment progress is unknown.</p> : activity.phase === "preparing" ? <p className="text-sm text-muted-foreground">Extracting the paper information for your review.</p> : activity.counts ? <div className="space-y-1 text-sm text-muted-foreground"><p>{activity.counts.finished} of {activity.counts.total} recorded claim checks finished.</p><p>{activity.counts.reproduced} reproduced · {activity.counts.discrepant} discrepant{activity.counts.blocked ? ` · ${activity.counts.blocked} need attention` : ""}</p>{activity.phase === "assessing" ? <p>{activity.counts.running} running · {activity.counts.queued} queued{activity.counts.waiting ? ` · ${activity.counts.waiting} waiting` : ""}</p> : null}</div> : <p className="text-sm text-muted-foreground">Waiting for recorded claim status.</p>}
    {pending ? <div role="progressbar" aria-label={activity.phase === "preparing" ? "Paper preparation in progress" : "Paper assessment in progress"} className="h-1 overflow-hidden rounded-full bg-primary/20"><div className="h-full w-full animate-pulse rounded-full bg-primary/60" /></div> : null}
    <Link prefetch={false} href={researchAssessmentPath(activity.id)} onClick={onDismiss} className={buttonVariants({ size: "sm" })}>View Assessment</Link>
    {activity.phase !== "finished" ? <p className="text-xs text-muted-foreground">{activity.phase === "preparing" ? "Preparation continues in the background." : "You can navigate away from this page.  The assessment will continue in the background."}</p> : null}
  </article>;
}

export function PaperUploadsProvider({ children }: { children: ReactNode }) {
  const ownerId = useUserPreferences()?.userId ?? null;
  const [previousOwner, setPreviousOwner] = useState(ownerId);
  const [tracked, setTracked] = useState<UploadedActivity[]>([]);
  const [progressRequest, setProgressRequest] = useState<ProgressRequest | null>(null);
  if (previousOwner !== ownerId) {
    setPreviousOwner(ownerId);
    setTracked(previous => previous.filter(run => run.ownerId === ownerId));
    setProgressRequest(null);
  }
  const clearProgressRequest = useCallback((request: ProgressRequest) => {
    setProgressRequest(current => current === request ? null : current);
  }, []);
  const track = useCallback((run: UploadedActivity) => {
    setTracked(previous => {
      const existing = previous.find(item => item.assessmentId === run.assessmentId && item.ownerId === run.ownerId);
      if (!existing) return [run, ...previous];
      const paperTitle = run.paperTitle ?? existing.paperTitle;
      if (!isUploadedTransfer(existing)) return paperTitle === existing.paperTitle ? previous
        : previous.map(item => item === existing ? { ...existing, paperTitle } : item);
      return previous.map(item => item === existing
        ? { ...run, paperTitle, fileName: run.fileName ?? existing.fileName, dismissed: existing.dismissed } : item);
    });
  }, []);
  const setRunProgress = useCallback((assessmentId: string, ownerId: string, progress: UploadedAssessmentRunProgress | null) => {
    setTracked(previous => {
      const run = previous.find(item => item.assessmentId === assessmentId && item.ownerId === ownerId);
      if (!run || isUploadedTransfer(run)) return previous;
      const last = run.progress;
      if (!progress && run.unavailable) return previous;
      if (progress && !run.unavailable && last?.status === progress.status && last.requested_at === progress.requested_at &&
          last.started_at === progress.started_at && last.finished_at === progress.finished_at &&
          last.max_experiment_minutes === progress.max_experiment_minutes &&
          last.experiment_extension_requested_at === progress.experiment_extension_requested_at &&
          last.last_checkpoint_saved_at === progress.last_checkpoint_saved_at &&
          last.checkpoint_status === progress.checkpoint_status &&
          last.needs_inputs === progress.needs_inputs &&
          last.worker_summary_current === progress.worker_summary_current &&
          JSON.stringify(last.worker_summary) === JSON.stringify(progress.worker_summary) &&
          last.worker_heartbeat_at === progress.worker_heartbeat_at &&
          last.latest_activity?.kind === progress.latest_activity?.kind && last.latest_activity?.at === progress.latest_activity?.at &&
          uploadedAssessmentStages.every(stage => last.milestones[stage] === progress.milestones[stage])) return previous;
      return previous.map(item => item === run
        ? { ...run, status: progress?.status ?? run.status, progress: progress ?? last, unavailable: progress === null,
          dismissed: progress?.status === "awaiting_extension" &&
            progress.experiment_extension_requested_at !== last?.experiment_extension_requested_at ? false : run.dismissed } : item);
    });
  }, []);
  const setRunTitle = useCallback((assessmentId: string, ownerId: string, title: string) => {
    setTracked(previous => {
      const run = previous.find(item => item.assessmentId === assessmentId && item.ownerId === ownerId);
      if (!run || run.paperTitle) return previous;
      return previous.map(item => item === run ? { ...item, paperTitle: title } : item);
    });
  }, []);
  const uploaded = useMemo(() => ({ runs: tracked.filter(run => run.ownerId === ownerId), track,
    progressRequest, clearProgressRequest }), [ownerId, track, tracked, progressRequest, clearProgressRequest]);
  const visibleRuns = uploaded.runs.filter(run => !run.dismissed);
  const uploading = uploaded.runs.some(run => run.status === "uploading");
  useEffect(() => {
    if (!uploading) return;
    const leaving = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", leaving);
    return () => window.removeEventListener("beforeunload", leaving);
  }, [uploading]);
  const manager = useMemo(() => new PaperUploadManager(ownerId,
    (path, options) => paperIntakeRequest(path, options, ownerId ?? undefined),
    async (ticket, file) => {
      const { error } = await createClient().storage.from(ticket.bucket).uploadToSignedUrl(ticket.path, ticket.token, file, { contentType: "application/pdf", upsert: false });
      if (error) throw new Error("The PDF upload response could not be confirmed.");
    }), [ownerId]);
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getServerSnapshot);
  const work = useMemo(() => new PaperWorkManager(ownerId, (cursor, signal) => paperWorkStatus(cursor, ownerId!, signal), (cursor, signal) => advancePaperReviews(cursor, ownerId!, signal)), [ownerId]);
  const workState = useSyncExternalStore(work.subscribe, work.getSnapshot, work.getServerSnapshot);
  useEffect(() => {
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* Server records still restore pending papers. */ }
    manager.start(storage);work.start(storage);
    const online = () => { void manager.refresh();void work.refresh(); };
    const visible = () => { if (document.visibilityState === "visible") online(); };
    const saved = (event: StorageEvent) => { if (event.key === manager.storageKey) manager.syncPreferences();if (event.key === work.storageKey) work.syncPreferences(); };
    const leaving = (event: BeforeUnloadEvent) => { if (manager.hasTransfers() || work.hasSubmissions()) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("online", online); window.addEventListener("storage", saved); window.addEventListener("beforeunload", leaving);
    document.addEventListener("visibilitychange", visible);
    return () => {
      manager.stop();work.stop(); window.removeEventListener("online", online); window.removeEventListener("storage", saved); window.removeEventListener("beforeunload", leaving);document.removeEventListener("visibilitychange", visible);
    };
  }, [manager, work]);
  const statusError = state.error && (state.uploads.some(u => u.phase === "preparing") || state.activity.length > 0);
  return <PaperWorkScope manager={work}><Context.Provider value={manager}><UploadedRuns.Provider value={uploaded}>
    {children}
    {uploaded.runs.filter(run => !isUploadedTransfer(run)).map(run =>
      <MonitorUploadedAssessment key={run.assessmentId} assessmentId={run.assessmentId} ownerId={run.ownerId}
        pollProgress={run.status === "queued" || run.status === "running" || run.status === "awaiting_extension" || !run.progress}
        loadTitle={!run.paperTitle}
        onProgress={setRunProgress} onTitle={setRunTitle} />)}
    {visibleRuns.length || state.activity.length || state.notices.length || statusError || workState.activity.length || workState.persistenceError ? <aside aria-label="Paper notifications" className="fixed right-4 bottom-4 left-4 z-40 max-h-[70dvh] space-y-3 overflow-y-auto overscroll-contain sm:left-auto sm:w-96" aria-live="polite" aria-relevant="additions text">
      {visibleRuns.map(run => <UploadedAssessmentNotice key={run.assessmentId} run={run}
        onViewProgress={() => setProgressRequest({ assessmentId: run.assessmentId, ownerId: run.ownerId })} onDismiss={() => {
        setTracked(previous => previous.map(item => item.assessmentId === run.assessmentId && item.ownerId === run.ownerId
          ? { ...item, dismissed: true } : item));
      }} />)}
      <PaperWorkNotices />
      {state.activity.map(activity => <AssessmentNotice key={`${activity.id}:${activity.phase}`} activity={activity} stale={Boolean(state.error || activity.statusError)} onDismiss={() => manager.dismissActivity(activity.id, activity.phase)} />)}
      {state.notices.map(notice => {
        const upload = state.uploads.find(u => u.id === notice.id);
        return <article key={`${notice.id}:${notice.kind}`} data-paper-notice={notice.id} className="content-panel space-y-3 rounded-xl border border-primary/40 bg-card p-4 text-card-foreground shadow-lg">
          <div className="flex items-start justify-between gap-3"><h2 className="text-sm font-semibold">{notice.kind === "ready" ? "Paper ready for review" : "Paper needs attention"}</h2><Button variant="ghost" size="icon-sm" className="shrink-0 text-foreground" aria-label={`Dismiss notification for ${notice.title}`} onClick={() => manager.dismiss(notice.id, notice.kind)}><X aria-hidden="true" /></Button></div>
          <p className="break-words text-sm font-medium">{notice.title}</p>
          {notice.kind !== "ready" ? <p className="text-sm text-muted-foreground">{upload?.message || "An earlier upload or preparation attempt failed. Open the paper details for its current status."}</p> : null}
          {upload?.retryable ? <Button size="sm" variant="outline" onClick={() => manager.retry(upload.id)}>Retry upload</Button> : <Link prefetch={false} href={researchAssessmentPath(notice.id)} onClick={() => { if (notice.kind === "ready") manager.dismiss(notice.id, notice.kind); }} className={buttonVariants({ size: "sm" })}>{notice.kind === "ready" ? "Review paper" : "View paper details"}</Link>}
        </article>;
      })}
      {statusError ? <div role="alert" className="content-panel space-y-2 rounded-xl border bg-card p-4 text-sm text-card-foreground"><p>Paper notifications are temporarily unavailable. Saved preparation work is retained.</p><Button size="sm" variant="outline" onClick={() => void manager.refresh()}>Retry status</Button></div> : null}
      {state.persistenceError ? <p className="content-panel rounded-lg border bg-card p-3 text-sm text-card-foreground">{state.persistenceError}</p> : null}
    </aside> : null}
  </UploadedRuns.Provider></Context.Provider></PaperWorkScope>;
}

export function useUploadedAssessments() {
  const uploaded = useContext(UploadedRuns);
  if (!uploaded) throw new Error("Assessment status requires the app's shared upload provider.");
  return uploaded;
}

export function usePaperUploads() {
  const manager = useContext(Context);
  if (!manager) throw new Error("Paper uploads require the app's shared upload provider.");
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getServerSnapshot);
  return { ...state, enqueue: manager.enqueue, retry: manager.retry, refresh: manager.refresh, trackAssessment: manager.trackAssessment, signedIn: Boolean(manager.ownerId) };
}
