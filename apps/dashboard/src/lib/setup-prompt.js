// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Keep this text independent of account, pairing, and memory data. The only
// variations are the dashboard's fixed, public environment flags.
export function setupPrompt(flags = "") {
  if (!["", " --staging", " --local"].includes(flags)) throw Error("Unknown Memro environment.");
  const target = flags === " --local" ? "my local Memro server" : flags === " --staging" ? "Memro staging" : "my Memro Cloud account";
  return `Help me connect this coding tool to ${target} and save my first useful memory.

1. Check whether Memro is already connected to the right account in this tool. Reuse a working connection. Ask before changing an existing setup, importing local memories or sharing anything with a team.
2. If setup is needed, guide me through npx memro-cli@latest connect${flags} in my terminal.${flags ? "" : " Choose Memro Cloud and only this tool."} Let me sign in and approve access in my browser. Never ask me to paste credentials, keys or codes into chat. If a restart is needed, tell me how to resume.
3. Ask me for one non-sensitive preference or project fact worth remembering. Wait for my answer. Use Memro to save just that answer, then look it up with a separate recall and show me the matching result.
4. If you cannot access Memro or verify the result, tell me which step failed and what to do next. Do not create a sample memory or claim success without a match.`;
}
