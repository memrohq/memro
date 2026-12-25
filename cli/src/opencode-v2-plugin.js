// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Discovered as an OpenCode V2 plugin directory. V1 loads ../memro.js.
import { MemroPlugin } from "../memro.js";

export default {
  id: "co.memro.coordination",
  async setup(ctx) {
    const directory = ctx.location.directory;
    await ctx.session.hook("prompt", async (event) => {
      const text = await MemroPlugin.submit(directory, event.sessionID, event.prompt.text);
      if (text) event.prompt.text = [event.prompt.text, text].filter(Boolean).join("\n\n");
    });
    await ctx.tool.hook("execute.before", (event) =>
      MemroPlugin.beforeTool(directory, event.sessionID, event.tool, event.input));

    await ctx.tool.hook("execute.after", (event) =>
      MemroPlugin.afterTool(directory, event.sessionID, event.tool, event.input, event.result, event.error));

    const controller = new AbortController();
    const types = ["session.created", "session.idle", "session.deleted"];
    void (async () => {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        await MemroPlugin.lifecycleEvent(directory, event.type, event.data);
      }
    })().catch(() => {});
    return () => controller.abort();
  },
};
