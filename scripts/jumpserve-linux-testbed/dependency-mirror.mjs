// Read-only dependency downloads for the isolated experiment executor.
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

export const mirrorPort = 8747;
const maxFileBytes = 256 * 1024 * 1024;
const maxSessionBytes = 2 * 1024 * 1024 * 1024;
const sources = new Map([
  ['deb.debian.org', /^\/debian(?:-security)?\//],
  ['pypi.org', /^\/(?:simple|pypi)\//],
  ['files.pythonhosted.org', /^\/packages\//],
  ['registry.npmjs.org', /^\//],
  ['proxy.golang.org', /^\//],
  ['sum.golang.org', /^\/(?:lookup|tile)\//],
  ['index.crates.io', /^\//],
  ['static.crates.io', /^\/crates\//],
  ['static.rust-lang.org', /^\/dist\//],
  ['nodejs.org', /^\/dist\//],
  ['go.dev', /^\/dl\//],
  ['repo.maven.apache.org', /^\/maven2\//],
  ['rubygems.org', /^\/(?:downloads|api\/v1\/gems)\//],
  ['github.com', /^\/[^/]+\/[^/]+\/(?:archive\/|releases\/download\/)/],
  ['api.github.com', /^\/repos\/[\w.-]+\/[\w.-]+\/(?:commits\/[\w./-]+|git\/trees\/[a-f0-9]{40})$/],
  ['codeload.github.com', /^\/[^/]+\/[^/]+\/(?:tar\.gz|zip|legacy\.tar\.gz|legacy\.zip)\//],
  ['raw.githubusercontent.com', /^\/[^/]+\/[^/]+\/[a-f0-9]{40}\//],
  ['gitlab.com', /^\/(?:[\w.-]+\/){2,}-(?:\/archive|\/releases\/[^/]+\/downloads)\//],
  ['zenodo.org', /^\/(?:records?\/\d+\/files\/|api\/records\/\d+\/files\/)/],
]);
const deliverySources = new Map([
  ['release-assets.githubusercontent.com', /^\/github-production-release-asset/],
  ['storage.googleapis.com', /^\/proxy-golang-org-prod\//],
  ['dl.google.com', /^\/go\//],
]);
const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateAddresses.addSubnet(address, prefix);

export function publicMirrorAddress(address) {
  return isIPv4(address) && !privateAddresses.check(address);
}

export function dependencySource(input, redirect = false) {
  if (typeof input !== 'string' || input.length > 8_192) throw new Error('Invalid dependency URL.');
  const url = new URL(input);
  const delivery = redirect && deliverySources.get(url.hostname);
  const recursiveGitTree = url.hostname === 'api.github.com' &&
    /^\/repos\/[\w.-]+\/[\w.-]+\/git\/trees\/[a-f0-9]{40}$/.test(url.pathname) && url.search === '?recursive=1';
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      (url.search && !delivery && !recursiveGitTree) || !/^[\x21-\x7e]+$/.test(url.pathname) ||
      /%(?:00|2e|2f|5c)/i.test(url.pathname) || !(delivery || sources.get(url.hostname))?.test(url.pathname)) {
    throw new Error('The public dependency source is unavailable.');
  }
  return url;
}

function destination(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new Error('Invalid download request.');
  const target = new URL(path, 'http://mirror.invalid');
  if (target.pathname === '/fetch' && target.searchParams.size === 1) return dependencySource(target.searchParams.get('url'));
  if (!target.search && /^\/debian(?:-security)?\//.test(target.pathname)) {
    return dependencySource('https://deb.debian.org' + target.pathname);
  }
  throw new Error('Invalid download request.');
}

async function download(url, signal, redirects = 0) {
  const addresses = await lookup(url.hostname, { family: 4, all: true });
  if (!addresses.length || addresses.some(({ address }) => !publicMirrorAddress(address))) {
    throw new Error('The public dependency source did not resolve to a public address.');
  }
  const { address } = addresses[0];
  const response = await new Promise((resolve, reject) => {
    const pending = request(url, { family: 4, agent: false, signal, headers: { 'User-Agent': 'JumpServe-Dependency-Mirror' }, lookup: (_host, options, done) => {
      if (options.all) done(null, [{ address, family: 4 }]);
      else done(null, address, 4);
    } }, resolve);
    pending.on('error', reject);
    pending.end();
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
    const location = response.headers.location;
    response.destroy();
    if (!location || redirects === 5) throw new Error('The dependency source redirect could not be followed.');
    return download(dependencySource(new URL(location, url).href, true), signal, redirects + 1);
  }
  return response;
}

export function createDependencyMirror({ open = download } = {}) {
  let transferred = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/ready' && !req.headers['transfer-encoding'] && !req.headers['content-length']) {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'GET' || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0)) {
      res.writeHead(405).end();
      return;
    }
    let url;
    try { url = destination(req.url); } catch { res.writeHead(400).end(); return; }
    if (transferred >= maxSessionBytes) { res.writeHead(413).end(); return; }
    const cancellation = new AbortController();
    res.once('close', () => cancellation.abort());
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(120_000)]);
    let upstream;
    try {
      upstream = await open(url, signal);
      if (upstream.statusCode !== 200) {
        res.writeHead([403, 404, 429].includes(upstream.statusCode) ? upstream.statusCode : 502).end();
        return;
      }
      if (Number(upstream.headers['content-length']) > maxFileBytes) {
        res.writeHead(413).end();
        return;
      }
      if (upstream.headers['content-length'] !== undefined) res.setHeader('Content-Length', upstream.headers['content-length']);
      let fileBytes = 0;
      const limit = new Transform({
        transform(chunk, _encoding, callback) {
          fileBytes += chunk.length;
          transferred += chunk.length;
          if (fileBytes > maxFileBytes || transferred > maxSessionBytes) callback(new Error('Dependency transfer limit exceeded.'));
          else callback(null, chunk);
        },
      });
      await pipeline(upstream, limit, res, { signal });
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    } finally {
      upstream?.destroy();
    }
  });
  server.maxConnections = 32;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createDependencyMirror().listen(mirrorPort, '0.0.0.0');
}
