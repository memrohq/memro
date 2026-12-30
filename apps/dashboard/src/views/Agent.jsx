// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useState } from "react";
import { Panel, Icon, PageHeader, Modal, Field } from "../components/ui";

const Row = ({ label, children }) => (
  <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-1 sm:gap-6 px-5 py-4 border-b border-line last:border-0">
    <span className="text-[13px] text-muted">{label}</span>
    <div className="min-w-0">{children}</div>
  </div>
);

// Deleting needs the account's email typed; the server checks it too.
function DeleteAccount({ email, onDelete }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const matches = !!email && text.trim().toLowerCase() === email.toLowerCase();
  const close = () => { setOpen(false); setText(""); setError(""); };
  const submit = async (e) => {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true); setError("");
    try { await onDelete(text.trim()); } catch (err) { setError(err.message); setBusy(false); }
  };
  return (
    <>
      <button className="btn-danger" onClick={() => setOpen(true)}><Icon name="delete_forever" className="!text-[17px]" /> Delete account</button>
      <Modal open={open} title="Delete your account?" description="This deletes your memories, files, API keys, connected apps and agent activity, and signs out every device. It can't be undone." onClose={close}>
        <form onSubmit={submit} className="space-y-4">
          <Field label={`Type ${email} to confirm`}><input autoFocus className="input" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} /></Field>
          {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={close}>Cancel</button>
            <button type="submit" className="btn-danger" disabled={busy || !matches}>{busy ? "Deleting…" : "Delete permanently"}</button>
          </div>
        </form>
      </Modal>
    </>
  );
}

export default function Agent({ agentId, email, onCopy, onExport, onSignOut, onOpenKeys, onDeleteAccount }) {
  return (
    <div className="space-y-6 max-w-3xl">
      <PageHeader title="Account" description="Your account and the agent that holds its memory." />

      <Panel title="Account" bodyClass="p-0">
        <Row label="Signed in as"><span className="text-[13px]">{email || "—"}</span></Row>
        <Row label="Agent ID">
          <div className="flex items-center gap-2">
            <code className="font-mono text-[12px] bg-panel border border-line rounded-md px-2 py-1.5 truncate flex-1">{agentId || "—"}</code>
            <button className="btn-secondary h-8 px-2.5" onClick={() => onCopy(agentId, "Agent ID")} aria-label="Copy agent ID" disabled={!agentId}>
              <Icon name="content_copy" className="!text-[16px]" />
            </button>
          </div>
          <p className="text-[12px] text-subtle mt-2">Tools authenticate with API keys, not with this ID.</p>
        </Row>
        <Row label="Access">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-muted">Create and revoke the keys your tools use.</p>
            <button className="btn-secondary" onClick={onOpenKeys}><Icon name="vpn_key" className="!text-[17px]" /> API keys</button>
          </div>
        </Row>
      </Panel>

      <Panel title="Data" bodyClass="p-0">
        <Row label="Export">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-muted">Download every memory as JSON, straight from the server.</p>
            <button className="btn-secondary" onClick={onExport} disabled={!agentId}><Icon name="download" className="!text-[17px]" /> Export</button>
          </div>
        </Row>
        <Row label="This browser">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-muted">Sign out of this browser. Your memories stay on the server.</p>
            <button className="btn-danger" onClick={onSignOut}><Icon name="logout" className="!text-[17px]" /> Sign out</button>
          </div>
        </Row>
        <Row label="Delete account">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-muted">Delete your account and everything in it. Export first if you want a copy.</p>
            <DeleteAccount email={email} onDelete={onDeleteAccount} />
          </div>
        </Row>
      </Panel>
    </div>
  );
}
