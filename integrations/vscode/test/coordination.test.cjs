// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { boardProject, fileContext, messageHolder } = require("../dist/file-context.js");
const { EditorHolds, heldFile, holder, localBackend, locateFile } = require('../dist/coordination.js');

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
  await assert.rejects(backend.boardUrl('private'), /Unverified/);
  assert.equal(probe.mock.calls.length, 2);
  assert.equal(probe.mock.calls[1].arguments[1].headers, undefined);
});

test('a dashboard response cannot substitute a URL or echo the coordinator token', async t => {
  const home = fixture(t);
  const token = 'a'.repeat(64);
  const dir = path.join(home, '.memro');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({ enabled: true, port: 12345, token }));
  const backend = await localBackend(home);
  let ticket;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    const nonce = new URL(url).searchParams.get('nonce');
    if (nonce) return Response.json({ proof: require('node:crypto').createHmac('sha256', token).update(nonce).digest('hex') });
    assert.equal(url, 'http://127.0.0.1:12345/dashboard/ticket');
    assert.deepEqual(JSON.parse(init.body), { project_id: 'shop' });
    return Response.json({ ticket });
  });
  for (ticket of [token, 'https://example.org', 'b'.repeat(63), null]) {
    await assert.rejects(backend.boardUrl('shop'), /Invalid board ticket/);
  }
});

test('a slow proof is retried with a new nonce, a timed-out edit is never replayed', async t => {
  const home = fixture(t);
  const dir = path.join(home, '.memro');
  fs.mkdirSync(dir);
  const token = 'fixture';
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({ enabled: true, port: 12345, token }));
  const backend = await localBackend(home);
  const nonces = [];
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const nonce = new URL(url).searchParams.get('nonce');
    if (nonce) {
      assert.equal(init.headers, undefined);
      nonces.push(nonce);
      if (nonces.length > 1) return Response.json({ proof: require('node:crypto').createHmac('sha256', token).update(nonce).digest('hex') });
    } else {
      assert.equal(init.method, 'POST');
      writes++;
    }
    throw new DOMException('slow loopback', 'TimeoutError');
  });
  await assert.rejects(backend.claim({ resource: 'shop/file' }, 'editor'), { name: 'TimeoutError' });
  assert.equal(new Set(nonces).size, 2);
  assert.equal(writes, 1);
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
    assert.equal(await messageHolder(backend, file, 'vscode:one', 'codex:two', 'Which part is safe to edit?', () => true), true);
    const inbox = server.coordinator.routes['GET /coordination/active']({})[1].intents;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].resource, 'inbox/codex:two');
    assert.equal(inbox[0].session_id, 'vscode:one');
    assert.equal(inbox[0].intent, 'Which part is safe to edit?');
    for (const project_id of ['a', 'b']) {
      const response = await fetch('http://127.0.0.1:' + server.port + '/memory', {
        method: 'POST', headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'shop/src/test.ts uses project ' + project_id, project_id }),
      });
      assert.equal(response.status, 200);
    }
    const hits = await backend.recall(file.resource, 'a');
    assert.deepEqual(hits.map(item => item.project_id), ['a']);
    assert.deepEqual(await backend.recall(file.resource, ''), []);
    await other();
    assert.equal(holder(await backend.active(), file, 'vscode:one'), undefined);
  } finally { server.close(); }
});

test('only the same live holder can receive the typed message', async () => {
  const file = { resource: 'shop/src/a.ts', repo_id: 'a' };
  const session = 'vscode:me';
  let recipient = 'codex:one';
  const sent = [];
  const backend = {
    active: async () => [{ resource: 'shop/src', session_id: recipient }],
    message: async (...args) => sent.push(args),
  };
  assert.equal(await messageHolder(backend, file, session, recipient, 'hello', () => false), false);
  assert.equal(await messageHolder(backend, file, session, recipient, 'x'.repeat(2001), () => true), false);
  recipient = 'codex:two';
  assert.equal(await messageHolder(backend, file, session, 'codex:one', 'hello', () => true), false);
  for (recipient of ['broadcast', 'codex:one/other', 'codex:one\nfake', 'codex:\u202efake', session]) {
    assert.equal(heldFile(await backend.active(), file, session)?.recipient, undefined);
    assert.equal(await messageHolder(backend, file, session, recipient, 'hello', () => true), false);
  }
  assert.deepEqual(sent, []);
});

