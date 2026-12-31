// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { promises as fs, constants } from 'node:fs';
import * as path from 'node:path';
import { Backend, heldFile, locateGitFile, Location } from './coordination.js';

// The user may spend time composing a message. Recheck the original backend
// and recipient instead of routing their text to a new owner after a refresh.
export async function messageHolder(target: Backend, file: Location, sender: string, recipient: string,
  message: string, allowed: () => boolean) {
  const text = message.trim();
  if (!text || text.length > 2000 || !allowed()) return false;
  const live = heldFile(await target.active(), file, sender);
  if (!allowed() || !live?.recipient || live.recipient !== recipient) return false;
  await target.message(recipient, sender, text);
  return true;
}

// Read only small, regular files inside the trusted checkout. A malformed
// marker must never broaden a query to the entire account.
async function metadata(top: string, name: string, limit: number) {
  const dir = path.join(top, '.memro');
  const file = path.join(dir, name);
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > limit || stat.nlink !== 1) return;
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const buf = Buffer.alloc(limit + 1);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      if (bytesRead <= limit) return buf.toString('utf8', 0, bytesRead);
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
  }
}

function projectId(marker: string | undefined, location: Location) {
  const project = marker === '' ? location.repo_id : marker?.trim();
  return project && !/^memro_sk_/i.test(project) && /^[a-zA-Z0-9_.:-]{1,200}$/.test(project) ? project : '';
}

// Match file recall's read-only scope. Never create a marker or follow one
// outside the trusted workspace just to open the local board.
export async function boardProject(root: string, file: string) {
  const located = await locateGitFile(root, file);
  if (!located) return '';
  const { workspace, top, location } = located;
  const rel = path.relative(workspace, top);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '';
  return projectId(await metadata(top, 'project', 256), location);
}

function mentions(resource: string) {
  const literal = (s: string) => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
  const relative = resource.slice(resource.indexOf('/') + 1);
  const re = new RegExp('(?:^|[^\\w./\\\\-])(?:\\./)?(?:' + literal(resource) + '|' + literal(relative) +
    ')(?![\\w/\\\\-]|\\.[\\w.-])', 'i');
  return (text: string) => re.test(text.replace(/\\/g, '/'));
}

function display(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/memro_sk_[\w-]+/gi, '[redacted]').trim().slice(0, 400);
}

export async function fileContext(root: string, file: string, backend: () => Promise<Backend>, allowed: () => boolean) {
  if (!allowed()) return [];
  const located = await locateGitFile(root, file);
  if (!located || !allowed()) return [];
  const { top, workspace, location } = located;
  const rel = path.relative(workspace, top);
  // Opening a subdirectory does not grant access to metadata above it.
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return [];
  const [marker, rules] = await Promise.all([metadata(top, 'project', 256), metadata(top, 'rules.md', 65536)]);
  const about = mentions(location.resource);
  const lines = new Set<string>();
  for (const rule of (rules || '').split('\n')) {
    if (rule.startsWith('- ') && about(rule)) lines.add('Rule · ' + display(rule.slice(2)));
    if (lines.size >= 3) break;
  }
  const project = projectId(marker, location);
  if (!project || !allowed()) return [...lines];
  try {
    const target = await backend();
    if (!allowed()) return [];
    const rows = await target.recall(location.resource, project);
    if (Array.isArray(rows)) for (const m of rows) {
      if (!m || typeof m.content !== 'string' || (m.project_id && m.project_id !== project) ||
          m.is_superseded || m.superseded_by || m.replaced_by || m.inactive_reason ||
          ['planned', 'cancelled'].includes(m.fact_status) || Date.parse(m.valid_from) > Date.now() ||
          Date.parse(m.valid_until) <= Date.now() || !about(m.content)) continue;
      lines.add('Memory · ' + display(m.content));
      if (lines.size >= 6) break;
    }
  } catch { /* Local rules still apply when recall is unavailable. */ }
  return allowed() ? [...lines] : [];
}
