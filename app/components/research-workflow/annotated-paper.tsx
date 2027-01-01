"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { skillClaimOutcomeLabel, type AssessmentClaimOutcome } from "@/lib/assessment-claim-outcomes";
import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { cn } from "@/lib/utils";
import { ClaimChatTrigger } from "./assessment-chat-drawer";
import { usePaperPageCanvas, usePaperPdf } from "./paper-pdf-source";
import { ResearchSelect } from "./select";

type ClaimAnnotation = AssessmentBundle["claims"][number] & { runIds: string[] };

const outcomeStyle = {
  reproduced: "border-success/40 text-success",
  discrepant: "border-destructive/40 text-destructive",
  inconclusive: "border-warning/40 text-warning",
  untested: "text-muted-foreground",
} satisfies Record<AssessmentClaimOutcome, string>;

function OutcomeBadge({ outcome }: { outcome: AssessmentClaimOutcome }) {
  return <Badge variant="outline" className={outcomeStyle[outcome]}>{skillClaimOutcomeLabel[outcome]}</Badge>;
}

export function AnnotatedPaper({ annotations, pdfHref, mode = "results" }: {
  annotations: ClaimAnnotation[];
  pdfHref: string;
  mode?: "claims" | "results";
}) {
  const id = useId();
  const pdf = usePaperPdf();

  return <section aria-labelledby={`${id}-title`} className="min-w-0 space-y-4">
    <h3 id={`${id}-title`} className="font-semibold">Annotated paper</h3>
    {pdf === null ? <p role="status" className="text-sm text-muted-foreground">The source PDF could not be displayed. <a
      className="text-primary underline underline-offset-4" href={pdfHref}>Download source PDF</a></p>
      : pdf ? <PaperPages annotations={annotations} pageCount={pdf.numPages} showOutcomes={mode === "results"} />
        : <p role="status" className="text-sm text-muted-foreground">Loading source PDF…</p>}
  </section>;
}

