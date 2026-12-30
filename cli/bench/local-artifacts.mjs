// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Small, synthetic keyword retrieval comparison. No model, network or user history.
// Run from cli/ with node bench/local-artifacts.mjs [older-cli/src/local-search.js].
import { pathToFileURL } from "node:url";
import { createSearch } from "../src/local-search.js";

const now = new Date('2026-12-30T12:00:00').getTime();
const notes = [
  ['social', 29, 'The 500 videos for X and Reels were exported to ~/studio/social/dist/ with a copy for each platform.'],
  ['launch', 23, 'Launch videos for X and Reels are in the launch folder.'],
  ['policy', 22, 'Videos must use the approved folder structure for export.'],
  ['codec', 30, 'Videos for X and Reels use the h264 codec.'],
  ['plan', 27, 'Plan to create 500 videos for the Reels campaign.'],
  ['draft', 30, 'New video drafts are in ~/studio/drafts/ while the team reviews them.'],
  ['invoices', 29, 'Final invoice exports are in /var/finance/reports/.'],
  ['rules', 30, 'Every invoice export needs an owner.'],
  ['docs', 28, 'For invoice exports use the finance folder.'],
  ['brand', 21, 'Brand assets are in C:\\studio\\logos.'],
  ['colors', 29, 'Brand assets should use dark colors.'],
  ['deploy', 28, 'We deploy on Tuesdays.'],
  ['limit', 30, 'The export limit is 500 videos.'],
  ['check', 28, 'Codec selection lives in src/today/folder/codec.js.'],
].map(([id, day, content]) => ({
  id, content, project_id: "demo", created_at: new Date(`2026-12-${day}T11:30:00`).toISOString(),
}));
const prompts = [
  ['social', 'which folder has the 500 videos for X and Reels we created yesterday?'],
  ['social', 'where are the videos for X and Reels?'],
  ['social', 'videos yesterday'],
  ['invoices', 'which folder has yesterday’s invoice exports?'],
  ['invoices', 'where are the invoice exports stored?'],
  ['brand', 'brand assets directory'],
  ['colors', 'brand assets yesterday'],
  ['deploy', 'when do we deploy?'],
  ['codec', 'videos for X and Reels today'],
  ['check', 'src/today/folder/codec.js'],
  ['limit', 'video export limit'],
  ['rules', 'invoice owner'],
];

function measure(label, search) {
  const ranks = prompts.map(([id, query]) => {
    const hits = search.rank(notes, query, { project: "demo", now });
    return hits.findIndex(m => m.id === id) + 1;
  });
  const hits = k => ranks.filter(rank => rank > 0 && rank <= k).length;
  console.log(label, { queries: prompts.length, top1: hits(1), top3: hits(3), ranks });
}

if (process.argv[2]) {
  const baseline = await import(pathToFileURL(process.argv[2]));
  measure("baseline", baseline.createSearch());
}
measure("current", createSearch());
