// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EditorHolds, holder, localBackend, locateFile } = require('../dist/coordination.js');

const fixture = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memro-editor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

test('a nested workspace uses the same resource and opaque repository ID as the hook', async t => {
  const root = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  const dir = path.join(root, 'src');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'file name.ts');
  fs.writeFileSync(file, 'never transmit this');
  const { locate, repoIdentity } = await import('../../../cli/src/hook.js');
  const local = await locateFile(dir, file);
  assert.equal(local.resource, path.basename(root) + '/src/file name.ts');
  git('remote', 'add', 'origin', 'https://user:private@example.org/org/Shop.git');
  const location = await locateFile(dir, file);
  assert.equal(location.resource, 'Shop/src/file name.ts');
  assert.deepEqual(location, { ...locate(file, dir), repo_id: repoIdentity(dir) });
  assert.doesNotMatch(JSON.stringify(location), /private@example|never transmit/);
  assert.equal(await locateFile(dir, path.join(root, 'other.ts')), undefined);
  assert.equal(await locateFile(root, path.join(root, '.git', 'config')), undefined);
  if (process.platform !== 'win32') {
    const link = path.join(dir, 'link.ts');
    fs.symlinkSync(path.join(root, '.git', 'config'), link);
    assert.equal(await locateFile(root, link), undefined);
    assert.equal(await locateFile(dir, link), undefined);
  }
});

test('a live ancestor shows the holder task and ignores self, stale and unrelated claims', () => {
  const location = { resource: 'shop/src/a.ts', repo_id: 'a' };
  const parent = { resource: 'shop/src', holder_session: 'codex:1' };
  const rows = [{ ...parent, released_at: 'yesterday' }, { ...parent, expires_at: '2020-01-01' },
    { ...parent, repo_id: 'b' }, { ...parent, resource: 'shop/s' }, { ...parent, holder_session: 'editor' }];
  assert.equal(holder(rows, location, 'editor'), undefined);
  rows.push(parent, { resource: 'agents/codex:1', status: { task: 'Fix parser\nmemro_sk_dontshow', machine: 'Mac' } });
  assert.equal(holder(rows, location, 'editor'), 'Held by codex:1 on Mac — Fix parser [redacted]');
});

test('per-document edits serialize a rapid save, new edit and close even while acquiring', async () => {
  let ready;
  const gate = new Promise(resolve => { ready = resolve; });
  const calls = [];
  const holds = new EditorHolds(async file => {
    calls.push('edit ' + file);
    if (file === 'a') await gate;
    return async () => { calls.push('release ' + file); };
  });
  const a = holds.edit('a');
  assert.equal(holds.edit('a'), undefined);
  await holds.edit('b');
  const save = holds.finish('a');
  const again = holds.edit('a');
  const close = holds.finish('a');
  await holds.finish('b');
  ready();
  await Promise.all([a, save, again, close]);
  await holds.clear();
  assert.deepEqual(calls, ['edit a', 'edit b', 'release b', 'release a', 'edit a', 'release a']);
});

test('unverified loopback service never receives a bearer token or file name', async t => {
  const home = fixture(t);
  const dir = path.join(home, '.memro');
  assert.equal(await localBackend(home), undefined);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({ enabled: true, port: 12345, token: 'fixture' }));
  const probe = t.mock.method(globalThis, 'fetch', async () => Response.json({ proof: 'invalid' }));
  const backend = await localBackend(home);
  await assert.rejects(backend.claim({ resource: 'secret/file' }, 'editor'), /Unverified/);
  assert.equal(probe.mock.calls.length, 1);
  const [url, init] = probe.mock.calls[0].arguments;
  assert.match(url, /^http:\/\/127\.0\.0\.1:12345\/health\?nonce=[a-f0-9]+$/);
  assert.equal(init.headers, undefined);
  assert.equal(init.redirect, 'error');
});

test('the CLI coordinator sees an editor hold and a stale release cannot drop a newer hold', async t => {
  const { coordinatorHome } = await import('../../../cli/test-support/coordinator.js');
  const home = coordinatorHome(t, 'memro-vscode-');
  const { serve } = await import('../../../cli/src/local.js');
  fs.mkdirSync(path.join(home, '.memro'), { recursive: true });
  fs.writeFileSync(path.join(home, '.memro', 'local.json'), '{"enabled":true}');
  const server = await serve({ port: 0, cloud: null, loadCloud: () => null });
  try {
    const backend = await localBackend(home);
    const file = { resource: 'shop/src/test.ts', repo_id: '', checkout: 'repo@host' };
    const release = await backend.claim(file, 'vscode:one');
    assert.equal(typeof release, 'function');
    assert.match(holder(await backend.active(), file, 'codex:two'), /vscode:one/);
    assert.equal(await backend.claim(file, 'codex:two'), undefined);
    await release();
    const other = await backend.claim(file, 'codex:two');
    await assert.rejects(release());
    assert.match(holder(await backend.active(), file, 'vscode:one'), /codex:two/);
    await other();
    assert.equal(holder(await backend.active(), file, 'vscode:one'), undefined);
  } finally { server.close(); }
});
