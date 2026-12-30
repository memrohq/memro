// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useState } from "react";
import { Panel, Icon, Modal, Field, Empty, timeAgo, PageHeader, Skeleton } from "../components/ui";
import { api } from "../lib/api";

export default function Keys({ apiBase, auth, onCopy, notify }) {
  const [keys, setKeys] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const [busy, setBusy] = useState(false);
  // Teams a key can act in (ADR 0045): organisations where the person's role uses memory.
  const [teams, setTeams] = useState([]);
  const [teamId, setTeamId] = useState("");

  useEffect(() => {
    api(apiBase, "/orgs", { auth }).then((list) => setTeams((list || []).filter((o) => o.role !== "billing"))).catch(() => setTeams([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase, auth.sessionToken]);
  const teamName = (id) => teams.find((t) => t.tenant_id === id)?.name || "a team";

  const load = useCallback(async () => {
    try {
      setKeys(await api(apiBase, "/api-keys", { auth }));
    } catch (err) {
      notify("Couldn't load API keys", err.message, true);
      setKeys([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase, auth.sessionToken]);

  useEffect(() => { load(); }, [load]);

  const create = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api(apiBase, "/api-keys", { method: "POST", auth, json: { name: name.trim(), ...(teamId ? { team_id: teamId } : {}) } });
      setCreated(res);
      setName("");
      setTeamId("");
      setCreateOpen(false);
      load();
    } catch (err) {
      notify("Couldn't create key", err.message, true);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    try {
      await api(apiBase, `/api-keys/${revoking.id}`, { method: "DELETE", auth });
      notify("Key revoked", revoking.name);
      setRevoking(null);
      load();
    } catch (err) {
      notify("Couldn't revoke key", err.message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <PageHeader title="API keys" description="Connect your tools and agents to your Memro account. Run npx memro-cli connect to create a key automatically.">
        <button className="btn-primary" onClick={() => setCreateOpen(true)}><Icon name="add" className="!text-[18px]" /> New key</button>
      </PageHeader>

      {created && (
        <div className="card p-5 border-ok/40">
          <p className="text-[14px] font-medium">Copy your new key now</p>
          <p className="text-[13px] text-muted mt-1">You won't be able to see it again. Store it like a password.</p>
          <div className="flex items-center gap-2 mt-3 min-w-0">
            <code className="font-mono text-[12px] bg-panel border border-line rounded-md px-2 py-1.5 break-all min-w-0 flex-1">{created.key}</code>
            <button className="btn-secondary h-8 px-2.5" onClick={() => onCopy(created.key, "API key")} aria-label="Copy key">
              <Icon name="content_copy" className="!text-[16px]" />
            </button>
          </div>
          <button className="btn-ghost mt-3 -ml-2" onClick={() => setCreated(null)}>I've saved it</button>
        </div>
      )}

      <Panel title={`Active keys${keys ? ` · ${keys.length}` : ""}`} bodyClass="p-0">
        {keys === null ? (
          <div className="p-5 space-y-3"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/3" /></div>
        ) : keys.length === 0 ? (
          <Empty icon="key" title="No API keys yet">Run npx memro-cli connect, or create a key to connect a tool.</Empty>
        ) : (
          <ul>
            {keys.map((k) => (
              <li key={k.id} className="flex items-start gap-3 sm:gap-4 px-4 sm:px-5 py-4 border-b border-line last:border-0">
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium break-words">
                    {k.name}
                    {k.team_id && <span className="inline-block ml-2 mt-1 text-[11px] font-normal text-muted border border-line rounded px-1.5 py-0.5">{teamName(k.team_id)} team</span>}
                  </p>
                  {!k.team_id && teams.length > 0 && k.name?.startsWith("Memro CLI (") && (
                    <p className="text-[12px] text-muted">This machine uses a personal key. Run <code>npx memro-cli connect</code> on it and pick your team to join its board.</p>
                  )}
                  <p className="text-[11.5px] leading-5 text-subtle font-mono mt-1 break-words">{k.prefix}… · created {timeAgo(k.created_at)} · {k.last_used_at ? `used ${timeAgo(k.last_used_at)}` : "never used"}</p>
                </div>
                <button className="btn-ghost text-danger shrink-0" onClick={() => setRevoking(k)}>Revoke</button>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Modal open={createOpen} title="New API key" onClose={() => setCreateOpen(false)}>
        <form onSubmit={create} className="space-y-4">
          <Field label="Name" hint="So you can recognise it later, e.g. “Work laptop” or “CI”.">
            <input autoFocus className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Work laptop" />
          </Field>
          {teams.length > 0 && (
            <Field label="Use for" hint="A team key shares what your organisation's sharing policy covers, and your agents coordinate with your teammates'. Personal preferences always stay yours.">
              <select className="input" value={teamId} onChange={(e) => setTeamId(e.target.value)}>
                <option value="">Personal (just you)</option>
                {teams.map((t) => <option key={t.tenant_id} value={t.tenant_id}>{t.name} team</option>)}
              </select>
            </Field>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button className="btn-primary" disabled={busy}>{busy ? "Creating…" : "Create key"}</button>
          </div>
        </form>
      </Modal>

      <Modal open={!!revoking} title="Revoke key?" onClose={() => setRevoking(null)}>
        <p className="text-[13px] text-muted">Tools using <span className="text-ink font-medium">{revoking?.name}</span> will stop working immediately. This can't be undone.</p>
        <div className="flex justify-end gap-2 mt-5">
          <button className="btn-ghost" onClick={() => setRevoking(null)}>Cancel</button>
          <button className="btn-danger" onClick={revoke} disabled={busy}>{busy ? "Revoking…" : "Revoke"}</button>
        </div>
      </Modal>
    </div>
  );
}
