import { extractText, getDocumentProxy } from "unpdf";
import { PAPER_INTAKE_MAX_PAGES, paperModelRequest, sha256, type PaperText } from "./paper-intake-model";

function openPaperPDF(bytes: Uint8Array) {
  return getDocumentProxy(new Uint8Array(bytes), { enableXfa: false, disableFontFace: true, stopAtErrors: true, maxImageSize: 1_000_000 });
}

export async function extractPaperPDF(bytes: Uint8Array, identity?: { sha256: string; byte_count: number }): Promise<PaperText> {
  if (!bytes.length || bytes.length > 10_000_000 || identity && (bytes.length !== identity.byte_count || sha256(bytes) !== identity.sha256) || !new TextDecoder().decode(bytes.slice(0, 1024)).trimStart().startsWith("%PDF-")) throw new Error("The stored PDF does not match the original upload identity.");
  const pdf = await openPaperPDF(bytes);
  let paper: PaperText;
  try {
    if (pdf.numPages > PAPER_INTAKE_MAX_PAGES) throw new Error("Phase one accepts up to 200 PDF pages.");
    const extracted = await extractText(pdf, { mergePages: false });
    paper = { totalPages: extracted.totalPages, pages: extracted.text.map((text, index) => ({ page: index + 1, text })) };
  } finally { await pdf.loadingTask.destroy(); }
  paperModelRequest(paper); // The app and CLI apply the same complete-input bounds.
  return paper;
}

function cleanPaperTitle(value: unknown) {
  if (typeof value !== "string") return null;
  const title = value.normalize("NFKC").replace(/\u00ad/g, "").replace(/\s+/g, " ").trim();
  if (title.length < 3 || title.length > 300 || !/\p{L}/u.test(title) ||
      /[\p{Cc}\p{Cf}<>@]|https?:\/\/|www\.|\.pdf\b/iu.test(title) ||
      /^(?:untitled(?: document)?|uploaded paper|research article|preprint|abstract|introduction|microsoft word)$/i.test(title)) return null;
  return title;
}

export async function extractPaperPDFTitle(bytes: Uint8Array) {
  const pdf = await openPaperPDF(bytes);
  try {
    const page = await pdf.getPage(1);
    const { items } = await page.getTextContent();
    const middle = (page.view[1] + page.view[3]) / 2;
    const front = items.flatMap(item => {
      if (!("str" in item) || !item.str.trim()) return [];
      const [a, b, c, d, x, y] = item.transform;
      if (Math.abs(b) > Math.abs(a) * 0.1 || y <= middle || y > page.view[3]) return [];
      return [{ text: item.str, x, y, width: item.width, size: Math.hypot(c, d) }];
    });
    const largest = front.reduce((size, item) => /\p{L}/u.test(item.text) ? Math.max(size, item.size) : size, 0);
    const heading = front.filter(item => item.size >= largest * 0.95 && item.size <= largest * 1.05)
      .sort((a, b) => b.y - a.y || a.x - b.x);
    const lines: { y: number; segments: typeof heading }[] = [];
    for (const item of heading) {
      const last = lines.at(-1);
      if (!last || last.y - item.y > largest * 0.2) {
        if (last && last.y - item.y > largest * 1.7) break;
        lines.push({ y: item.y, segments: [item] });
      } else {
        last.segments.push(item);
      }
    }
    const title = cleanPaperTitle(lines.map(({ segments }) => {
      let end = segments[0].x;
      return segments.sort((a, b) => a.x - b.x).map(item => {
        const space = item.x - end > largest * 0.12 ? " " : "";
        end = item.x + item.width;
        return space + item.text;
      }).join("");
    }).join(" "));
    const top = heading[0]?.y;
    if (title && largest >= 12 && top !== undefined &&
        front.some(item => item.y < top && item.size < largest * 0.9 && /\p{L}/u.test(item.text))) return title;

    const { info } = await pdf.getMetadata();
    const metadataTitle = cleanPaperTitle((info as { Title?: string }).Title);
    const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const frontText = front.map(item => item.text).join(" ").split(/\babstract\b/i, 1)[0];
    return metadataTitle && normalize(frontText).includes(normalize(metadataTitle)) ? metadataTitle : null;
  } finally {
    await pdf.loadingTask.destroy();
  }
}
