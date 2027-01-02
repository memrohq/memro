// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const { localBackend, sessionCount } = require('../dist/coordination.js');

// Exercise the registered handlers with a real coordinator. The editor and
// browser are test doubles so no ticket ever leaves the disposable profile.
const commands = new Map(), events = {};
const noop = () => ({ dispose() {} });
const listen = key => callback => { events[key] = callback; return noop(); };
const editor = {
  __esModule: true,
  StatusBarAlignment: { Right: 1 }, ThemeColor: class {},
  Uri: { parse: s => new URL(s) },
  commands: { registerCommand(name, handler) { commands.set(name, handler); return noop(); } },
  languages: { registerHoverProvider: noop },
  window: { state: { focused: false }, registerWebviewViewProvider: noop, onDidChangeActiveTextEditor: listen('open') },
  workspace: {
    onDidChangeConfiguration: listen('settings'), onDidGrantWorkspaceTrust: noop,
    onDidChangeTextDocument: listen('edit'), onDidSaveTextDocument: noop, onDidCloseTextDocument: noop,
  },
};
const load = Module._load;
let extension, MemoryWebviewProvider;
try {
  Module._load = function(name, ...args) {
    return name === 'vscode' ? editor : load.call(this, name, ...args);
  };
  extension = require('../dist/extension.js');
  ({ MemoryWebviewProvider } = require('../dist/webview.js'));
} finally { Module._load = load; }

async function until(condition) {
  for (let i = 0; i < 250; i++) {
    if (condition()) return;
    await delay(20);
  }
  assert.fail('editor state did not update');
}

async function start(t, binary) {
  const { coordinatorHome, waitForCoordinator, stopCoordinator } = await import('../../../cli/test-support/coordinator.js');
  let node, blood;
  t.after(async () => { await node?.close(); await stopCoordinator(blood); });
  const home = coordinatorHome(t, 'memro-vscode-board-');
  const settings = path.join(home, '.memro', 'local.json');
  if (binary) {
    const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: '0',
      SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home, PATH: home };
    execFileSync(binary, ['--init'], { cwd: home, env, timeout: 10000 });
    blood = spawn(binary, ['--offline'], { cwd: home, env, stdio: 'ignore' });
    await waitForCoordinator(blood, settings);
  } else {
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, '{"enabled":true}');
    const { serve } = await import('../../../cli/src/local.js');
    node = await serve({ port: 0, cloud: null, loadCloud: () => null });
  }
  const { port, token } = JSON.parse(fs.readFileSync(settings));
  assert.ok(port > 0 && port !== 47817);
  const base = 'http://127.0.0.1:' + port;
  const post = async (route, body, key = token) => {
    const res = await fetch(base + route, { method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    assert.equal(res.ok, true, route + ' ' + res.status);
    return res.json();
  };
  return { home, post, base, token };
}

test('the board count groups live sessions and excludes released, expired and invalid rows', () => {
  const row = { resource: 'shop/main', session_id: 'a' };
  assert.equal(sessionCount([row, { ...row, resource: 'agents/a' }, { resource: 'shop/b', holder_session: 'b' },
    { ...row, session_id: 'c', released_at: 'now' }, { ...row, session_id: 'd', expires_at: 'bad' },
    { ...row, session_id: 'e', expires_at: new Date(0).toISOString() }, {}]), 2);
});

test('sidebar live sessions survive a late cloud feed and a memory outage', async () => {
  const messages = [];
  let receive, finish, live = false;
  const client = {
    async callTool({ name }) {
      if (name === 'get_active_work') {
        assert.equal(live, false, 'live board must not make a duplicate cloud query');
        return new Promise(resolve => { finish = resolve; });
      }
      if (live) throw Error('memory offline');
      return { content: [] };
    },
  };
  const provider = new MemoryWebviewProvider({}, async () => client, () => {
    if (live) provider.updateActiveWork([{ session_id: 'codex:2', resource: 'shop/src/cart.ts' }]);
    return live;
  });
  provider.resolveWebviewView({ webview: {
    onDidReceiveMessage(cb) { receive = cb; },
    postMessage(msg) { messages.push(msg); },
  } });
  const slow = receive({ type: 'getWork' });
  await until(() => !!finish);
  live = true;
  await receive({ type: 'getWork' });
  await receive({ type: 'getFeed' });
  finish({ content: [{ text: '{"claims":[]}' }] });
  await slow;
  assert.deepEqual(messages.filter(m => m.type === 'activeWork').map(m => m.sessions[0].id), ['codex:2']);
  assert.ok(messages.every(m => !('work' in m)));
  assert.ok(messages.some(m => m.type === 'error'));
});

test('switching files with automatic checks off preserves pending and loaded manual sessions', async t => {
  const subscriptions = [], messages = [];
  const previous = { ...editor.window };
  const previousWorkspace = { ...editor.workspace };
  t.after(() => {
    for (const item of subscriptions) item.dispose();
    extension.deactivate();
    editor.window = previous;
    editor.workspace = previousWorkspace;
  });
  let provider, receive, finish;
  Object.assign(editor.window, {
    activeTextEditor: undefined,
    createStatusBarItem: () => ({ ...noop(), show() {} }),
    registerWebviewViewProvider(name, value) { provider = value; return noop(); },
  });
  Object.assign(editor.workspace, {
    isTrusted: true, getConfiguration: () => ({ get: () => false }),
    getWorkspaceFolder: () => undefined,
  });
  extension.activate({ subscriptions, secrets: { get() { assert.fail('automatic lookup'); } } });
  provider._getMcpClient = async () => ({ callTool: () => new Promise(resolve => { finish = resolve; }) });
  provider.resolveWebviewView({ webview: {
    onDidReceiveMessage(cb) { receive = cb; },
    postMessage(msg) { messages.push(msg); },
  } });
  const switchFile = fsPath => {
    editor.window.activeTextEditor = { document: { uri: { scheme: 'file', fsPath } } };
    events.open();
  };
  const query = receive({ type: 'getWork' });
  await until(() => !!finish);
  switchFile('a.ts');
  assert.deepEqual(messages, []);
  finish({ content: [{ text: JSON.stringify({ claims: [{ session_id: 'codex:1', resource: 'shop/a.ts' }] }) }] });
  await query;
  switchFile('b.ts');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].sessions[0].id, 'codex:1');
});

