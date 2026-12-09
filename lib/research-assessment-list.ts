import { ASSESSMENTS_PATH, IN_PROGRESS_ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH } from "@/lib/test-modules";
import { requireAccessToken } from "@/lib/browser-auth";
import { readUploadedPaperTitle } from "@/lib/local-assessment-source";
import { loadMyPaperCatalog, loadPaperCatalog, loadPaperMetadata, loadSavedPaperCatalog, validPaperAuthors, type PaperAssessment, type PaperCatalog } from "@/lib/research-paper-catalog";
import { encodeAssessmentCursor, newestAssessmentFirst } from "@/lib/research-assessment-cursor";
import { loadAssessmentWizardProgress } from "@/lib/assessment-wizard-progress";

export type AssessmentView = "card" | "table";
export type AssessmentListOptions = { before?: string; mine?: boolean; inProgress?: boolean; name?: string; view?: AssessmentView };
export type AssessmentSort = { column: "title" | "status" | "reproduced" | "initiator" | "submitted"; direction: "ascending" | "descending" };

export function assessmentListPath({ before, mine = false, inProgress = false, name = "", view = "table" }: AssessmentListOptions = {}) {
  if (inProgress) return IN_PROGRESS_ASSESSMENTS_PATH;
  const path = mine ? MY_ASSESSMENTS_PATH : ASSESSMENTS_PATH;
  const query = new URLSearchParams();
  if (view === "card") query.set("view", "card");
  if (name.trim()) query.set("name", name.trim());
  if (before) query.set("before", before);
  return `${path}${query.size ? `?${query}` : ""}`;
}

export function assessmentListFilters({ before, name, view }: Record<string, string | string[] | undefined>) {
  const cursor = Array.isArray(before) ? "invalid" : before;
  const filter = typeof name === "string" ? name.trim() : "";
  const layout: AssessmentView = view === "card" ? "card" : "table";
  return { before: cursor, name: filter, view: layout };
}

const normalize = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const matches = (paper: PaperAssessment, name: string) => normalize([paper.title, ...(paper.authors ?? []), paper.initiated_by].filter(Boolean).join(" ")).includes(name);

async function visiblePage(userId: string | undefined, mine: boolean, before: string | undefined, signal: AbortSignal | undefined, fetcher: typeof fetch) {
  const [catalog, savedCatalog] = await Promise.all([
    userId && mine ? loadMyPaperCatalog(userId, before, signal, fetcher) : loadPaperCatalog(before, signal, fetcher),
    loadSavedPaperCatalog({ userId, before, scope: userId ? mine ? "mine" : "all" : "public" }, signal, fetcher),
  ]);
  if (!userId && !savedCatalog.papers.length) return catalog;
  // A preview may be shared while the two catalogues are loading. Keep the
  // canonical assessment if both snapshots contain the same identity.
  const merged = new Map([...savedCatalog.papers, ...catalog.papers].map(paper => [paper.id, paper]));
  const papers = Array.from(merged.values()).sort(newestAssessmentFirst).slice(0, 10);
  const more = merged.size > 10 || catalog.next_cursor !== null || savedCatalog.next_cursor !== null;
  return { ...savedCatalog, papers, coverage: { papers: papers.length }, next_cursor: more ? encodeAssessmentCursor(papers[9]) : null };
}

async function parallelMap<T, R>(values: T[], run: (value: T) => Promise<R>, signal: AbortSignal, concurrency: number) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, async () => {
    while (next < values.length) {
      signal.throwIfAborted();
      const index = next++;
      results[index] = await run(values[index]);
    }
  }));
  signal.throwIfAborted();
  return results;
}

function assessmentNameReader(userId: string | undefined, search: string, readTitles: boolean, signal: AbortSignal, fetcher: typeof fetch) {
  let titleToken: Promise<string> | undefined;
  return async (paper: PaperAssessment) => {
    if (!readTitles && matches(paper, search)) return paper;
    if (paper.run_status && userId && !paper.title) {
      const token = await (titleToken ??= requireAccessToken("Sign in to view your assessment titles.", userId));
      return { ...paper, title: await readUploadedPaperTitle(paper.id, token, signal, fetcher) };
    }
    if (!paper.private_preview && (paper.title === null || (search && !validPaperAuthors(paper.authors)))) {
      const metadata = await loadPaperMetadata(paper.id, signal, fetcher).catch(error => {
        if (search && !matches(paper, search)) throw error;
        return null;
      });
      if (metadata) return { ...paper, title: paper.title ?? metadata.title, authors: paper.authors ?? metadata.authors };
    }
    return paper;
  };
}

async function collectCatalogue(read: (before?: string) => Promise<PaperCatalog>, signal: AbortSignal) {
  const papers = new Map<string, PaperAssessment>();
  const cursors = new Set<string>();
  let before: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await read(before);
    for (const paper of page.papers) {
      if (papers.has(paper.id)) throw new Error("The assessment service repeated a page. Try again.");
      papers.set(paper.id, paper);
    }
    const next = page.next_cursor;
    if (!next) return { ...page, papers };
    if (cursors.has(next)) throw new Error("The assessment service repeated a page. Try again.");
    cursors.add(next);
    before = next;
  }
}

