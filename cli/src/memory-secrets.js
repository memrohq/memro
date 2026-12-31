// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// The opt-in marker belongs to the local profile, outside the checkout.
// Only ENOENT disables scanning. Permission errors must not allow a write.
import fs from "node:fs";
import path from "node:path";

const privateKey = /-----begin (?:(?:rsa|ec|dsa|openssh|encrypted|pgp) )?private key/i;
const token = /(?:^|[^a-z0-9])(?:(?:sk-|memro_sk_|gh[pousr]_|github_pat_|glpat-|xox[bp]-|sk_live_|bearer[\t\n\v\f\r ]+)[a-z0-9_.+\/~-]{12}|(?:akia|asia)[a-z0-9_.+\/~-]{16})/i;
const assignment = /(?:api[_-]?key|token|password|passwd|secret)["']?[\t\n\v\f\r ]*[:=][\t\n\v\f\r ]*["']?[a-z0-9_.+\/~-]{8}/i;

export function hasSecret(text) {
  return privateKey.test(text) || token.test(text) || assignment.test(text);
}

export function blocksSecret(file, note) {
  if (!fs.statSync(path.join(path.dirname(file), "scan-secrets"), { throwIfNoEntry: false })) return false;
  return ["content", "project_id", "saved_by", "memory_type"].some(k => hasSecret(note[k] || ""));
}
