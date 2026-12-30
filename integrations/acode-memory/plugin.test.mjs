// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import './build.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

class Element {
  style = {};
  children = [];
  value = '';
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  remove() { this.children = []; }
  setAttribute() {}
  showModal() {}
  focus() {}
  click() { return this.onclick(); }
  all() { return [this, ...this.children.flatMap(n => n.all())]; }
}

test('Acode lifecycle, project scope, recall, save, messaging and disconnect', async () => {
  const { id } = JSON.parse(readFileSync(new URL('plugin.json', import.meta.url)));
  const body = new Element();
  const calls = [];
  let command, unload, copied, error, holdAgents;
  const commands = {
    addCommand(c) { assert.equal(c.name, id); command = c; },
    removeCommand(name) { assert.equal(name, id); command = null; }
  };
  const acode = {
    require(name) { assert.equal(name, 'commands'); return commands; },
    setPluginInit(name, fn) { assert.equal(name, id); fn(); },
    setPluginUnmount(name, fn) { assert.equal(name, id); unload = fn; }
  };
  const http = { sendRequest(url, options, success, failure) {
    assert.equal(options.headers.Authorization, 'Bearer fake-key');
    assert.equal(new URL(url).origin, 'https://api.memro.co');
    assert.equal(options.followRedirect, false);
    calls.push({ url, ...options });
    if (holdAgents && url.endsWith('/coordination/active')) return holdAgents(success);
    if (error) return failure({ status: error });
    success({ status: 200, data: JSON.stringify({
      results: [{ content: '<b>plain</b>' }, { content: 'other repo', project_id: 'different' }],
      claims: [{ resource: 'agents/codex:123' }, { resource: 'files/a' }]
    }) });
  } };
  vm.runInNewContext(readFileSync(new URL('index.js', import.meta.url), 'utf8'), {
    acode, setTimeout, clearTimeout, localStorage: { getItem() { return null; } }, crypto, TextEncoder, URLSearchParams, cordova: { plugin: { http } },
    document: { body, createElement: () => new Element() },
    navigator: { clipboard: { writeText(t) { copied = t; } } }
  });
  const find = text => body.all().find(n => n.textContent === text);
  const fill = (text, value) => { find(text).children[0].value = value; };
  command.exec();
  await find('Use Memro Cloud').click();
  fill('Memro API key', 'fake-key');
  fill('host/owner/repo or .memro/project ID', 'bad');
  await find('Connect to Cloud').click();
  assert.equal(calls.length, 0);
  fill('host/owner/repo or .memro/project ID', 'git@GitHub.com:Org/Repo.git');
  await find('Connect to Cloud').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const project = createHash('sha256').update('github.com/org/repo').digest('hex');
  assert.equal(new URL(calls[0].url).searchParams.get('project_id'), project);
  assert.ok(!find('other repo'));
  await find('Copy for chat').click();
  assert.equal(copied, '<b>plain</b>');
  await find('Agents').click();
  fill('Message to codex:123', 'Check UTC');
  await find('Send to codex:123').click();
  assert.equal(calls[2].data.resource, 'inbox/codex:123');
  assert.equal(calls[2].data.ttl_seconds, 7200);
  fill('Message to codex:123', 'Check UTC');
  await find('Send to codex:123').click();
  assert.notEqual(calls[2].data.session_id, calls[3].data.session_id);
  let respond;
  holdAgents = callback => { respond = callback; };
  const pending = find('Agents').click();
  find('Search project and global memories').children[0].oninput();
  await new Promise(resolve => setTimeout(resolve, 350));
  respond({ status: 200, data: JSON.stringify({ claims: [{ resource: 'agents/stale' }] }) });
  await pending;
  assert.ok(!find('Send to stale'));
  assert.ok(find('Copy for chat'));
  error = 401;
  find('Search project and global memories').children[0].oninput();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(find('Check your Memro key.'));
  await find('Disconnect / switch project').click();
  await find('Use Memro Cloud').click();
  assert.equal(find('Memro API key').children[0].value, '');
  error = null;
  fill('Memro API key', 'fake-key');
  fill('host/owner/repo or .memro/project ID', 'notes-project');
  find('Use the literal value from .memro/project').children[0].checked = true;
  await find('Connect to Cloud').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(new URL(calls.at(-1).url).searchParams.get('project_id'), 'notes-project');
  unload();
  assert.equal(command, null);
});