async function sortedAssessmentList(userId: string | undefined, mine: boolean, search: string, sort: AssessmentSort, signal: AbortSignal, fetcher: typeof fetch): Promise<PaperCatalog> {
  const scope = userId ? mine ? "mine" : "all" : "public";
  const [catalog, saved] = await Promise.all([
    collectCatalogue(before => userId && mine ? loadMyPaperCatalog(userId, before, signal, fetcher) : loadPaperCatalog(before, signal, fetcher), signal),
    collectCatalogue(before => loadSavedPaperCatalog({ userId, before, scope, sortBatch: true }, signal, fetcher), signal),
  ]);
  const merged = new Map([...saved.papers, ...catalog.papers]);
  let papers = Array.from(merged.values());
  if (search || sort.column === "title") {
    papers = await parallelMap(papers, assessmentNameReader(userId, search, sort.column === "title", signal, fetcher), signal, 6);
    if (search) papers = papers.filter(paper => matches(paper, search));
  }
  const steps = new Map<string, number | null>();
  if (sort.column === "status") {
    const ids = papers.filter(paper => !paper.private_preview && !paper.run_status).map(paper => paper.id);
    const groups = Array.from({ length: Math.ceil(ids.length / 10) }, (_, index) => ids.slice(index * 10, index * 10 + 10));
    const results = await parallelMap(groups, group => loadAssessmentWizardProgress(group, signal, fetcher), signal, 6);
    for (const result of results) for (const step of result.assessments) steps.set(step.id, step.step);
  }
  const value = (paper: PaperAssessment) => {
    switch (sort.column) {
      case "title": return paper.title;
      case "status": return paper.run_status === "queued" ? -1 : paper.run_status === "running" ? 0
        : paper.private_preview ? paper.visibility === "public" ? 7 : 6 : steps.get(paper.id);
      case "reproduced": return paper.claim_counts?.reproduced;
      case "initiator": return paper.initiated_by;
      case "submitted": return paper.created_at;
    }
  };
  const multiplier = sort.direction === "ascending" ? 1 : -1;
  const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  papers.sort((a, b) => {
    if (sort.column === "submitted") return -multiplier * newestAssessmentFirst(a, b);
    const left = value(a), right = value(b);
    if (left == null || right == null) return left != null ? -1 : right != null ? 1 : newestAssessmentFirst(a, b);
    const comparison = typeof left === "number" && typeof right === "number" ? left - right : collator.compare(String(left), String(right));
    return multiplier * comparison || newestAssessmentFirst(a, b);
  });
  return { version: saved.version, access: saved.access, papers, coverage: { papers: papers.length }, next_cursor: null };
}

// Search the same catalogue used for cards. A matching page can
// span several catalogue pages; its cursor belongs to the last displayed match,
// so lookahead never skips matches that share the underlying page.
export async function loadAssessmentList({ before, userId, mine = Boolean(userId), name = "", sort }: {
  before?: string; userId?: string; mine?: boolean; name?: string; sort?: AssessmentSort;
}, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<PaperCatalog> {
  if (name.length > 200) throw new Error("Use at most 200 characters in the name filter.");
  const search = normalize(name);
  const read = (cursor: string | undefined, readSignal = signal) => visiblePage(userId, mine, cursor, readSignal, fetcher);
  if (!search && !sort) return read(before);
  const controller = new AbortController();
  const relay = () => controller.abort(signal?.reason);
  if (signal?.aborted) relay(); else signal?.addEventListener("abort", relay, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(sort ? "Sorting assessments took too long. Try again." : "The name filter took too long to load. Try again.")), sort ? 60000 : 30000);
  const found: PaperAssessment[] = [], seen = new Set<string>(), cursors = new Set<string>();
  let cursor = before;
  try {
    if (sort) return await sortedAssessmentList(userId, mine, search, sort, controller.signal, fetcher);
    const readName = assessmentNameReader(userId, search, false, controller.signal, fetcher);
    for (let scanned = 0; scanned < 100; scanned++) {
      controller.signal.throwIfAborted();
      const page = await read(cursor, controller.signal);
      const papers = await parallelMap(page.papers, readName, controller.signal, 2);
      for (const paper of papers) {
        if (seen.has(paper.id)) throw new Error("The assessment service repeated a page. Try again.");
        seen.add(paper.id);
        if (matches(paper, search)) found.push(paper);
      }
      if (found.length > 10 || page.next_cursor === null) {
        const selected = found.slice(0, 10), last = selected.at(-1);
        const next = found.length > 10 && last ? encodeAssessmentCursor(last) : null;
        return { ...page, papers: selected, coverage: { papers: selected.length }, next_cursor: next };
      }
      if (cursors.has(page.next_cursor)) throw new Error("The assessment service repeated a page. Try again.");
      cursors.add(page.next_cursor); cursor = page.next_cursor;
    }
    throw new Error("The name filter exceeded its lookup limit. No partial list is shown.");
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", relay); controller.abort(); }
}
