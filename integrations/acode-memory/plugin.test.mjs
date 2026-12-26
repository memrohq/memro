// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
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
  click() { return this.onclick(); }
  all() { return [this, ...this.children.flatMap(n => n.all())]; }
}

test('Acode lifecycle, project scope, recall, save, messaging and disconnect', async () => {
  const { id } = JSON.parse(readFileSync(new URL('plugin.json', import.meta.url)));
  const body = new Element();
  const calls = [];
  let command, unload, copied, error;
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
    if (error) return failure({ status: error });
    success({ status: 200, data: JSON.stringify({
      results: [{ content: '<b>plain</b>' }, { content: 'other repo', project_id: 'different' }],
      claims: [{ resource: 'agents/codex:123' }, { resource: 'files/a' }]
    }) });
  } };
  vm.runInNewContext(readFileSync(new URL('index.js', import.meta.url), 'utf8'), {
    acode, crypto, TextEncoder, URLSearchParams, cordova: { plugin: { http } },
    document: { body, createElement: () => new Element() },
    navigator: { clipboard: { writeText(t) { copied = t; } } }
  });
  const find = text => body.all().find(n => n.textContent === text);
  const fill = (text, value) => { find(text).children[0].value = value; };
  command.exec();
  fill('Memro API key', 'fake-key');
  fill('host/owner/repo or .memro/project ID', 'bad');
  await find('Connect and recall').click();
  assert.equal(calls.length, 0);
  fill('host/owner/repo or .memro/project ID', 'git@GitHub.com:Org/Repo.git');
  await find('Connect and recall').click();
  await new Promise(resolve => setImmediate(resolve));
  const project = createHash('sha256').update('github.com/org/repo').digest('hex');
  assert.equal(new URL(calls[0].url).searchParams.get('project_id'), project);
  assert.ok(!find('other repo'));
  await find('Copy for chat').click();
  assert.equal(copied, '<b>plain</b>');
  body.all().find(n => n.textContent?.startsWith('New project decision')).children[0].value = 'Use UTC';
  await find('Remember').click();
  assert.equal(calls[1].data.project_id, project);
  assert.equal(calls[1].data.content, 'Use UTC');
  await find('Agents').click();
  fill('Message to codex:123', 'Check UTC');
  await find('Send to codex:123').click();
  assert.equal(calls[3].data.resource, 'inbox/codex:123');
  assert.equal(calls[3].data.ttl_seconds, 7200);
  error = 401;
  await find('Recall').click();
  assert.ok(find('Check your Memro key.'));
  find('Disconnect / switch project').click();
  assert.equal(find('Memro API key').children[0].value, '');
  unload();
  assert.equal(command, null);
});
