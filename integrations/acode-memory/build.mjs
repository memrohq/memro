// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const shared = read('memory.js');
const server = shared + read('terminal.cjs');
const panel = read('panel.js').replace('/* shared */', () => shared)
  .replace("'__SERVER__'", () => JSON.stringify(server));
const tmp = new URL('index-' + randomUUID() + '.tmp', import.meta.url);
try {
  writeFileSync(tmp, panel, { flag: 'wx' });
  renameSync(tmp, new URL('index.js', import.meta.url));
} finally {
  rmSync(tmp, { force: true });
}
