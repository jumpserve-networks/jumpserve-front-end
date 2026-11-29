"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/app/components/ui/table";
import { LocalDateTime } from "@/app/components/user-preferences";
import { TRAINING_BATCH_STATUS_API_PATH, TRAINING_BATCHES_PATH } from "@/lib/test-modules";
import { trainingBatchStatusLabels, trainingSetLabels, type TrainingBatchHistoryPage } from "@/lib/training-batch";
import { TrainingBatchHistoryRow } from "./training-batch-history-row";
import { TrainingBatchOutcomeLegend, TrainingBatchOutcomeSquares } from "./training-batch-outcomes";

type PageRequest = { status: "loading" | "failed"; page: number } | { status: "sign-in" };

export function TrainingBatchHistory({ initialPage, initialHistory, archived }: {
  initialPage: number;
  initialHistory: TrainingBatchHistoryPage | null;
  archived: boolean;
}) {
  const [current, setCurrent] = useState({ page: initialPage, history: initialHistory });
  const [request, setRequest] = useState<PageRequest | null>(initialHistory ? null : { status: "failed", page: initialPage });
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);

  async function loadPage(page: number) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setRequest({ status: "loading", page });
    try {
      const response = await fetch(`${TRAINING_BATCH_STATUS_API_PATH}?page=${page}`, {
        cache: "no-store", signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        setCurrent({ page, history: null });
        setRequest({ status: "sign-in" });
        return;
      }
      if (!response.ok) throw new Error("Training batch history is unavailable.");
      const history: TrainingBatchHistoryPage = await response.json();
      if (controller.signal.aborted) return;
      setCurrent({ page, history });
      setRequest(null);
    } catch {
      if (!controller.signal.aborted) setRequest({ status: "failed", page });
    } finally {
      inFlight.current = null;
    }
  }

  const { page, history } = current;
  const loading = request?.status === "loading";
  const loadingLabel = loading ? `Loading page ${request.page}…` : null;
  const showPagination = page > 1 || history?.hasMore;
  return <>
    {history && (archived || showPagination) ? <div className="flex flex-wrap items-center gap-3">
      {archived ? <p className="text-sm text-muted-foreground">Showing archived local batches.</p> : null}
      {showPagination ? <nav aria-label="Training batch pages" className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        <Button type="button" size="sm" variant="outline" focusableWhenDisabled className="aria-disabled:opacity-50"
          disabled={loading || page === 1} onClick={() => void loadPage(page - 1)}>Previous page</Button>
        <span role="status" className="text-sm text-muted-foreground">{loadingLabel ?? `Page ${page}`}</span>
        <Button type="button" size="sm" variant="outline" focusableWhenDisabled className="aria-disabled:opacity-50"
          disabled={loading || !history.hasMore} onClick={() => void loadPage(page + 1)}>Next page</Button>
      </nav> : null}
    </div> : null}
    {request?.status === "failed" ? <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm">Training batch history could not be loaded.</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void loadPage(request.page)}>Try again</Button>
    </div> : null}
    {history ? <>
      {history.batches.length ? <div className="content-panel rounded-lg border" aria-busy={loading}>
        <TrainingBatchOutcomeLegend />
        <Table className="min-w-[38rem]">
          <TableCaption className="sr-only">Training batch history</TableCaption>
          <TableHeader><TableRow>
            <TableHead scope="col">Batch</TableHead>
            <TableHead scope="col">Training set</TableHead>
            <TableHead scope="col">Date</TableHead>
            <TableHead scope="col">Status</TableHead>
            <TableHead scope="col">Paper outcomes</TableHead>
          </TableRow></TableHeader>
          <TableBody>{history.batches.map(batch => <TrainingBatchHistoryRow key={batch.id} batchId={batch.id}>
            <TableCell>{trainingSetLabels[batch.trainingSet]}</TableCell>
            <TableCell><LocalDateTime value={batch.recordedAt} /></TableCell>
            <TableCell><Badge variant={batch.status === "failed" || batch.status === "stopped" ? "destructive" : "secondary"}>{trainingBatchStatusLabels[batch.status]}</Badge></TableCell>
            <TableCell>{batch.total ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <TrainingBatchOutcomeSquares batchId={batch.id} papers={batch.papers} />
              <span className="text-xs text-muted-foreground tabular-nums">{batch.passed} of {batch.total} passed</span>
            </div> : "—"}</TableCell>
          </TrainingBatchHistoryRow>)}</TableBody>
        </Table>
      </div> : <p className="text-sm">{page === 1 ? "No training batches have been recorded." : "No training batches on this page."}</p>}
    </> : loading ? <p role="status" className="text-sm">{loadingLabel}</p> : null}
    {request?.status === "sign-in" ? <p role="alert" className="text-sm">
      <Link className="underline" href={`/login?${new URLSearchParams({ next: TRAINING_BATCHES_PATH })}`}>Sign in with Google</Link> to view training batch history.
    </p> : null}
  </>;
}
