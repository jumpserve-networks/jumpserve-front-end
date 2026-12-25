"use client";

import { useEffect, useState } from "react";
import { Button } from "@/app/components/ui/button";
import { requireAccessToken } from "@/lib/browser-auth";
import { fetchUploadedWorkerHistory, workerHistoryLabel, type WorkerHistoryPage } from "@/lib/uploaded-worker-history";

const historyUnavailable = "Worker activity history is temporarily unavailable.";

export function UploadedWorkerHistory({ assessmentId, ownerId, active }: {
  assessmentId: string;
  ownerId: string;
  active: boolean;
}) {
  const [requestedPage, setRequestedPage] = useState<WorkerHistoryPage>("last");
  const [loaded, setLoaded] = useState<(Awaited<ReturnType<typeof fetchUploadedWorkerHistory>> & { requestedPage: WorkerHistoryPage }) | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let fetched = false;
    let timer: number;
    async function refresh() {
      try {
        if (!document.hidden || !fetched || !active) {
          const token = await requireAccessToken("Sign in to view worker activity history.", ownerId);
          signal.throwIfAborted();
          const result = await fetchUploadedWorkerHistory(assessmentId, token, signal, requestedPage);
          signal.throwIfAborted();
          fetched = true;
          setLoaded({ requestedPage, ...result });
          setError(false);
        }
      } catch {
        if (!signal.aborted) setError(true);
      }
      if (active && !signal.aborted) timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, assessmentId, ownerId, requestedPage, retry]);

  const current = loaded?.requestedPage === requestedPage ? loaded : null;
  const page = current?.page ?? (requestedPage === "last" ? 0 : requestedPage);
  const loading = !current && !error;
  function goToPage(next: number) {
    setError(false);
    setRequestedPage(next);
  }

  const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
  return <section aria-label="Worker activity history" className="space-y-3 border-t pt-4">
    <h3 className="font-semibold">Worker activity history</h3>
    {current?.entries.length ? <ol className="divide-y border-l pl-4">
      {current.entries.map(entry => <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm">
        <span>{workerHistoryLabel(entry)}</span>
        <time className="shrink-0 tabular-nums text-muted-foreground" dateTime={entry.at} title={entry.at}>{time.format(new Date(entry.at))}</time>
      </li>)}
    </ol> : !error ? <p role="status" className="text-sm text-muted-foreground">
      {loading ? "Loading worker activity…" : active ? "Waiting for recorded worker activity." : "No worker activity history was recorded."}
    </p> : null}
    {error ? <p role="status" className="text-sm text-muted-foreground">{historyUnavailable}</p> : null}
    {error && !active ? <Button type="button" variant="outline" size="sm" onClick={() => {
      setError(false);
      setRetry(value => value + 1);
    }}>Retry history</Button> : null}
    {page > 0 || loaded?.entries.length ? <nav aria-label="Worker activity pages" aria-busy={loading} className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={page === 0 || loading} onClick={() => goToPage(page - 1)}>Previous</Button>
      <span aria-live="polite" className="text-sm text-muted-foreground">Page {page + 1}</span>
      <Button type="button" variant="outline" size="sm" disabled={!current?.hasMore} onClick={() => goToPage(page + 1)}>Next</Button>
    </nav> : null}
  </section>;
}
