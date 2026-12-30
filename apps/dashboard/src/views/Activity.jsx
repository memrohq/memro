// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { Panel, Empty, PageHeader } from "../components/ui";

export default function Activity({ events }) {
  return (
    <div className="space-y-6">
      <PageHeader title="Activity" description="What you did in this browser session. It isn't stored on the server." />
      <Panel title={`${events.length} ${events.length === 1 ? "event" : "events"}`} bodyClass="p-0">
        {events.length === 0 ? (
          <Empty icon="history" title="Nothing yet">Searches, uploads and new memories will show up here.</Empty>
        ) : (
          <ul>
            {events.map((e) => (
              <li key={e.id} className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-4 px-4 sm:px-5 py-4 border-b border-line last:border-0 text-[13px]">
                <div className="flex min-w-0 items-center gap-3 sm:w-[14rem] sm:shrink-0">
                <time dateTime={e.at} className="font-mono text-[12px] text-subtle sm:w-20 sm:shrink-0">
                  {new Date(e.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                </time>
                <span className={`size-1.5 rounded-full shrink-0 ${e.error ? "bg-danger" : "bg-accent"}`} aria-hidden="true" />
                <span className="font-medium min-w-0 break-words">{e.title}</span>
                </div>
                {e.detail && <span className="text-muted min-w-0 break-words sm:flex-1 sm:pl-1">{e.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
