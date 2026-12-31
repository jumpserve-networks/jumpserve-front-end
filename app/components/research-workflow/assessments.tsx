"use client";

import Link from "next/link";
import Form from "next/form";
import { ArrowDown, ArrowUp, ArrowUpDown, CheckCircle2, CircleAlert, CircleDashed, Clock3, FlaskConical, Globe, ListOrdered, ListTree, LoaderCircle, LockKeyhole, Terminal, Upload } from "lucide-react";
import { LocalDateTime, useUserPreferences } from "@/app/components/user-preferences";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/app/components/ui/table";
import { NEW_ASSESSMENT_PATH, ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH } from "@/lib/test-modules";
import { researchAssessmentPath } from "@/lib/research-pathways";
import { localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { ASSESSMENT_PAGE_SIZE, CLAIM_OUTCOMES, type AssessmentParent, type ClaimCounts, type PaperAssessment, type PaperCatalog } from "@/lib/research-paper-catalog";
import { assessmentStepLabel, loadAssessmentWizardProgress, type AssessmentStep } from "@/lib/assessment-wizard-progress";
import { assessmentListPath, loadAssessmentList, type AssessmentListCache, type AssessmentListOptions, type AssessmentSort, type AssessmentView } from "@/lib/research-assessment-list";
import { cn } from "@/lib/utils";
import { PaperAuthors, usePaperBibliography } from "./paper-bibliography";
import { ResearchHeader } from "./header";
import { DeleteAssessment } from "./delete-assessment";
import { InProgressAssessments, useInProgressPaperTitles } from "./in-progress-assessments";

export function Assessments({ before, mine = false, inProgress = false, name = "", view = "table" }: AssessmentListOptions) {
  const preferences = useUserPreferences();
  const userId = preferences?.userId;
  const returnPath = assessmentListPath({ mine, inProgress, before, name, view });
  const activeTab = inProgress ? "in-progress" : mine ? "mine" : "all";
  const tabs = [
    { id: "all", label: "All Assessments", href: assessmentListPath({ name, view }) },
    { id: "mine", label: "My Assessments", href: assessmentListPath({ mine: true, name, view }) },
    { id: "in-progress", label: "In Progress Assessments", href: assessmentListPath({ inProgress: true, name, view }) },
  ];
  return <main className="mx-auto max-w-6xl space-y-6 px-4 py-6" data-testid="assessments">
    <ResearchHeader title="Assessments" showModuleLabel={false} />
    <div className="flex flex-wrap items-center justify-between gap-3">
      <nav aria-label="Assessment filter" className="flex w-fit max-w-full flex-wrap bg-muted/40 p-1">
        {tabs.map(tab => <Button key={tab.id} size="sm" variant={activeTab === tab.id ? "secondary" : "ghost"} nativeButton={false}
          render={<Link href={tab.href} aria-current={activeTab === tab.id ? "page" : undefined} />}>{tab.label}</Button>)}
      </nav>
      {!inProgress ? <nav aria-label="Assessment view" className="flex w-fit bg-muted/40 p-1">
        {(["card", "table"] as const).map(option => <Button key={option} size="sm" variant={view === option ? "secondary" : "ghost"} nativeButton={false} render={<Link href={assessmentListPath({ mine, before, name, view: option })} scroll={false} aria-current={view === option ? "page" : undefined} />}>{option === "card" ? "Card" : "Table"}</Button>)}
      </nav> : null}
    </div>
    <div className="flex flex-wrap items-end gap-3">
      {!inProgress ? <Form action={mine ? MY_ASSESSMENTS_PATH : ASSESSMENTS_PATH} className="flex min-w-0 flex-[1_1_18rem] flex-wrap items-end gap-2">
        {view === "card" ? <Input type="hidden" name="view" value="card" readOnly /> : null}
        <label className="min-w-0 flex-1 space-y-1 text-sm sm:max-w-md"><span>Filter by name</span><Input name="name" type="search" defaultValue={name} maxLength={200} placeholder="Assessment, author or initiator" /></label>
        <Button type="submit" variant="outline">Filter</Button>
        {name ? <Button variant="ghost" nativeButton={false} render={<Link href={assessmentListPath({ mine, view })} />}>Clear</Button> : null}
      </Form> : null}
      {mine && !userId ? <div className="mt-3 w-full">
        {preferences?.loading ? <p role="status">Checking sign-in…</p> : preferences?.error ? <div role="alert" className="content-panel space-y-3 rounded-lg border p-4 text-sm"><p>{preferences.error}</p><Button variant="outline" onClick={() => preferences.refresh()}>Retry sign-in check</Button></div> : <p className="content-panel rounded-lg border p-4 text-sm"><Link className="underline" href={`/login?${new URLSearchParams({ next: returnPath })}`}>Sign in</Link> to view your assessments.</p>}
      </div> : inProgress ? <div className="w-full min-w-0">
        <InProgressAssessments key={userId ?? "anonymous"} userId={userId ?? undefined} />
      </div> : <AssessmentList key={`${mine ? "mine" : "all"}:${userId ?? "anonymous"}:${before ?? "newest"}:${name}`} before={before} userId={userId ?? undefined} mine={mine} name={name} view={view} />}
    </div>
  </main>;
}

const assessmentStepIcons = { 1: Upload, 2: ListTree, 3: FlaskConical, 4: Terminal, 5: CheckCircle2 };

function assessmentStatus(paper: PaperAssessment, step: AssessmentStep | null | undefined, unavailable: boolean) {
  if (paper.run_status === "queued") return { label: "Queued", icon: Clock3, color: "text-warning" };
  if (paper.run_status === "awaiting_extension") return { label: "Paused for time extension", icon: Clock3, color: "text-warning" };
  if (paper.run_status === "awaiting_inputs") return { label: "Waiting for your reply", icon: Clock3, color: "text-warning" };
  if (paper.run_status === "awaiting_continue") return { label: "Ready for your review", icon: Clock3, color: "text-warning" };
  if (paper.run_status === "running") return { label: "Running", icon: LoaderCircle, color: "animate-spin text-primary" };
  if (paper.private_preview) return paper.visibility === "public"
    ? { label: "Public", icon: Globe, color: "text-muted-foreground" }
    : { label: "Private", icon: LockKeyhole, color: "text-muted-foreground" };
  if (step) return { label: assessmentStepLabel(step), icon: assessmentStepIcons[step],
    color: step === 5 ? "text-success" : "text-primary" };
  return step === null || unavailable
    ? { label: "Step unavailable", icon: CircleAlert, color: "text-warning" }
    : { label: "Checking step…", icon: CircleDashed, color: "text-muted-foreground" };
}

function AssessmentClaimCounts({ counts, className }: { counts?: ClaimCounts | null; className?: string }) {
  if (!counts) return <span className={cn("text-xs text-muted-foreground", className)}>No claim outcomes recorded</span>;
  return <dl aria-label="Claim outcomes" className={cn("grid w-fit grid-cols-2 gap-x-4 gap-y-1 text-xs", className)}>
    {CLAIM_OUTCOMES.map(outcome => <div key={outcome} className="flex items-baseline gap-1.5">
      <dt className="order-2 capitalize text-muted-foreground">{outcome}</dt>
      <dd className="font-medium tabular-nums">{counts[outcome]}</dd>
    </div>)}
  </dl>;
}

function withoutDeleted(data: PaperCatalog, ids: Set<string>): PaperCatalog {
  const papers = data.papers.filter(paper => !ids.has(paper.id)).map(paper =>
    paper.parent_assessment && ids.has(paper.parent_assessment.id) ? { ...paper, parent_assessment: undefined } : paper);
  return { ...data, papers, coverage: { papers: papers.length } };
}

function groupFollowUps<T extends PaperAssessment>(papers: T[]) {
  type Entry = { paper: T; depth: number };
  const groups: Array<{ id: string; parent?: AssessmentParent; entries: Entry[] }> = [];
  const present = new Set(papers.map(paper => paper.id));
  const children = new Map<string, T[]>();
  for (const paper of papers) {
    const parent = paper.parent_assessment;
    if (!parent) continue;
    const siblings = children.get(parent.id) ?? [];
    siblings.push(paper);
    children.set(parent.id, siblings);
  }

  const rendered = new Set<string>();
  function append(paper: T, depth: number, entries: Entry[]) {
    if (rendered.has(paper.id)) return;
    rendered.add(paper.id);
    entries.push({ paper, depth });
    for (const child of children.get(paper.id) ?? []) append(child, depth + 1, entries);
  }
  for (const paper of papers) {
    if (rendered.has(paper.id)) continue;
    const parent = paper.parent_assessment;
    if (parent && present.has(parent.id)) continue;
    const entries: Entry[] = [];
    if (parent) {
      for (const child of children.get(parent.id) ?? []) append(child, 1, entries);
    } else {
      append(paper, 0, entries);
    }
    groups.push({ id: parent?.id ?? paper.id, parent, entries });
  }
  // Keep records reachable even if historical links form a cycle.
  for (const paper of papers) {
    if (rendered.has(paper.id)) continue;
    const entries: Entry[] = [];
    append(paper, 0, entries);
    groups.push({ id: paper.id, entries });
  }
  return groups;
}

function ParentAssessmentLink({ parent }: { parent: AssessmentParent }) {
  return <div className="space-y-1 whitespace-normal break-words">
    <div className="text-xs text-muted-foreground">Parent assessment</div>
    <Link href={researchAssessmentPath(parent.id)} prefetch={false} className="font-semibold underline">{parent.title}</Link>
  </div>;
}

const followUpIndent = (depth: number) => `${Math.min(depth, 3)}rem`;

type AssessmentCursor = string | undefined;
const newestSort: AssessmentSort = { column: "submitted", direction: "descending" };
const assessmentColumns = [
  { id: "title", label: "Assessment" },
  { id: "reproduced", label: "Claim outcomes", sortLabel: "Sort by reproduced claim count" },
  { id: "initiator", label: "Initiated by" },
  { id: "submitted", label: "Submitted" },
] as const;

function AssessmentList({ before: initialBefore, userId, mine, name, view }: { before?: string; userId?: string; mine: boolean; name: string; view: AssessmentView }) {
  const [cursors, setCursors] = useState<AssessmentCursor[]>(() => initialBefore ? [undefined, initialBefore] : [undefined]);
  const [sort, setSort] = useState<AssessmentSort>();
  const [sortedIndex, setSortedIndex] = useState(0);
  const [page, setPage] = useState<{ cursors: AssessmentCursor[]; sort?: AssessmentSort; data: PaperCatalog } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [deleted, setDeleted] = useState("");
  const [progress, setProgress] = useState<Record<string, AssessmentStep | null>>({});
  const [failedProgressIds, setFailedProgressIds] = useState("");
  const [progressRevision, setProgressRevision] = useState(0);
  const deletedIds = useRef(new Set<string>());
  const listCache = useRef<AssessmentListCache>({});
  const requestedSort = view === "table" ? sort : undefined;
  const loadedSort = page?.sort ?? newestSort;
  const statusSort = loadedSort.column === "status" ? loadedSort.direction : undefined;
  const StatusSortIcon = statusSort === "ascending" ? ArrowUp : statusSort === "descending" ? ArrowDown : ListOrdered;
  const data = page?.data;
  const paging = page !== null && (page.cursors !== cursors || page.sort !== requestedSort) && !error;
  const sorting = paging && view === "table" && page.sort !== requestedSort;
  const visiblePapers = useMemo(() => page?.sort
    ? data?.papers.slice(sortedIndex * ASSESSMENT_PAGE_SIZE, (sortedIndex + 1) * ASSESSMENT_PAGE_SIZE)
    : data?.papers, [data, page?.sort, sortedIndex]);
  const hasPrevious = page?.sort ? sortedIndex > 0 : (page?.cursors.length ?? 0) > 1;
  const hasNext = page?.sort ? (sortedIndex + 1) * ASSESSMENT_PAGE_SIZE < page.data.papers.length : Boolean(data?.next_cursor);
  function removed(id: string) {
    listCache.current.snapshot = undefined;
    deletedIds.current.add(id); setDeleted(id);
    setPage(value => value ? { ...value, data: withoutDeleted(value.data, deletedIds.current) } : value);
    setRevision(value => value + 1);
  }
  function goToPage(next: AssessmentCursor[]) {
    setError("");
    setCursors(next);
  }
  function sortBy(column: AssessmentSort["column"]) {
    const current = sort ?? newestSort;
    const direction = column === current.column
      ? current.direction === "ascending" ? "descending" : "ascending"
      : column === "reproduced" || column === "submitted" ? "descending" : "ascending";
    setSort({ column, direction });
    goToPage([undefined]);
  }
  const cataloguePapers = useMemo(() => visiblePapers?.filter(paper => !paper.private_preview && !paper.run_status), [visiblePapers]);
  const bibliography = usePaperBibliography(cataloguePapers);
  const pendingTitles = useInProgressPaperTitles(visiblePapers?.filter(paper => paper.run_status && !paper.title).map(paper => paper.id).join(",") ?? "", userId);
  const options = { mine, name, view };
  const ownerId = mine ? userId : undefined;
  const nextCursor = data?.next_cursor;
  const papers = visiblePapers?.map(paper => ({
    ...paper,
    href: paper.run_status ? localAssessmentSourcePage(paper.id) : researchAssessmentPath(paper.id),
    displayTitle: paper.title ?? bibliography[paper.id]?.title ?? pendingTitles[paper.id] ??
      (pendingTitles[paper.id] === null ? "Paper title unavailable" : "Reading paper title…"),
    authors: paper.authors ?? bibliography[paper.id]?.authors,
    authorsLoading: !paper.private_preview && !paper.run_status && paper.authors == null && !bibliography[paper.id],
  }));
  const groups = groupFollowUps(papers ?? []);
  const progressIds = cataloguePapers?.map(paper => paper.id).join(",") ?? "";
  const progressError = progressIds !== "" && failedProgressIds === progressIds;
  useEffect(() => {
    if (!progressIds) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await loadAssessmentWizardProgress(progressIds.split(","), controller.signal);
        if (!controller.signal.aborted) { setProgress(Object.fromEntries(result.assessments.map(item => [item.id, item.step]))); setFailedProgressIds(""); }
      } catch {
        if (!controller.signal.aborted) setFailedProgressIds(progressIds);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 10000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [progressIds, progressRevision]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let hasActiveRuns = false;
    async function refresh(polling = false) {
      if (!polling || !document.hidden) {
        try {
          const value = await loadAssessmentList({ userId, mine, before: cursors.at(-1), name,
            ...(requestedSort && { sort: requestedSort }),
            ...((name || requestedSort) && { listCache: listCache.current }) }, signal);
          if (signal.aborted) return;
          const data = withoutDeleted(value, deletedIds.current);
          hasActiveRuns = data.papers.some(paper => !!paper.run_status);
          setSortedIndex(index => polling ? Math.min(index, Math.max(0, Math.ceil(data.papers.length / ASSESSMENT_PAGE_SIZE) - 1)) : 0);
          setPage({ cursors, data, sort: requestedSort });
          setError("");
        } catch (failure) {
          if (!signal.aborted) setError(failure instanceof Error ? failure.message : "The assessment list is unavailable. Counts are unknown.");
        }
      }
      if (hasActiveRuns && !signal.aborted) timer = window.setTimeout(() => void refresh(true), requestedSort ? 30_000 : 10_000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [cursors, requestedSort, userId, mine, name, revision]);
  const loadError = error ? <div role="alert" className="content-panel space-y-3 rounded-lg border p-4 text-sm"><p>{error}</p><Button variant="outline" onClick={() => {
    listCache.current.snapshot = undefined;
    setError("");
    setRevision(value => value + 1);
  }}>Try again</Button></div> : null;
  return <>
    {page && (hasPrevious || hasNext) ? <nav aria-label="Assessment pages" className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
      <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" disabled={paging || !hasPrevious} focusableWhenDisabled onClick={() => {
        if (page.sort) setSortedIndex(index => index - 1);
        else goToPage(page.cursors.slice(0, -1));
      }}>{mine ? "Newer assessments" : "Previous"}</Button>
      <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" disabled={paging || !hasNext} focusableWhenDisabled onClick={() => {
        if (page.sort) setSortedIndex(index => index + 1);
        else if (nextCursor) goToPage([...page.cursors, nextCursor]);
      }}>{mine ? "Older assessments" : "Next"}</Button>
      {mine && page.cursors.length > 2 ? <Button type="button" size="sm" variant="ghost" disabled={paging} onClick={() => goToPage([undefined])}>Newest assessments</Button> : null}
    </nav> : null}
    <div className="mt-3 w-full min-w-0 space-y-6">
      {deleted ? <p role="status" className="text-sm">Assessment deleted.</p> : null}
      {progressError ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm"><p>Assessment steps could not be refreshed. Previously retrieved steps may be stale.</p><Button size="sm" variant="outline" onClick={() => setProgressRevision(value => value + 1)}>Retry steps</Button></div> : null}
      {!page ? loadError ?? <p role="status">{name ? "Filtering assessments…" : "Loading paper assessments…"}</p> : <>
        {loadError}
        <div className={cn("relative isolate", view === "table" && page.data.papers.length > 0 && "content-panel rounded-lg border")}>
        {!page.data.papers.length ? <section aria-busy={paging} className="content-panel space-y-3 rounded-lg border p-5"><h2 className="font-semibold">{name ? "No assessments match this name" : page.cursors.at(-1) ? "No assessments on this page" : mine ? "You have no assessments yet" : "No paper assessments submitted yet"}</h2>{name ? <Link className="text-sm underline" href={assessmentListPath({ ...options, name: "" })}>Clear name filter</Link> : <Link className="text-sm underline" href={NEW_ASSESSMENT_PATH}>Assess a paper</Link>}</section> : view === "table" ? <Table aria-busy={paging} className="min-w-[44rem] text-base">
          <TableCaption className="sr-only">Assessments</TableCaption>
          <TableHeader><TableRow>{assessmentColumns.map(column => {
            const direction = loadedSort.column === column.id ? loadedSort.direction : undefined;
            const Icon = direction === "ascending" ? ArrowUp : direction === "descending" ? ArrowDown : ArrowUpDown;
            const label = "sortLabel" in column ? column.sortLabel : undefined;
            const title = column.id === "title";
            return <TableHead key={column.id} scope="col" aria-label={title ? column.label : undefined}
              className={column.id === "submitted" ? "w-px" : undefined}
              aria-sort={mine ? undefined : title ? statusSort ?? direction : direction}>
              {mine ? column.label : <div className="flex items-center gap-1">
                {title ? <Button type="button" size="icon-sm" variant={statusSort ? "secondary" : "ghost"} className="-ml-1"
                  aria-label="Sort by status" title="Sort by status" onClick={() => sortBy("status")}>
                  <StatusSortIcon aria-hidden="true" />
                </Button> : null}
                <Button type="button" size="sm" variant="ghost" className={cn("text-base", !title && "-ml-2")} title={label} onClick={() => sortBy(column.id)}>
                  {column.label}<Icon aria-hidden="true" />
                </Button>
              </div>}
            </TableHead>;
          })}{ownerId ? <TableHead scope="col">Actions</TableHead> : null}</TableRow></TableHeader>
          <TableBody>{groups.map(({ id, parent, entries }) => <Fragment key={id}>
            {parent ? <TableRow><TableCell colSpan={assessmentColumns.length + (ownerId ? 1 : 0)}><ParentAssessmentLink parent={parent} /></TableCell></TableRow> : null}
            {entries.map(({ paper, depth }) => {
              const { label, icon: StatusIcon, color } = assessmentStatus(paper, progress[paper.id], progressError);
              const statusId = `assessment-status-${paper.id}`;
              return <TableRow key={paper.id} data-paper-id={paper.id} className="relative focus-within:bg-muted/50">
                <TableCell className="min-w-64 max-w-lg whitespace-normal align-top"><div className="space-y-1" style={depth ? { marginInlineStart: followUpIndent(depth) } : undefined}>
                  <Link className="flex items-start gap-2 text-lg leading-snug font-semibold after:absolute after:inset-0" href={paper.href}
                    prefetch={paper.private_preview || paper.run_status ? false : undefined} title={label} aria-describedby={statusId}>
                    <StatusIcon aria-hidden="true" className={cn("mt-0.5 size-5 shrink-0", color)} />
                    <span className="min-w-0 break-words underline">{depth ? <span className="sr-only">Follow-up for </span> : null}{paper.displayTitle}</span>
                  </Link>
                  <span id={statusId} className="sr-only">{label}</span>
                  <div className="pl-7"><PaperAuthors authors={paper.authors} loading={paper.authorsLoading} /></div>
                </div></TableCell>
                <TableCell className="whitespace-normal align-top"><AssessmentClaimCounts counts={paper.claim_counts} className="text-sm" /></TableCell>
                <TableCell className="max-w-48 whitespace-normal break-words align-top">{paper.initiated_by ?? "Name unavailable"}</TableCell>
                <TableCell className="align-top"><LocalDateTime value={paper.created_at} stacked /></TableCell>
                {ownerId ? <TableCell className="align-top">{paper.private_preview || paper.run_status ? null : <DeleteAssessment id={paper.id} title={paper.displayTitle} userId={ownerId} onDeleted={() => removed(paper.id)} />}</TableCell> : null}
              </TableRow>;
            })}
          </Fragment>)}</TableBody>
        </Table> : <div aria-busy={paging} className="grid items-start gap-4 md:grid-cols-2">{groups.map(({ id, parent, entries }) =>
          <div key={id} className="grid min-w-0 gap-4">
            {parent ? <ParentAssessmentLink parent={parent} /> : null}
            {entries.map(({ paper, depth }) => <article key={paper.id} data-paper-id={paper.id} className="content-panel relative space-y-3 rounded-lg border p-5 focus-within:ring-2 focus-within:ring-ring"
              style={depth ? { marginInlineStart: followUpIndent(depth) } : undefined}>
              <h2 className="break-words font-semibold"><Link className="underline after:absolute after:inset-0 after:rounded-lg" href={paper.href} prefetch={paper.private_preview || paper.run_status ? false : undefined}>
                {depth ? <span className="sr-only">Follow-up for </span> : null}{paper.displayTitle}
              </Link></h2>
              <PaperAuthors authors={paper.authors} loading={paper.authorsLoading} />
              <Badge variant="secondary">{assessmentStatus(paper, progress[paper.id], progressError).label}</Badge>
              <AssessmentClaimCounts counts={paper.claim_counts} />
              <p className="break-words text-xs text-muted-foreground">Initiated by: {paper.initiated_by ?? "Name unavailable"}</p>
              <p className="text-xs text-muted-foreground">Submitted <LocalDateTime value={paper.created_at} /></p>
              {ownerId && !paper.private_preview && !paper.run_status ? <DeleteAssessment id={paper.id} title={paper.displayTitle} userId={ownerId} onDeleted={() => removed(paper.id)} /> : null}
            </article>)}
          </div>)}
        </div>}
          {paging ? <div role="status" className="pointer-events-none absolute inset-0 z-10 flex items-start justify-center rounded-lg bg-background/65 px-4 pt-12 text-sm font-medium text-foreground backdrop-blur-xs">
            {sorting ? "Sorting assessments…" : "Loading assessments…"}
          </div> : null}
        </div>
      </>}
    </div>
  </>;
}
