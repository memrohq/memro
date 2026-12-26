// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { readFileSync, writeFileSync } from 'node:fs';
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const shared = read('memory.js');
const server = shared + read('terminal.cjs');
const panel = read('panel.js').replace('/* shared */', () => shared)
  .replace("'__SERVER__'", () => JSON.stringify(server));
writeFileSync(new URL('index.js', import.meta.url), panel);