function editorPanel(editorManager) {
  const body = new Element();
  const notes = new Map();
  const calls = [];
  let command, receipt = {};
  const acode = {
    require: () => ({ addCommand(c) { command = c; } }),
    setPluginInit(_, fn) { fn(); }, setPluginUnmount() {}
  };
  const http = { sendRequest(url, options, success) {
    calls.push({ url, ...options });
    const data = url.endsWith('/memory') ? receipt : {
      results: [{ content: 'Use UTC in time.js' }, { content: 'Ignore other.js' },
        { content: 'runtime.js' }, { content: 'time.js.map' }, { content: 'Read src/time.js.' },
        { content: 'Different time.js', project_id: 'other' }]
    };
    success({ status: 200, data: JSON.stringify(data) });
  } };
  vm.runInNewContext(readFileSync(new URL('index.js', import.meta.url), 'utf8'), {
    acode, editorManager, setTimeout, clearTimeout, crypto, TextEncoder, URLSearchParams,
    localStorage: { getItem: k => notes.get(k), setItem: (k, v) => notes.set(k, v) },
    cordova: { plugin: { http } }, document: { body, createElement: () => new Element() }
  });
  const find = text => body.all().find(n => n.textContent === text);
  const field = text => find(text).children[0];
  command.exec();
  return { find, field, calls, notes, confirm() { receipt = { id: 'memory-id' }; } };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
test('local file notes use the CodeMirror selection, respect cancel and stay in the chosen project', async () => {
  const doc = 'before π cents after';
  const { find, field, calls, notes } = editorPanel({
    activeFile: { filename: '/private/shop/prices.js' },
    editor: { state: { selection: { main: { from: 7, to: 14 } },
      doc: { sliceString: (from, to) => doc.slice(from, to) } } }
  });
  field('Local project').value = 'shop';
  await find('Open local memory').click();
  await find('Remember selection').click();
  const draft = field('Review the note for shop. Remove secrets before saving.');
  assert.equal(draft.value, 'prices.js\nπ cents');
  await find('Cancel').click();
  assert.equal(draft.value, '');
  const key = 'co.memro.memory.v2.notes.shop';
  assert.ok(!notes.has(key));
  await find('Remember selection').click();
  draft.value += ' <b>only</b>';
  await find('Save to this project').click();
  assert.equal(JSON.parse(notes.get(key))[0].content, 'prices.js\nπ cents <b>only</b>');
  notes.set(key, JSON.stringify([...JSON.parse(notes.get(key)),
    { content: 'other.js rule', created_at: new Date().toISOString() }]));
  await find('Notes for this file').click();
  await tick();
  assert.ok(find('prices.js\nπ cents <b>only</b>'));
  assert.ok(!find('other.js rule'));
  await find('Switch project').click();
  field('Local project').value = 'other';
  await find('Open local memory').click();
  await find('Notes for this file').click();
  await tick();
  assert.ok(find('No matching memories.'));
  assert.equal(calls.length, 0);
});

test('cloud actions disclose only the requested filename and the reviewed Ace selection', async () => {
  const { find, field, calls, confirm } = editorPanel({
    activeFile: { filename: 'C:\\private\\time.js' }, editor: { getSelectedText: () => 'remove me' }
  });
  await find('Use Memro Cloud').click();
  field('Memro API key').value = 'fake-key';
  field('host/owner/repo or .memro/project ID').value = 'shop';
  field('Use the literal value from .memro/project').checked = true;
  await find('Connect to Cloud').click();
  await tick();
  await find('Remember selection').click();
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /private|time\.js|remove me/);
  await find('Search Cloud for this filename').click();
  await tick();
  const params = new URL(calls[1].url).searchParams;
  assert.equal(params.get('query'), 'time.js');
  assert.equal(params.get('project_id'), 'shop');
  assert.ok(find('Use UTC in time.js'));
  assert.ok(!find('Ignore other.js'));
  assert.ok(find('Read src/time.js.'));
  assert.ok(!find('runtime.js'));
  assert.ok(!find('time.js.map'));
  assert.ok(!find('Different time.js'));
  const draft = field('Review the note for shop. Remove secrets before saving.');
  assert.equal(draft.value, 'time.js\nremove me');
  draft.value = 'time.js uses UTC';
  await find('Save to Memro Cloud').click();
  assert.ok(find('Could not confirm the save. Search your notes before retrying.'));
  assert.equal(draft.value, 'time.js uses UTC');
  confirm();
  await find('Save to Memro Cloud').click();
  assert.equal(calls[3].url, 'https://api.memro.co/memory');
  assert.deepEqual({ ...calls[3].data }, { content: 'time.js uses UTC', project_id: 'shop', memory_type: 'semantic' });
  assert.doesNotMatch(JSON.stringify(calls), /private|remove me/);
  assert.ok(find('Saved to shop.'));
  assert.equal(draft.value, '');
});

test('large selections are neither copied nor truncated', async () => {
  const { find } = editorPanel({ activeFile: { filename: 'large.txt' },
    editor: { state: { selection: { main: { from: 0, to: 5000 } },
      doc: { sliceString() { assert.fail('copied entire document'); } } } } });
  await find('Open local memory').click();
  assert.ok(find('Notes for this file'));
  assert.ok(!find('Remember selection'));
});
