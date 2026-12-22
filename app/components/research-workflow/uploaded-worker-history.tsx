"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/app/components/ui/button";
import { requireAccessToken } from "@/lib/browser-auth";
import { fetchUploadedWorkerHistory, workerHistoryLabel, type WorkerHistoryEntry } from "@/lib/uploaded-worker-history";

const historyUnavailable = "Worker activity history is temporarily unavailable.";
const entriesPerPage = 5;

export function UploadedWorkerHistory({ assessmentId, ownerId, active }: {
  assessmentId: string;
  ownerId: string;
  active: boolean;
}) {
  const [entries, setEntries] = useState<WorkerHistoryEntry[]>([]);
  const [browse, setBrowse] = useState<{ page: number; throughId: number } | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [retry, setRetry] = useState(0);
  const latest = useRef<number | undefined>(undefined);
  const oldest = useRef<number | undefined>(undefined);
  const olderRequest = useRef<AbortController | null>(null);

  useEffect(() => () => olderRequest.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      try {
        if (!document.hidden || latest.current === undefined || !active) {
          const token = await requireAccessToken("Sign in to view worker activity history.", ownerId);
          signal.throwIfAborted();
          if (latest.current === undefined) {
            const first = await fetchUploadedWorkerHistory(assessmentId, token, signal);
            signal.throwIfAborted();
            latest.current = first.entries[0]?.id;
            oldest.current = first.entries.at(-1)?.id;
            setEntries(first.entries);
            setHasOlder(first.hasMore);
          } else {
            let hasMore;
            do {
              const next = await fetchUploadedWorkerHistory(assessmentId, token, signal, { after: latest.current });
              signal.throwIfAborted();
              const last = next.entries.at(-1);
              if (!last) break;
              latest.current = last.id;
              setEntries(previous => [...previous, ...next.entries]);
              hasMore = next.hasMore;
            } while (hasMore);
          }
          setError(false);
          setLoading(false);
        }
      } catch {
        if (!signal.aborted) {
          setError(true);
          setLoading(false);
        }
      }
      if (active && !signal.aborted) timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, assessmentId, ownerId, retry]);

  const page = browse?.page ?? 0;
  const ordered = entries.filter(entry => !browse || entry.id <= browse.throughId)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id);
  const nextStart = (page + 1) * entriesPerPage;
  const visible = ordered.slice(page * entriesPerPage, nextStart);
  const canGoNext = nextStart < ordered.length || hasOlder;

  async function nextPage() {
    const throughId = browse?.throughId ?? latest.current;
    if (olderRequest.current || throughId === undefined || !canGoNext) return;
    setOlderError(false);
    if (ordered.length >= nextStart + entriesPerPage || !hasOlder) {
      setBrowse({ page: page + 1, throughId });
      return;
    }

    const before = oldest.current;
    if (before === undefined) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    const { signal } = controller;
    setLoadingOlder(true);
    try {
      const token = await requireAccessToken("Sign in to view worker activity history.", ownerId);
      signal.throwIfAborted();
      const older = await fetchUploadedWorkerHistory(assessmentId, token, signal, { before });
      signal.throwIfAborted();
      oldest.current = older.entries.at(-1)?.id ?? before;
      setEntries(previous => [...previous, ...older.entries]);
      setHasOlder(older.hasMore);
      if (ordered.length + older.entries.length > nextStart) setBrowse({ page: page + 1, throughId });
    } catch {
      if (!signal.aborted) setOlderError(true);
    } finally {
      olderRequest.current = null;
      if (!signal.aborted) setLoadingOlder(false);
    }
  }

  function previousPage() {
    setOlderError(false);
    setBrowse(current => current && current.page > 1 ? { ...current, page: current.page - 1 } : null);
  }

  const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
  return <section aria-label="Worker activity history" className="space-y-3 border-t pt-4">
    <h3 className="font-semibold">Worker activity history</h3>
    {ordered.length ? <ol className="divide-y border-l pl-4">
      {visible.map(entry => <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm">
        <span>{workerHistoryLabel(entry)}</span>
        <time className="shrink-0 tabular-nums text-muted-foreground" dateTime={entry.at} title={entry.at}>{time.format(new Date(entry.at))}</time>
      </li>)}
    </ol> : !error ? <p role="status" className="text-sm text-muted-foreground">
      {loading ? "Loading worker activity…" : active ? "Waiting for recorded worker activity." : "No worker activity history was recorded."}
    </p> : null}
    {error ? <p role="status" className="text-sm text-muted-foreground">{historyUnavailable}</p> : null}
    {error && !active ? <Button type="button" variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>Retry history</Button> : null}
    {olderError ? <p role="status" className="text-sm text-muted-foreground">Could not load older activity.</p> : null}
    {ordered.length > 0 ? <nav aria-label="Worker activity pages" aria-busy={loadingOlder} className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={page === 0 || loadingOlder} onClick={previousPage}>Previous</Button>
      <span aria-live="polite" className="text-sm tabular-nums text-muted-foreground">Page {page + 1}</span>
      <Button type="button" variant="outline" size="sm" disabled={!canGoNext || loadingOlder} onClick={nextPage}>Next</Button>
    </nav> : null}
  </section>;
}
