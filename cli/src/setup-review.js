// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// This step only describes the pending choices. Do not read credentials,
// start services or download a model until the user confirms.
export function features(selected) {
  const has = name => selected.some(item => item.value === name);
  const coordination = has("coordination"), messages = has("messages");
  return {
    memory: has("memory"), hooks: coordination || messages,
    hookMode: !coordination && messages ? "messages" : coordination && !messages ? "coordination" : "both",
  };
}

export function setupReview({ opts, setup, targets, localServer, scope }) {
  const local = opts.offline || localServer;
  const enabled = [
    opts.memory && "Memory",
    opts.hooks && opts.hookMode !== "messages" && "Coordination",
    opts.hooks && opts.hookMode !== "coordination" && "Messages",
  ].filter(Boolean);
  const destination = localServer || setup?.storage === "docker" ? "Local server"
    : local ? "This computer" : "Memro Cloud";
  const lines = [
    destination + " · " + (scope === "project" ? "This project" : "All projects"),
    enabled.join(" · "),
    targets.map(c => c.name).join(", "),
  ];
  if (opts.memory) {
    if (setup) lines.push("Search · " + setup.embeddings, setup.disclosure);
    else if (!local) lines.push("Memories and queries go to Memro Cloud. Connecting can move existing offline memories into the account.");
    else if (!localServer) lines.push("Keyword search on this computer. No model download.");
    else lines.push("This local server keeps its existing search settings.");
  }
  if (opts.hooks) lines.push(local ? "Agent activity stays on this computer."
    : opts.hookMode === "messages" ? "Messages come from your Memro account."
    : "Agent status and file claims go to your Memro account.");
  if (opts.memory && opts.importRules) lines.push("Import eligible project rules from AGENTS.md and CLAUDE.md.");
  lines.push("Run npx memro-cli connect again to change setup.");
  return lines;
}

// Hand off to the existing isolated tour. Finishing setup does not depend
// on finishing practice or on a successful demo.
export async function practiceHandoff(start, out, runTour = async () => (await import("./tour.js")).tour()) {
  if (start) {
    try { await runTour(); return; }
    catch { out.warn("Setup finished. The practice workspace could not complete the handoff."); }
  }
  out.line("Try a one-minute handoff in a private workspace.");
  out.command("npx memro-cli tour");
}