const engines = [['Node']];
if (process.env.MEMRO_BLOOD_TEST_BINARY) engines.push(['Blood', process.env.MEMRO_BLOOD_TEST_BINARY]);
for (const [name, binary] of engines) test(name + ' warns on open and edit and opens a scoped read-only local board', async t => {
  const subscriptions = [];
  t.after(() => { for (const item of subscriptions) item.dispose(); extension.deactivate(); });
  const { home, post, base, token } = await start(t, binary);
  const cwd = path.join(home, 'shop');
  fs.mkdirSync(path.join(cwd, '.memro'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.memro', 'project'), 'pinned-shop\n');
  execFileSync('git', ['init', '-q'], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  const document = { uri: { scheme: 'file', fsPath: path.join(cwd, 'main.ts') }, isDirty: false };
  fs.writeFileSync(document.uri.fsPath, 'private source');
  const bar = { ...noop(), show() {} }, warnings = [], opened = [];
  editor.env = { openExternal: async uri => { opened.push(uri); return true; } };
  Object.assign(editor.window, {
    activeTextEditor: { document }, createStatusBarItem: () => bar,
    showWarningMessage: async msg => { warnings.push(msg); return 'Edit anyway'; },
  });
  Object.assign(editor.workspace, {
    isTrusted: true, getWorkspaceFolder: () => ({ uri: { fsPath: cwd } }),
    getConfiguration: () => ({ get: key => key === 'checkOnOpen' }),
  });
  const claim = (session_id, resource) => post('/coordination/claim', { session_id, resource, intent: 'fix parser' });
  const first = await claim('codex:one', 'shop/main.ts');
  await claim('codex:one', 'agents/codex:one');
  extension.activate({ subscriptions, secrets: { get() { assert.fail('unexpected cloud fallback'); } } });
  await until(() => warnings.length === 1);
  assert.match(warnings[0], /Held by codex:one.*fix parser/);
  assert.match(bar.text, /Held.* 1$/);
  assert.equal(bar.command, 'memro.openLocalBoard');
  assert.equal(opened.length, 0);
  await post('/coordination/release', { session_id: 'codex:one', resource: 'shop/main.ts', lease_id: first.lease_id });
  await claim('codex:two', 'shop/main.ts');
  document.isDirty = true;
  for (let i = 0; i < 20; i++) events.edit({ document, contentChanges: [{}] });
  await until(() => warnings.length === 2);
  assert.match(warnings[1], /Held by codex:two/);
  assert.match(bar.text, /Held.* 2$/);
  assert.equal((await (await localBackend(home)).active()).some(c => c.session_id?.startsWith('vscode:')), false);
  for (const project_id of ['pinned-shop', 'other']) {
    await post('/memory', { project_id, content: 'Test board memory for ' + project_id });
  }
  await commands.get(bar.command)();
  assert.equal(opened.length, 1);
  const url = opened[0];
  assert.equal(url.origin, base);
  assert.equal(url.pathname, '/dashboard');
  assert.equal(url.search, '');
  assert.match(url.hash, /^#[0-9a-f]{64}$/);
  assert.ok(!url.href.includes(token));
  const view = await post('/dashboard/view', { query: '' }, url.hash.slice(1));
  assert.deepEqual(view.results.map(r => r.project_id), ['pinned-shop']);
  assert.ok(view.claims.some(c => c.session_id === 'codex:two'));
  assert.ok(!JSON.stringify(bar).includes(url.hash.slice(1)));
  editor.env.remoteName = 'ssh-remote';
  await commands.get('memro.openLocalBoard')();
  editor.env.remoteName = undefined;
  editor.workspace.isTrusted = false;
  await commands.get('memro.openLocalBoard')();
  assert.equal(opened.length, 1);
});
