import "server-only";
import { MAX_REPOSITORY_BYTES, githubMaterialRepository, type MaterialRepository } from "@/lib/assessment-materials";

export class RepositorySnapshotError extends Error {}

export async function downloadRepositorySnapshot(repository: MaterialRepository, token?: string) {
  const match = githubMaterialRepository(repository.url);
  if (!match || !/^[a-f0-9]{40}$/.test(repository.revision)) throw new RepositorySnapshotError("Enter a GitHub repository and its full commit SHA.");
  const [, owner, name] = match;
  const signal = AbortSignal.timeout(20_000);
  const response = await fetch(`https://api.github.com/repos/${owner}/${name}/tarball/${repository.revision}`, {
    headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    redirect: "manual", signal, cache: "no-store",
  });
  const location = response.headers.get("location");
  const archive = location && URL.parse(location);
  if (response.status !== 302 || !archive || archive.origin !== "https://codeload.github.com" || archive.username || archive.password ||
      !archive.pathname.toLowerCase().startsWith(`/${owner}/${name}/`.toLowerCase())) {
    throw new RepositorySnapshotError("GitHub did not grant access to that commit. Check the repository, commit, and Contents read permission.");
  }
  const download = await fetch(archive, { redirect: "error", signal, cache: "no-store" });
  if (!download.ok || !download.body) throw new RepositorySnapshotError("GitHub could not deliver the repository snapshot.");

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = download.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPOSITORY_BYTES) throw new RepositorySnapshotError("The repository snapshot exceeds 16 MB. Upload the relevant files instead.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new RepositorySnapshotError("GitHub did not return a tar.gz repository snapshot.");
  return bytes;
}
