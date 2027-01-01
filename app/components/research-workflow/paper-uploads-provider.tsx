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
import { PAPER_ASSESSMENT_STEPS } from "@/lib/paper-assessment-wizard";
import type { AssessmentStep } from "@/lib/assessment-wizard-progress";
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
  silent?: boolean;
  dismissedNotices?: string[];
};
type UploadedRun = UploadedPaper & {
  status: UploadedAssessmentStatus;
  followUp?: boolean;
  unavailable?: boolean;
  progress?: UploadedAssessmentRunProgress;
  step?: 2 | 3 | 4;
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
  advanceStep: (assessmentId: string, ownerId: string, step: 2 | 3) => void;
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

function uploadedWorkStep(progress: UploadedAssessmentRunProgress): 2 | 3 | 4 {
  if (progress.wizard_step) return progress.wizard_step;
  const { worker_summary: summary, milestones, wizard_question_step: questionStep } = progress;
  if (progress.status === "awaiting_extension" || questionStep === 4 || summary?.protocol_frozen_at ||
      milestones.collecting || milestones.validating || milestones.saving) return 4;
  return questionStep === 3 || summary?.claims_identified_at || progress.latest_activity?.kind === "primary_claim_inventory" ? 3 : 2;
}

type UploadedNotice = {
  step: AssessmentStep;
  kind: "progress" | "approval" | "failed" | "extension" | "question" | "missing_inputs" | "results";
  description: string;
  extensionRequest?: string;
};

function uploadedNotice(run: UploadedActivity): UploadedNotice {
  if (isUploadedTransfer(run)) return {
    step: run.source ? 2 : 1,
    kind: run.status === "upload_failed" ? "failed" : "progress",
    description: run.message,
  };
  if (run.status === "completed") return run.progress?.needs_inputs
    ? { step: 4, kind: "missing_inputs", description: "JumpServe saved the work so far and needs help with a missing input." }
    : { step: 5, kind: "results", description: "Your experiment results are ready." };
  if (run.status === "awaiting_extension") return {
    step: 4, kind: "extension", description: "Extend the experiment time or finish with the saved evidence.",
    extensionRequest: run.progress?.experiment_extension_requested_at,
  };
  const step = run.progress?.wizard_step ?? run.step ?? 2;
  if (run.status === "awaiting_continue") return {
    step, kind: "approval", description: step === 2 ? "The paper breakdown is ready to review." : "The experiment plan is ready to review.",
  };
  if (run.status === "failed") return { step, kind: "failed", description: "The assessment stopped. Open this step for details." };
  const questionStep = run.progress?.wizard_question_step;
  if (questionStep === 2 || questionStep === 3 || questionStep === 4) return {
    step: questionStep, kind: "question", description: "JumpServe has a question for you.",
  };
  const description = run.status === "queued" ? "Waiting for a virtual machine worker."
    : step === 2 ? "Reading the paper and identifying its claims."
    : step === 3 ? "Planning experiments to test the paper’s claims."
    : "Running experiments and saving evidence.";
  return { step, kind: "progress", description };
}

const uploadedNoticeActions = {
  progress: "View progress",
  approval: "Review this step",
  failed: "View details",
  extension: "Review time request",
  question: "Reply to JumpServe",
  missing_inputs: "Reply to JumpServe",
  results: "View results",
} as const;

function UploadedAssessmentNotice({ run, notice, onDismiss, onViewProgress }: {
  run: UploadedActivity;
  notice: UploadedNotice;
  onDismiss: () => void;
  onViewProgress: () => void;
}) {
  const { step, kind, description } = notice;
  const { id: destination, title } = PAPER_ASSESSMENT_STEPS[step - 1];
  const paperTitle = run.paperTitle ?? run.fileName;
  const pending = kind === "progress";
  const unavailable = !isUploadedTransfer(run) && run.unavailable;
  const stage = pending && run.status === "running" && run.progress
    ? uploadedAssessmentWorkerSteps(run.progress).at(-1)?.label : undefined;
  const Icon = unavailable ? CircleAlert : pending ? LoaderCircle : kind === "results" ? CheckCircle2 : CircleAlert;
  const href = researchAssessmentStepPath(run.assessmentId, destination) + (kind === "question" ? "#assessment-questions" : "");
  return <article data-uploaded-assessment-notice={run.assessmentId} data-assessment-step={step} aria-atomic="true" className="content-panel space-y-2 rounded-xl border border-primary/40 bg-notification p-4 text-card-foreground shadow-lg">
    <div className="flex items-start justify-between gap-3">
      <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden="true" className={cn("size-4 shrink-0 text-primary", pending && !unavailable && "animate-spin")} />
        {`Step ${step} · ${step === 4 ? "Experiment Activity" : title}`}
      </h2>
      <Button variant="ghost" size="icon-sm" className="-mt-1 shrink-0" aria-label={`Dismiss Step ${step} notification${paperTitle ? ` for ${paperTitle}` : ""}`} onClick={onDismiss}>
        <X aria-hidden="true" />
      </Button>
    </div>
    {paperTitle ? <p className="break-words text-sm font-medium">{paperTitle}</p> : null}
    {"followUp" in run && run.followUp ? <p className="text-sm text-muted-foreground">Follow-up assessment</p> : null}
    <p className="text-sm text-muted-foreground">{description}</p>
    {stage ? <p className="text-sm text-muted-foreground">{stage}</p> : null}
    {unavailable ? <p className="text-sm text-muted-foreground">Status is temporarily unavailable. Retrying…</p> : null}
    <Link prefetch={false} href={href}
      scroll={pending ? false : undefined} onClick={kind === "results" || kind === "missing_inputs" ? onDismiss : pending ? event => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (event.currentTarget.pathname === window.location.pathname) event.preventDefault();
        onViewProgress();
      } : undefined} className={buttonVariants({ size: "sm" })}>
      {uploadedNoticeActions[kind]}
    </Link>
  </article>;
}

