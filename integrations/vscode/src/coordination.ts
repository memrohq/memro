// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { hostname, homedir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const posix = (value: string) => value.split(path.sep).join('/');
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', args, { cwd, timeout: 700, windowsHide: true })).stdout.trim();

export interface Location { resource: string; repo_id: string; checkout: string }
export interface Claim {
  resource: string; session_id?: string; holder_session?: string;
  reason?: string; intent?: string; expires_at?: string; released_at?: string;
  repo_id?: string; machine?: string; holder?: string;
  status?: { task?: string; machine?: string; tool?: string; state?: string };
}

// Keep the wire identity in sync with repoIdentity and locate in cli/src/hook.js.
// Never send a remote URL (which can contain credentials) or an absolute non-Git path.
function identity(remote: string): string {
  try {
    const scp = remote.match(/^[^/@]+@([^:]+):(.+)$/);
    const url = scp ? null : new URL(remote);
    if (url && !['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return '';
    const host = scp ? scp[1] : url!.hostname;
    const repo = (scp ? scp[2] : url!.pathname).replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (!host || !repo.includes('/')) return '';
    return createHash('sha256').update((host + '/' + repo).toLowerCase()).digest('hex');
  } catch { return ''; }
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export async function locateFile(root: string, file: string): Promise<Location | undefined> {
  return (await locateGitFile(root, file))?.location;
}

export async function locateGitFile(root: string, file: string) {
  if (!inside(root, file)) return;
  const parts = path.relative(root, file).split(path.sep);
  if (parts.some(p => p.startsWith('.') || p === 'node_modules')) return;
  try {
    const [workspace, real] = await Promise.all([fs.realpath(root), fs.realpath(file)]);
    if (!inside(workspace, real) || path.relative(workspace, real).split(path.sep)
      .some(p => p.startsWith('.') || p === 'node_modules')) return;
    const dir = path.dirname(real);
    const top = await git(dir, 'rev-parse', '--show-toplevel');
    if (!top || !inside(top, real)) return;
    const remote = await git(top, 'remote', 'get-url', 'origin').catch(() => '');
    if (/[?#]/.test(remote)) return;
    const repo = remote.replace(/\.git$/, '').split(/[/:]/).pop() ||
      path.basename(path.dirname(await git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir')));
    const resource = repo + '/' + posix(path.relative(top, real));
    if (!repo || repo === '.' || repo === '..' || /[\x00-\x1f\x7f]/.test(resource)) return;
    return { workspace, top, location: { resource, checkout: posix(top) + '@' + hostname(), repo_id: identity(remote) } };
  } catch { return; }
}

const sessionOf = (row: Claim) => row.session_id || row.holder_session;
function live(c: Claim, now: number) {
  return c && typeof c.resource === 'string' && !c.released_at &&
    (!c.expires_at || Date.parse(c.expires_at) > now);
}

// Use the same live sessions for the sidebar and the status bar. Neither
// an inbox envelope nor a second hold represents another active agent.
function groupClaims(claims: Claim[], now: number) {
  const groups = new Map<string, Claim[]>();
  for (const row of claims) {
    if (!live(row, now) || row.resource.startsWith('inbox/')) continue;
    const id = sessionOf(row);
    if (typeof id !== 'string' || !id.trim()) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return groups;
}

export function sessionCount(claims: Claim[], now = Date.now()) {
  return groupClaims(claims, now).size;
}

function display(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/memro_sk_[\w-]+/gi, '[redacted]').trim() : '';
}

export function boardSessions(claims: Claim[], now = Date.now()) {
  return Array.from(groupClaims(claims, now), ([id, rows]) => {
    const agent = rows.find(r => r.resource === 'agents/' + id);
    const status = agent?.status;
    const holds = rows.filter(r => r !== agent);
    return {
      id: display(id),
      tool: display(status?.tool) || display(agent?.holder || holds[0]?.holder),
      machine: display(status?.machine || agent?.machine || holds[0]?.machine),
      state: display(status?.state).replace(/_/g, ' '),
      task: display(status?.task) || display(agent?.intent) || display(agent?.reason) ||
        holds.map(r => display(r.intent) || display(r.reason)).find(Boolean) || '',
      resources: [...new Set(holds.map(r => display(r.resource)))],
    };
  });
}

export function holder(claims: Claim[], location: Location, session: string, now = Date.now()) {
  return heldFile(claims, location, session, now)?.warning;
}

export function heldFile(claims: Claim[], location: Location, session: string, now = Date.now()) {
  const current = claims.filter(c => live(c, now) && (!c.repo_id || !location.repo_id || c.repo_id === location.repo_id));
  const row = current.find(c => sessionOf(c) && sessionOf(c) !== session &&
    (location.resource === c.resource || location.resource.startsWith(c.resource + '/')));
  if (!row) return;
  const who = sessionOf(row);
  const agent = current.find(c => c.resource === 'agents/' + who);
  const machine = agent?.status?.machine || row.machine;
  const task = agent?.status?.task || row.reason || row.intent || '';
  const warning = ('Held by ' + who + (machine ? ' on ' + machine : '') + (task ? ' — ' + task : ''))
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/memro_sk_[\w-]+/gi, '[redacted]').slice(0, 250);
  // A claim is agent-provided. Only address an individual session, never a
  // broadcast, inbox path, or name with hidden characters.
  const recipient = typeof who === 'string' && /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+$/.test(who) && who.length <= 200 ? who : undefined;
  return { warning, recipient };
}

export interface Backend {
  active(): Promise<Claim[]>;
  boardUrl?(project: string): Promise<string>;
  message(to: string, from: string, text: string): Promise<void>;
  recall(resource: string, project: string): Promise<unknown>;
  claim(file: Location, session: string): Promise<(() => Promise<void>) | undefined>;
}

// Prove the local process knows the token before sending it a bearer header.
// A configured but unreachable coordinator must not redirect offline edits to cloud.
export async function localBackend(home = process.env.MEMRO_HOME || homedir()): Promise<Backend | undefined> {
  let settings;
  try { settings = JSON.parse(await fs.readFile(path.join(home, '.memro', 'local.json'), 'utf8')); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
  if (settings.enabled === false) return;
  if (settings.enabled !== true) throw Error('Invalid local coordinator settings.');
  const { port, token } = settings;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) throw Error('Local coordinator unavailable.');
  const base = 'http://127.0.0.1:' + port;
  const verify = async () => {
    const nonce = randomBytes(16).toString('hex');
    const probe = await fetch(base + '/health?nonce=' + nonce, { redirect: 'error', signal: AbortSignal.timeout(400) });
    const proof = createHmac('sha256', token).update(nonce).digest('hex');
    if (!probe.ok || (await probe.json() as { proof?: string }).proof !== proof) throw Error('Unverified coordinator.');
  };
  const request = async (route: string, body?: object) => {
    // The first loopback probe can time out while the coordinator is busy.
    // Retry only that unauthenticated read with a fresh challenge. A write
    // may already be durable even when its response never arrives.
    try { await verify(); }
    catch (err) {
      if (!(err instanceof Error) || err.name !== 'TimeoutError') throw err;
      await verify();
    }
    const res = await fetch(base + route, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(800),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw Error('Coordinator unavailable.');
    return await res.json() as { claims?: Claim[]; granted?: boolean; lease_id?: string; results?: unknown; id?: string; ticket?: string };
  };
  return {
    async active() {
      const { claims } = await request('/coordination/active');
      if (!Array.isArray(claims)) throw Error('Invalid active work response.');
      return claims;
    },
    async boardUrl(project) {
      const { ticket } = await request('/dashboard/ticket', { project_id: project });
      if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket) || ticket === token) {
        throw Error('Invalid board ticket.');
      }
      return base + '/dashboard#' + ticket;
    },
    async message(to, from, text) {
      const queued = await request('/coordination/intent', {
        resource: 'inbox/' + to, session_id: from, intent: text, ttl_seconds: 7200,
      });
      if (!queued.id) throw Error('Message not confirmed.');
    },
    async recall(resource, project) {
      if (!project) return [];
      const params = new URLSearchParams({ query: resource, project_id: project, mode: 'keyword', limit: '10' });
      return (await request('/search?' + params)).results;
    },
    async claim(file, session) {
      const result = await request('/coordination/claim', { resource: file.resource, repo_id: file.repo_id,
        session_id: session, intent: 'Editing in VS Code [' + file.checkout + ']', ttl_seconds: 90 });
      if (!result.granted || !result.lease_id) return;
      return async () => { await request('/coordination/release', { lease_id: result.lease_id, status: 'completed' }); };
    },
  };
}

// Serialize writes per document. A save arriving during an in-flight claim
// queues its release, and a later edit cannot race that release.
export class EditorHolds {
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly held = new Map<string, () => Promise<void>>();
  private readonly idle = new Map<string, NodeJS.Timeout>();
  private readonly nextTry = new Map<string, { at: number }>();
  constructor(private readonly acquire: (file: string) => ReturnType<Backend['claim']>) {}
  private run(file: string, fn: () => Promise<void>) {
    const work = (this.tasks.get(file) || Promise.resolve()).then(fn).catch(() => undefined);
    this.tasks.set(file, work);
    return work.finally(() => { if (this.tasks.get(file) === work) this.tasks.delete(file); });
  }
  edit(file: string) {
    clearTimeout(this.idle.get(file));
    this.idle.set(file, setTimeout(() => void this.finish(file), 60000));
    if ((this.nextTry.get(file)?.at || 0) > Date.now()) return;
    const attempt = { at: Infinity };
    this.nextTry.set(file, attempt);
    return this.run(file, async () => {
      let release;
      try {
        release = await this.acquire(file);
        if (release) this.held.set(file, release);
      } finally {
        // A later edit after a save will have its own attempt object.
        attempt.at = Date.now() + (release ? 25000 : 3000);
      }
    });
  }
  finish(file: string) {
    if (!this.idle.has(file)) return;
    clearTimeout(this.idle.get(file));
    this.idle.delete(file);
    this.nextTry.delete(file);
    return this.run(file, async () => {
      const release = this.held.get(file);
      this.held.delete(file);
      if (release) await release();
    });
  }
  clear() { return Promise.all([...this.idle.keys()].map(file => this.finish(file))); }
}
