import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createDependencyMirror, dependencySource, publicMirrorAddress } from '../scripts/jumpserve-linux-testbed/dependency-mirror.mjs';

test('dependency URLs stay on approved public HTTPS registries across redirects', () => {
  assert.equal(dependencySource('https://deb.debian.org/debian/pool/main/a/a/a_1_amd64.deb').hostname, 'deb.debian.org');
  assert.equal(dependencySource('https://github.com/example/source/archive/refs/tags/v1.zip').hostname, 'github.com');
  assert.equal(dependencySource('https://api.github.com/repos/example/tool/commits/feature/setup').hostname, 'api.github.com');
  assert.equal(dependencySource(`https://api.github.com/repos/example/tool/git/trees/${'a'.repeat(40)}?recursive=1`).hostname, 'api.github.com');
  assert.equal(dependencySource('https://gitlab.com/group/tool/-/archive/v1/tool-v1.tar.gz').hostname, 'gitlab.com');
  assert.equal(dependencySource('https://zenodo.org/records/12345/files/results.zip').hostname, 'zenodo.org');
  assert.equal(dependencySource('https://release-assets.githubusercontent.com/github-production-release-asset/123/file?sig=fixture', true).hostname,
    'release-assets.githubusercontent.com');
  for (const url of [
    'http://deb.debian.org/debian/pool/tool.deb',
    'https://private.lab.example/asset', 'https://169.254.169.254/latest/meta-data/',
    'https://deb.debian.org.evil.example/debian/pool/tool.deb', 'https://deb.debian.org/not-a-package',
    'https://deb.debian.org:444/debian/pool/tool.deb', 'https://user@deb.debian.org/debian/pool/tool.deb',
    'https://github.com/example/source/issues/1', 'https://deb.debian.org/debian/pool/tool.deb?token=x',
    'https://api.github.com/repos/example/tool/issues',
    'https://api.github.com/repos/example/tool/commits/main?recursive=1',
    `https://api.github.com/repos/example/tool/git/trees/${'a'.repeat(40)}?recursive=1&token=fixture`,
    'https://deb.debian.org/debian/pool/foo%2fbar.deb', 'https://release-assets.githubusercontent.com/github-production-release-asset/123/file?sig=fixture',
  ]) assert.throws(() => dependencySource(url), /unavailable/);
  for (const address of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.100.100.200', '224.0.0.1', '::1']) {
    assert.equal(publicMirrorAddress(address), false);
  }
  assert.equal(publicMirrorAddress('8.8.8.8'), true);
});

test('the mirror streams a Debian response without forwarding caller credentials or arbitrary requests', async t => {
  const opened = t.mock.fn(async () => Object.assign(Readable.from([Buffer.from('fixture dependency')]), {
    statusCode: 200, headers: { 'content-length': '18' },
  }));
  const server = createDependencyMirror({ open: opened }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/ready')).status, 204);
  assert.equal((await fetch(base + '/fetch?url=https://private.lab.example')).status, 400);
  assert.equal((await fetch(base + '/debian/fixture', { method: 'POST' })).status, 405);
  const response = await fetch(base + '/debian/pool/fixture', { headers: { Authorization: 'Bearer fixture' } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'fixture dependency');
  assert.equal(opened.mock.callCount(), 1);
  const [url, signal] = opened.mock.calls[0].arguments;
  assert.equal(url.href, 'https://deb.debian.org/debian/pool/fixture');
  assert.ok(signal instanceof AbortSignal);
});