function AssessmentNotice({ activity, stale, onDismiss }: { activity: AssessmentActivity; stale: boolean; onDismiss: () => void }) {
  const pending = activity.phase !== "finished" && activity.status !== "unavailable" && !stale;
  const success = activity.phase === "finished" && activity.status === "completed";
  const Icon = pending ? LoaderCircle : success ? CheckCircle2 : CircleAlert;
  return <article data-assessment-notice={activity.id} aria-atomic="true" className="content-panel space-y-3 rounded-xl border border-primary/40 bg-notification p-4 text-card-foreground shadow-lg">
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
        ? { ...run, paperTitle, fileName: run.fileName ?? existing.fileName, dismissedNotices: existing.dismissedNotices } : item);
    });
  }, []);
  const setRunProgress = useCallback((assessmentId: string, ownerId: string, progress: UploadedAssessmentRunProgress | null) => {
    setTracked(previous => {
      const run = previous.find(item => item.assessmentId === assessmentId && item.ownerId === ownerId);
      if (!run || isUploadedTransfer(run)) return previous;
      const last = run.progress;
      if (progress?.wizard_step && last?.wizard_step && progress.wizard_step < last.wizard_step) return previous;
      if (!progress && run.unavailable) return previous;
      if (progress && !run.unavailable && last?.status === progress.status && last.requested_at === progress.requested_at &&
          last.started_at === progress.started_at && last.finished_at === progress.finished_at &&
          last.max_experiment_minutes === progress.max_experiment_minutes &&
          last.experiment_extension_requested_at === progress.experiment_extension_requested_at &&
          last.last_checkpoint_saved_at === progress.last_checkpoint_saved_at &&
          last.checkpoint_status === progress.checkpoint_status &&
          last.needs_inputs === progress.needs_inputs &&
          last.wizard_step === progress.wizard_step &&
          last.wizard_question_step === progress.wizard_question_step &&
          last.worker_summary_current === progress.worker_summary_current &&
          JSON.stringify(last.worker_summary) === JSON.stringify(progress.worker_summary) &&
          last.worker_heartbeat_at === progress.worker_heartbeat_at &&
          last.latest_activity?.kind === progress.latest_activity?.kind && last.latest_activity?.at === progress.latest_activity?.at &&
          uploadedAssessmentStages.every(stage => last.milestones[stage] === progress.milestones[stage])) return previous;
      const reportedStep = progress ? uploadedWorkStep(progress) : 2;
      const step = run.step && run.step > reportedStep ? run.step : reportedStep;
      return previous.map(item => item === run
        ? { ...run, step, status: progress?.status ?? run.status, progress: progress ?? last, unavailable: progress === null } : item);
    });
  }, []);
  const advanceStep = useCallback((assessmentId: string, ownerId: string, step: 2 | 3) => {
    const next = step === 2 ? 3 : 4;
    setTracked(previous => previous.map(run => {
      if (run.assessmentId !== assessmentId || run.ownerId !== ownerId || isUploadedTransfer(run) ||
          run.status !== "awaiting_continue" || run.progress?.wizard_step !== step) return run;
      return { ...run, step: next, status: "queued", unavailable: false,
        progress: { ...run.progress, wizard_step: next, status: "queued", wizard_question_step: undefined, milestones: {},
          worker_summary: undefined, worker_heartbeat_at: null, latest_activity: null } };
    }));
  }, []);
  const setRunTitle = useCallback((assessmentId: string, ownerId: string, title: string) => {
    setTracked(previous => {
      const run = previous.find(item => item.assessmentId === assessmentId && item.ownerId === ownerId);
      if (!run || run.paperTitle) return previous;
      return previous.map(item => item === run ? { ...item, paperTitle: title } : item);
    });
  }, []);
  const uploaded = useMemo(() => ({ runs: tracked.filter(run => run.ownerId === ownerId), track, advanceStep,
    progressRequest, clearProgressRequest }), [ownerId, track, tracked, advanceStep, progressRequest, clearProgressRequest]);
  const visibleNotices = uploaded.runs.flatMap(run => {
    if (run.silent) return [];
    const notice = uploadedNotice(run);
    const key = `${notice.step}:${notice.kind}:${notice.extensionRequest ?? ""}`;
    return run.dismissedNotices?.includes(key) ? [] : [{ run, notice, key }];
  });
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
        pollProgress={run.status !== "completed" && run.status !== "failed" || !run.progress}
        loadTitle={!run.paperTitle}
        onProgress={setRunProgress} onTitle={setRunTitle} />)}
    {visibleNotices.length || state.activity.length || state.notices.length || statusError || workState.activity.length || workState.persistenceError ? <aside aria-label="Paper notifications" className="fixed right-4 bottom-4 left-4 z-40 max-h-[70dvh] space-y-3 overflow-y-auto overscroll-contain [--muted-foreground:var(--notification-muted-foreground)] sm:left-auto sm:w-96" aria-live="polite" aria-relevant="additions text">
      {visibleNotices.map(({ run, notice, key }) => <UploadedAssessmentNotice key={`${run.assessmentId}:${key}`} run={run} notice={notice}
        onViewProgress={() => setProgressRequest({ assessmentId: run.assessmentId, ownerId: run.ownerId })} onDismiss={() => {
        setTracked(previous => previous.map(item => item.assessmentId === run.assessmentId && item.ownerId === run.ownerId
          ? { ...item, dismissedNotices: [...(item.dismissedNotices ?? []), key] } : item));
      }} />)}
      <PaperWorkNotices />
      {state.activity.map(activity => <AssessmentNotice key={`${activity.id}:${activity.phase}`} activity={activity} stale={Boolean(state.error || activity.statusError)} onDismiss={() => manager.dismissActivity(activity.id, activity.phase)} />)}
      {state.notices.map(notice => {
        const upload = state.uploads.find(u => u.id === notice.id);
        return <article key={`${notice.id}:${notice.kind}`} data-paper-notice={notice.id} className="content-panel space-y-3 rounded-xl border border-primary/40 bg-notification p-4 text-card-foreground shadow-lg">
          <div className="flex items-start justify-between gap-3"><h2 className="text-sm font-semibold">{notice.kind === "ready" ? "Paper ready for review" : "Paper needs attention"}</h2><Button variant="ghost" size="icon-sm" className="shrink-0 text-foreground" aria-label={`Dismiss notification for ${notice.title}`} onClick={() => manager.dismiss(notice.id, notice.kind)}><X aria-hidden="true" /></Button></div>
          <p className="break-words text-sm font-medium">{notice.title}</p>
          {notice.kind !== "ready" ? <p className="text-sm text-muted-foreground">{upload?.message || "An earlier upload or preparation attempt failed. Open the paper details for its current status."}</p> : null}
          {upload?.retryable ? <Button size="sm" variant="outline" onClick={() => manager.retry(upload.id)}>Retry upload</Button> : <Link prefetch={false} href={researchAssessmentPath(notice.id)} onClick={() => { if (notice.kind === "ready") manager.dismiss(notice.id, notice.kind); }} className={buttonVariants({ size: "sm" })}>{notice.kind === "ready" ? "Review paper" : "View paper details"}</Link>}
        </article>;
      })}
      {statusError ? <div role="alert" className="content-panel space-y-2 rounded-xl border bg-notification p-4 text-sm text-card-foreground"><p>Paper notifications are temporarily unavailable. Saved preparation work is retained.</p><Button size="sm" variant="outline" onClick={() => void manager.refresh()}>Retry status</Button></div> : null}
      {state.persistenceError ? <p className="content-panel rounded-lg border bg-notification p-3 text-sm text-card-foreground">{state.persistenceError}</p> : null}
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
