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
import { isUploadedAssessmentStatus, LOCAL_ASSESSMENT_SOURCE_API, localAssessmentSourcePage, type AssessmentVisibility, type LocalAssessmentSource, type UploadedAssessmentStatus } from "@/lib/local-assessment-source";

const Context = createContext<PaperUploadManager | null>(null);
type UploadedPaper = {
  assessmentId: string;
  ownerId: string;
  fileName?: string;
  dismissed?: boolean;
};
type UploadedRun = UploadedPaper & {
  status: UploadedAssessmentStatus;
  followUp?: boolean;
  unavailable?: boolean;
};
type UploadedTransfer = UploadedPaper & {
  status: "uploading" | "upload_failed";
  message: string;
  visibility: AssessmentVisibility;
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

function MonitorUploadedAssessment({ assessmentId, ownerId, onStatus }: {
  assessmentId: string;
  ownerId: string;
  onStatus: (assessmentId: string, ownerId: string, status: UploadedAssessmentStatus | null) => void;
}) {
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const token = await requireAccessToken("Sign in to check your assessment.", ownerId);
          signal.throwIfAborted();
          const query = new URLSearchParams({ action: "status", assessment_id: assessmentId });
          const response = await fetch(`${LOCAL_ASSESSMENT_SOURCE_API}?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          });
          const { status } = await response.json();
          if (!response.ok || !isUploadedAssessmentStatus(status)) throw new Error("Assessment status is unavailable.");
          if (signal.aborted) return;
          onStatus(assessmentId, ownerId, status);
          if (status === "completed" || status === "failed") return;
        } catch {
          if (!signal.aborted) onStatus(assessmentId, ownerId, null);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 5000);
    }
    timer = window.setTimeout(refresh, 5000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [assessmentId, ownerId, onStatus]);
  return null;
}

const uploadedStatus = {
  queued: ["queued", "Waiting for a virtual machine worker."],
  running: ["running", "A virtual machine has been started to assess this paper."],
  completed: ["complete", "Your results are saved in JumpServe."],
  failed: ["failed", "Open the assessment details to upload the paper again."],
} as const;

function UploadedAssessmentNotice({ run, onDismiss, onViewProgress }: {
  run: UploadedActivity;
  onDismiss: () => void;
  onViewProgress: () => void;
}) {
  const transfer = isUploadedTransfer(run);
  const [label, description] = transfer
    ? [run.status === "upload_failed" ? "Assessment could not start" : "Starting assessment", run.message]
    : uploadedStatus[run.status];
  const title = transfer ? label : `${run.followUp ? "Follow-up assessment" : "Assessment"} ${label}`;
  const pending = run.status === "uploading" || run.status === "queued" || run.status === "running";
  const completed = run.status === "completed";
  const unavailable = !transfer && run.unavailable;
  const Icon = unavailable ? CircleAlert : pending ? LoaderCircle : completed ? CheckCircle2 : CircleAlert;
  return <article data-uploaded-assessment-notice={run.assessmentId} aria-atomic="true" className="content-panel space-y-2 rounded-xl border border-primary/40 bg-card p-4 text-card-foreground shadow-lg">
    <div className="flex items-start justify-between gap-3">
      <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden="true" className={cn("size-4 shrink-0 text-primary", pending && !unavailable && "animate-spin")} />
        {title}
      </h2>
      <Button variant="ghost" size="icon-sm" className="-mt-1 shrink-0" aria-label={`Dismiss assessment status${run.fileName ? ` for ${run.fileName}` : ""}`} onClick={onDismiss}>
        <X aria-hidden="true" />
      </Button>
    </div>
    {run.fileName ? <p className="break-all text-sm font-medium">{run.fileName}</p> : null}
    <p className="text-sm text-muted-foreground">{unavailable ? "Status is temporarily unavailable. Retrying…" : description}</p>
    <Link prefetch={false} href={completed ? researchAssessmentStepPath(run.assessmentId, "breakdown") : localAssessmentSourcePage(run.assessmentId)}
      scroll={pending ? false : undefined} onClick={completed ? onDismiss : pending ? event => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (event.currentTarget.pathname === window.location.pathname) event.preventDefault();
        onViewProgress();
      } : undefined} className={buttonVariants({ size: "sm" })}>
      {completed ? "View assessment" : pending ? "View progress" : "View details"}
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
    {activity.phase !== "finished" ? <p className="text-xs text-muted-foreground">{activity.phase === "preparing" ? "Preparation continues in the background." : "The assessment continues in the background."}</p> : null}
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
      if (!isUploadedTransfer(existing)) return previous;
      return previous.map(item => item === existing
        ? { ...run, fileName: run.fileName ?? existing.fileName, dismissed: existing.dismissed } : item);
    });
  }, []);
  const setRunStatus = useCallback((assessmentId: string, ownerId: string, status: UploadedAssessmentStatus | null) => {
    setTracked(previous => {
      const run = previous.find(item => item.assessmentId === assessmentId && item.ownerId === ownerId);
      const unavailable = status === null;
      if (!run || isUploadedTransfer(run) || (run.status === (status ?? run.status) && Boolean(run.unavailable) === unavailable)) return previous;
      return previous.map(item => item === run ? { ...run, status: status ?? run.status, unavailable } : item);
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
    {uploaded.runs.filter(run => run.status === "queued" || run.status === "running").map(run =>
      <MonitorUploadedAssessment key={run.assessmentId} assessmentId={run.assessmentId} ownerId={run.ownerId} onStatus={setRunStatus} />)}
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