test('file hover reads only scoped matches and local rules, including literal path characters', async t => {
  const root = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://user:private@example.org/o/Shop.git');
  fs.mkdirSync(path.join(root, 'src'));
  const file = path.join(root, 'src', '[id].ts');
  fs.writeFileSync(file, 'never transmit this');
  const metadata = path.join(root, '.memro');
  fs.mkdirSync(metadata);
  fs.writeFileSync(path.join(metadata, 'rules.md'), '- Check src/[id].ts first.\n- Ignore src/[id].tsx\n');
  fs.writeFileSync(path.join(metadata, 'project'), 'pinned-shop\n');
  const calls = [];
  const backend = async () => ({
    async recall(...args) {
      calls.push(args);
      return [
        { content: 'Shop/src/[id].ts: round to cents.' },
        { content: 'Shop/src/[id].ts: round to cents.' },
        { content: 'other/src/[id].ts' },
        { content: 'src/[id].ts.bak' },
        { content: 'src/[id].ts', project_id: 'different' },
        { content: 'src/[id].ts', superseded_by: 'current' },
        { content: 'src/[id].ts', fact_status: 'planned' },
        { content: 'src/[id].ts', valid_until: '2020-01-01' },
        { content: 'src\\[id].ts memro_sk_example' },
      ];
    },
  });
  const read = (allowed = true) => fileContext(root, file, backend, () => allowed);
  assert.equal(await boardProject(root, file), 'pinned-shop');
  assert.equal(await boardProject(path.dirname(file), file), '');
  assert.deepEqual(await read(false), []);
  assert.deepEqual(await read(), [
    'Rule · Check src/[id].ts first.',
    'Memory · Shop/src/[id].ts: round to cents.',
    'Memory · src\\[id].ts [redacted]',
  ]);
  assert.deepEqual(calls, [['Shop/src/[id].ts', 'pinned-shop']]);
  assert.deepEqual(await fileContext(root, file, async () => { throw Error('offline'); }, () => true),
    ['Rule · Check src/[id].ts first.']);
  fs.unlinkSync(path.join(metadata, 'project'));
  await read();
  assert.match(calls[1][1], /^[0-9a-f]{64}$/);
  assert.equal(await boardProject(root, file), calls[1][1]);
  git('remote', 'remove', 'origin');
  assert.deepEqual(await read(), ['Rule · Check src/[id].ts first.']);
  if (process.platform !== 'win32') {
    fs.symlinkSync(file, path.join(metadata, 'project'));
    assert.equal(await boardProject(root, file), '');
    fs.unlinkSync(path.join(metadata, 'rules.md'));
    fs.symlinkSync(file, path.join(metadata, 'rules.md'));
    assert.deepEqual(await read(), []);
  }
  assert.equal(calls.length, 2);
});

test('sidebar groups heartbeats and live holds, preserving distinct paths and tasks (#469)', () => {
  const { boardSessions, sessionCount } = require('../dist/coordination.js');
  const held = { holder_session: 'codex:1', resource: 'shop/client/index.ts', intent: 'old' };
  const rows = [
    held, { ...held, resource: 'shop/api/index.ts' }, held,
    { session_id: 'codex:1', resource: 'agents/codex:1', status: {
      tool: 'Codex', machine: 'Mac', state: 'waiting_for_you', task: 'Review\nmemro_sk_fake',
    } },
    { session_id: 'vscode:2', resource: 'shop/test.ts', intent: 'Writing tests', machine: 'PC' },
    { ...held, resource: 'shop/old', released_at: 'now' },
    { session_id: 'other', resource: 'inbox/codex:1', intent: 'message' },
    { session_id: 'old', resource: 'shop/gone', expires_at: new Date(0).toISOString() },
  ];
  const sessions = boardSessions(rows);
  assert.equal(sessionCount(rows), 2);
  assert.deepEqual(sessions, [
    { id: 'codex:1', tool: 'Codex', machine: 'Mac', state: 'waiting for you', task: 'Review [redacted]',
      resources: ['shop/client/index.ts', 'shop/api/index.ts'] },
    { id: 'vscode:2', tool: '', machine: 'PC', state: '', task: 'Writing tests', resources: ['shop/test.ts'] },
  ]);
});

test('sidebar uses the first meaningful task across all holds when no heartbeat is present', () => {
  const { boardSessions } = require('../dist/coordination.js');
  const rows = [
    { resource: 'shop/a', session_id: 'c:1', intent: '  ' },
    { resource: 'shop/b', session_id: 'c:1', reason: 'Fix parser' },
    { resource: 'shop/c', session_id: 'c:1', intent: 'Another task' },
  ];
  assert.equal(boardSessions(rows)[0].task, 'Fix parser');
});
