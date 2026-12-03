import { ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH } from "@/lib/test-modules";
import { requireAccessToken } from "@/lib/browser-auth";
import { readUploadedPaperTitle } from "@/lib/local-assessment-source";
import { loadMyPaperCatalog, loadPaperCatalog, loadPaperMetadata, loadSavedPaperCatalog, validPaperAuthors, type PaperAssessment, type PaperCatalog } from "@/lib/research-paper-catalog";
import { encodeAssessmentCursor, newestAssessmentFirst } from "@/lib/research-assessment-cursor";

export type AssessmentView = "card" | "table";
export type AssessmentListOptions = { before?: string; mine?: boolean; inProgress?: boolean; name?: string; view?: AssessmentView };

export function assessmentListPath({ before, mine = false, inProgress = false, name = "", view = "table" }: AssessmentListOptions = {}) {
  const path = mine && !inProgress ? MY_ASSESSMENTS_PATH : ASSESSMENTS_PATH;
  const query = new URLSearchParams();
  if (inProgress) query.set("status", "in-progress");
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

// Search the same catalogue used for cards. A matching page can
// span several catalogue pages; its cursor belongs to the last displayed match,
// so lookahead never skips matches that share the underlying page.
export async function loadAssessmentList({ before, userId, mine = Boolean(userId), name = "" }: {
  before?: string; userId?: string; mine?: boolean; name?: string;
}, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<PaperCatalog> {
  if (name.length > 200) throw new Error("Use at most 200 characters in the name filter.");
  const search = normalize(name);
  const read = (cursor: string | undefined, readSignal = signal) => visiblePage(userId, mine, cursor, readSignal, fetcher);
  if (!search) return read(before);
  const controller = new AbortController();
  const relay = () => controller.abort(signal?.reason);
  if (signal?.aborted) relay(); else signal?.addEventListener("abort", relay, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("The name filter took too long to load. Try again.")), 30000);
  const found: PaperAssessment[] = [], seen = new Set<string>(), cursors = new Set<string>();
  let cursor = before;
  let titleToken: Promise<string> | undefined;
  try {
    for (let scanned = 0; scanned < 100; scanned++) {
      controller.signal.throwIfAborted();
      const page = await read(cursor, controller.signal);
      const papers = [...page.papers];
      let index = 0;
      async function bibliography() {
        while (!controller.signal.aborted && index < papers.length) {
          const i = index++, paper = papers[i];
          if (matches(paper, search)) continue;
          if (paper.run_status && userId && !paper.title) {
            const token = await (titleToken ??= requireAccessToken("Sign in to view your assessment titles.", userId));
            const title = await readUploadedPaperTitle(paper.id, token, controller.signal, fetcher);
            papers[i] = { ...paper, title };
          } else if (!paper.private_preview && (paper.title === null || !validPaperAuthors(paper.authors))) {
            const metadata = await loadPaperMetadata(paper.id, controller.signal, fetcher);
            papers[i] = { ...paper, title: paper.title ?? metadata.title, authors: paper.authors ?? metadata.authors };
          }
        }
      }
      await Promise.all([bibliography(), bibliography()]);
      controller.signal.throwIfAborted();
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
