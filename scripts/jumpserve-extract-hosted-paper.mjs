import { readFile } from 'node:fs/promises';
import { extractPaperPDF } from '../lib/paper-intake-pdf.ts';

try {
  const [, , sha256, length] = process.argv;
  const bytes = await readFile('/input.pdf');
  const paper = await extractPaperPDF(bytes, { sha256, byte_count: Number(length) });
  process.stdout.write(JSON.stringify(paper));
} catch {
  // Parsing errors can include paper content. The coordinator only needs exit status.
  process.exitCode = 1;
}
