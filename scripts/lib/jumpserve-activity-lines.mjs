import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const maxReadBytes = 512_000;

// The file is append-only during a lease. Keep partial frames for the next read.
export async function readActivityLines(filename, { offset = 0, skipping = false } = {}) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Activity records require a regular file.');
    if (info.size <= offset) return { lines: [], cursor: { offset, skipping }, more: false };
    const buffer = Buffer.allocUnsafe(Math.min(info.size - offset, maxReadBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const chunk = buffer.subarray(0, bytesRead);
    const lines = [];
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      if (!skipping) lines.push({ position: offset + start + 1, line: chunk.toString('utf8', start, end) });
      skipping = false;
      start = end + 1;
    }
    // An invalid oversized line should not prevent later entries from being read.
    if (start === 0 && bytesRead === maxReadBytes) {
      start = bytesRead;
      skipping = true;
    }
    return { lines, cursor: { offset: offset + start, skipping }, more: bytesRead === maxReadBytes };
  } finally {
    await file.close();
  }
}
