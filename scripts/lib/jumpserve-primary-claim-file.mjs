import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const primaryInventoryFile = 'primary-claims.json';
export const primaryCoverageFile = 'primary-claim-coverage.json';
const maxBytes = 256_000;

export async function readPrimaryClaimFile(filename) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const { size } = info;
    if (!info.isFile() || size > maxBytes) throw new Error('Invalid primary claim file.');
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw new Error('The primary claim file changed while it was read.');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}