function PaperPages({ annotations, pageCount, showOutcomes }: { annotations: ClaimAnnotation[]; pageCount: number; showOutcomes: boolean }) {
  const id = useId();
  const note = useRef<HTMLDivElement>(null);
  const handledLink = useRef("");
  const ordered = [...annotations].sort((left, right) => left.page - right.page);
  const initialPage = ordered.find(annotation => annotation.page >= 1 && annotation.page <= pageCount)?.page ?? 1;
  const [page, setPage] = useState(initialPage);
  const [pageInput, setPageInput] = useState(String(initialPage));
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState<string>();
  const [zoomed, setZoomed] = useState(false);
  const { canvas, ready } = usePaperPageCanvas(page);

  const visible = ordered.filter(annotation => !filter || annotation.outcome === filter);
  const pageNotes = visible.filter(annotation => annotation.page === page);
  const active = visible.find(annotation => annotation.id === selection) ?? pageNotes[0];

  useEffect(() => {
    if (showOutcomes) return;
    function openLinkedClaim() {
      const hash = window.location.hash;
      if (hash === handledLink.current) return;
      const claimId = /^#(?:pdf-)?claim-(.+)$/.exec(hash)?.[1];
      if (!claimId) {
        handledLink.current = "";
        return;
      }
      const claim = annotations.find(annotation => annotation.id === claimId);
      if (!claim || claim.page < 1 || claim.page > pageCount) return;
      handledLink.current = hash;
      setPage(claim.page);
      setPageInput(String(claim.page));
      setSelection(claim.id);
      note.current?.focus();
    }
    const scheduled = window.requestAnimationFrame(openLinkedClaim);
    window.addEventListener("hashchange", openLinkedClaim);
    return () => {
      window.cancelAnimationFrame(scheduled);
      window.removeEventListener("hashchange", openLinkedClaim);
    };
  }, [annotations, pageCount, showOutcomes]);

  function openPage(next: number) {
    if (!Number.isInteger(next) || next < 1 || next > pageCount) return;
    setPage(next);
    setPageInput(String(next));
    setSelection(undefined);
  }

  function selectAnnotation(annotation: ClaimAnnotation) {
    openPage(annotation.page);
    setSelection(annotation.id);
  }

  return <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(15rem,18rem)]">
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <nav aria-label="Paper pages" className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => openPage(page - 1)}>Previous page</Button>
          <Button type="button" size="sm" variant="outline" disabled={page >= pageCount} onClick={() => openPage(page + 1)}>Next page</Button>
        </nav>
        <form className="flex items-center gap-1.5" onSubmit={event => { event.preventDefault(); openPage(Number(pageInput)); }}>
          <Input type="number" aria-label="Go to PDF page" min={1} max={pageCount} step={1} required value={pageInput}
            onChange={event => setPageInput(event.target.value)} className="h-8 w-18 tabular-nums" />
          <Button type="submit" size="sm" variant="outline">Go</Button>
        </form>
        <Button type="button" size="sm" variant="outline" aria-pressed={zoomed} disabled={!ready}
          onClick={() => setZoomed(!zoomed)}>{zoomed ? "Fit width" : "Zoom in"}</Button>
      </div>
      <p aria-live="polite" className="text-xs text-muted-foreground">PDF page {page} of {pageCount}</p>
      <div className="overflow-hidden rounded-md border">
        <section aria-label={`Annotations on PDF page ${page}`} className="border-b bg-muted/50 px-3 py-2">
          {pageNotes.length ? <ul className="flex flex-wrap gap-1.5">
            {pageNotes.map(annotation => <li key={annotation.id}>
              <Button type="button" variant={active?.id === annotation.id ? "secondary" : "outline"} size="sm"
                className={showOutcomes ? outcomeStyle[annotation.outcome] : undefined} aria-pressed={active?.id === annotation.id} aria-controls={`${id}-annotation`}
                onClick={() => { selectAnnotation(annotation); note.current?.focus(); }}>
                {showOutcomes ? `${annotation.id} · ${skillClaimOutcomeLabel[annotation.outcome]}` : `Claim ${annotation.id}`}
              </Button>
            </li>)}
          </ul> : <p className="text-xs text-muted-foreground">{filter ? "No matching annotations on this page." : "No claim annotations on this page."}</p>}
        </section>
        <div className="max-h-[75vh] overflow-auto bg-muted" tabIndex={0} role="region" aria-label="Paper page">
          <canvas ref={canvas} role="img" aria-label={`Source paper, PDF page ${page}`} hidden={!ready}
            className={cn("h-auto bg-white", zoomed ? "w-[150%] max-w-none" : "w-full")} />
          {!ready ? <p role="status" className="p-4 text-sm text-muted-foreground">{ready === false ? "This page could not be displayed." : "Rendering page…"}</p> : null}
        </div>
      </div>
    </div>
    <aside aria-label="Claim annotations" className="min-w-0 space-y-3">
      <div ref={note} id={`${id}-annotation`} tabIndex={-1} aria-live="polite" className="scroll-mt-24 space-y-2 rounded-sm">
        {active ? <>
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold">Claim {active.id} · PDF page {active.page}</h4>
            {showOutcomes ? <OutcomeBadge outcome={active.outcome} /> : null}
          </div>
          <p className="whitespace-pre-wrap text-sm font-medium">{active.claim}</p>
          {active.finding ? <p className="whitespace-pre-wrap text-sm text-muted-foreground">{active.finding}</p> : null}
          {active.page < 1 || active.page > pageCount ? <p className="text-xs text-muted-foreground">The recorded page is outside this PDF.</p> : null}
          {active.criterion ? <details className="text-xs">
            <summary className="cursor-pointer font-medium">Decision rule</summary>
            <p className="whitespace-pre-wrap pt-1 text-muted-foreground">{active.criterion}</p>
          </details> : null}
          {active.runIds.length ? <ul aria-label="Run evidence" className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {active.runIds.map(runId => <li key={runId}>Run {runId}</li>)}
          </ul> : null}
        </> : null}
      </div>
      {ordered.length ? <div className="space-y-2">
        <p className="text-sm font-medium">{showOutcomes ? "Claim outcomes" : "Claims in the paper"}</p>
        {showOutcomes ? <ResearchSelect label="Filter claims by outcome" value={filter} onChange={value => { setFilter(value); setSelection(undefined); }}
          options={[{ value: "", label: "All outcomes" }, ...Object.entries(skillClaimOutcomeLabel).map(([value, label]) => ({ value, label }))]} /> : null}
        {visible.length ? <ul className="max-h-64 divide-y overflow-auto rounded-md border">
          {visible.map(annotation => <li key={annotation.id} className={cn(!showOutcomes && "flex items-center gap-1 pr-1.5",
            !showOutcomes && active?.id === annotation.id && "bg-accent")}>
            <Button type="button" variant="ghost" aria-pressed={active?.id === annotation.id} aria-controls={`${id}-annotation`}
              onClick={() => selectAnnotation(annotation)} className={cn("h-auto w-full justify-start rounded-none p-2.5 text-left whitespace-normal",
                showOutcomes ? active?.id === annotation.id && "bg-accent" : "min-w-0 flex-1")}>
              <span className="min-w-0 flex-1">
                <span className="block text-xs text-muted-foreground">{annotation.id} · PDF page {annotation.page}</span>
                <span className="line-clamp-2">{annotation.claim}</span>
              </span>
              {showOutcomes ? <OutcomeBadge outcome={annotation.outcome} /> : null}
            </Button>
            {!showOutcomes ? <ClaimChatTrigger claim={annotation} /> : null}
          </li>)}
        </ul> : <p role="status" className="text-xs text-muted-foreground">No claims have this outcome.</p>}
      </div> : <p className="text-sm text-muted-foreground">{showOutcomes ? "No claim outcomes were recorded." : "Claim annotations appear as JumpServe reads the paper."}</p>}
    </aside>
  </div>;
}
