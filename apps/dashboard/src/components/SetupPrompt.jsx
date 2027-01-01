// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useRef, useState } from "react";
import { connectFlags } from "../lib/api";
import { setupPrompt } from "../lib/setup-prompt";
import { Icon } from "./ui";

export default function SetupPrompt() {
  const [result, setResult] = useState("");
  const preview = useRef(null);
  const field = useRef(null);
  const prompt = setupPrompt(connectFlags());

  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setResult("Copied. Paste it into your coding agent to begin.");
    } catch {
      preview.current.open = true;
      field.current.focus();
      field.current.select();
      setResult("Copy the selected prompt, then paste it into your coding agent.");
    }
  }

  return (
    <div className="min-w-0 text-left">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <div className="flex-1 min-w-[min(100%,14rem)]">
          <p className="text-[14px] font-semibold text-ink">Let your agent guide you</p>
          <p className="text-[13px] text-muted leading-relaxed mt-1">
            Paste this prompt into Claude Code, Codex, Cursor or another coding agent.
            It’ll help you connect, ask what to remember and check that it can recall your answer.
          </p>
        </div>
        <button type="button" className="btn-primary shrink-0" onClick={copy}>
          <Icon name="content_copy" className="!text-[16px]" /> Copy setup prompt
        </button>
      </div>
      <p role="status" className="text-[12.5px] text-ink mt-2 empty:hidden">{result}</p>
      <details ref={preview} className="mt-2 text-[12.5px] text-muted">
        <summary className="cursor-pointer hover:text-ink w-fit">Preview prompt</summary>
        <textarea readOnly ref={field} aria-label="Setup prompt" value={prompt} rows={10}
          className="mt-2 w-full rounded-lg border border-line p-3 bg-panel text-ink leading-relaxed resize-y" />
      </details>
    </div>
  );
}
