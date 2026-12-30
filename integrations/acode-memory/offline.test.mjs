// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import './build.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const source = readFileSync(new URL('index.js', import.meta.url), 'utf8');
function load(storage, executor) {
  // Exercise the same functions bundled in the ZIP, without exposing a production test API.
  const ctx = { crypto, TextEncoder, btoa, localStorage: storage, Executor: executor,
    acode: { require() {}, setPluginInit() {}, setPluginUnmount() {} } };
  vm.runInNewContext(source.replace('  function close()', '  globalThis.api = { localRequest, enableTerminal, linked, tools }; function close()'), ctx);
  return ctx.api;
}
function store() {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
}
test('standalone is offline, persistent, Unicode-aware and isolated even if linking fails', async () => {
  const storage = store();
  const a = load(storage);
  assert.ok(!a.tools.valid('../escape'));
  assert.ok(!a.tools.valid('abc;whoami'));
  a.localRequest('one', 'remember', { content: 'परीक्षण UTC' });
  assert.ok(a.localRequest('one', 'remember', { content: 'परीक्षण utc ' }).duplicate);
  await assert.rejects(a.enableTerminal('one'));
  const b = load(storage);
  assert.equal(b.linked('one'), false);
  assert.equal(b.localRequest('one', 'recall', { query: 'परीक्षण' }).results.length, 1);
  assert.equal(b.localRequest('two', 'recall', {}).results.length, 0);
  assert.throws(() => b.localRequest('one', 'remember', { content: 'x'.repeat(4001) }));
});
test('panel and independent stdio agents share notes in both directions', async t => {
  const home = mkdtempSync(join(tmpdir(), 'memro-acode-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/sh';
  const env = { ...process.env, HOME: home.replaceAll('\\', '/') };
  const storage = store();
  const api = load(storage, { execute(command, alpine) {
    assert.equal(alpine, true);
    return execFileSync(shell, ['-c', command], { encoding: 'utf8', env });
  } });
  const text = "don't execute $(exit 1) or 'quotes' 🚀";
  api.localRequest('app', 'remember', { content: text });
  await api.enableTerminal('app');
  assert.ok(api.linked('app'));
  const rpc = (project, messages) => {
    const input = messages.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n') + '\n';
    return execFileSync(process.execPath, [join(home, '.memro/acode/memory.cjs'), project], { input, encoding: 'utf8' })
      .trim().split('\n').map(line => JSON.parse(line).result);
  };
  const read = ['tools/call', { name: 'recall', arguments: {} }];
  const save = ['tools/call', { name: 'remember', arguments: { content: 'Use UTC for billing' } }];
  const [init, list, first, saved, duplicate] = rpc('app', [
    ['initialize', { protocolVersion: '2025-06-18' }], ['tools/list'], read, save, save
  ]);
  assert.match(init.instructions, /without waiting to be asked/);
  assert.ok(init.instructions.includes(text));
  assert.ok(!rpc('other', [['initialize', {}]])[0].instructions.includes(text));
  assert.match(rpc('app', [['initialize', {}]])[0].instructions, /Use UTC for billing/);
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.deepEqual(list.tools.map(tool => tool.name), ['recall', 'remember']);
  assert.equal(JSON.parse(first.content[0].text).results[0].content, text);
  assert.ok(JSON.parse(saved.content[0].text).saved);
  assert.ok(JSON.parse(duplicate.content[0].text).duplicate);
  assert.equal(JSON.parse(rpc('other', [read])[0].content[0].text).results.length, 0);
  assert.equal((await api.localRequest('app', 'recall', { query: 'billing' })).results[0].content, 'Use UTC for billing');
  await api.localRequest('app', 'remember', { content: 'Use cents' });
  assert.equal(JSON.parse(rpc('app', [read])[0].content[0].text).results.length, 3);
  const notes = join(home, '.memro/acode/notes/app');
  for (const [i, bad] of ['{', 'null', '{"content":42,"created_at":"2026-01-01"}', '{"content":"bad","created_at":"x"}'].entries()) {
    writeFileSync(join(notes, String(i).repeat(64) + '.json'), bad);
  }
  const [hello, recalled] = rpc('app', [['initialize', {}], read]);
  assert.match(hello.instructions, /Use cents/);
  assert.equal(JSON.parse(recalled.content[0].text).results.length, 3);
  const digest = value => createHash('sha256').update(value.toLowerCase()).digest('hex');
  // An interrupted old writer and an abandoned staging area must not block a retry.
  writeFileSync(join(notes, digest('Same concurrent note') + '.json'), '');
  const abandoned = mkdtempSync(join(notes, '.saving-'));
  writeFileSync(join(abandoned, 'data.json'), '{');
  const old = { content: 'Legacy note', created_at: '2026-01-01T00:00:00Z' };
  writeFileSync(join(notes, digest(old.content) + '.json'), JSON.stringify(old));
  const [prior] = rpc('app', [['tools/call', { name: 'remember', arguments: old }]]);
  assert.ok(JSON.parse(prior.content[0].text).duplicate);
  const payload = Buffer.from(JSON.stringify({ content: 'Same concurrent note' })).toString('base64');
  const writes = await Promise.all(Array.from({ length: 6 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(home, '.memro/acode/memory.cjs'), 'app', 'remember', payload]);
    return JSON.parse(stdout);
  }));
  assert.equal(writes.filter(w => w.saved).length, 1);
  assert.equal(writes.filter(w => w.duplicate).length, 5);
  const after = JSON.parse(rpc('app', [read])[0].content[0].text);
  assert.equal(after.results.filter(item => item.content === 'Same concurrent note').length, 1);
  assert.equal(after.results.filter(item => item.content === old.content).length, 1);
});
