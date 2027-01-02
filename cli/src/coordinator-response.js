// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
// The coordinator can commit after the caller stops waiting. Never turn
// uncertainty into a fresh mutation or a write to another coordinator.
export class CoordinatorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = 503;
  }
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function pendingOperation(route, body) {
  let message;
  if (route === "/memory") {
    const id = body?.save_id;
    message = "Could not confirm the save. It may have completed. " +
      (typeof id === "string" && uuid.test(id)
        ? "Retry only the identical save with the original save_id " + id + "."
        : `Check ${cliCommand()} recall before retrying. Do not repeat the save automatically.`);
  } else if (route === "/coordination/intent") {
    message = "The message may have been queued. Check delivery before sending again.";
  } else {
    message = "The change may have completed. Check the current holder and lease before retrying.";
    const lease = body?.lease_id;
    if (typeof lease === "string" && uuid.test(lease)) message += " Original lease_id " + lease + ".";
  }
  return new CoordinatorError("outcome_unknown", message);
}

// Trust only a definite rejection. Never print response text or identifiers
// supplied by the listener. A stale profile can point at another program.
export async function coordinatorFetch(url, options, route, body, send = fetch) {
  const write = options.method === "POST" && route !== "/search" && route !== "/context";
  let res;
  try {
    res = await send(url, { ...options, redirect: "error" });
  } catch (error) {
    if (write) throw pendingOperation(route, body);
    throw error;
  }
  if (res.status !== 503) {
    if (write && res.status >= 500) throw pendingOperation(route, body);
    return res;
  }
  const detail = await res.json().catch(() => null);
  if (detail?.code === "queue_full" && detail.accepted === false) {
    throw new CoordinatorError("queue_full", "The local coordinator is busy. The request was not accepted. Wait at least a second before trying again.");
  }
  if (detail?.code === "sqlite_required") {
    throw new CoordinatorError("sqlite_required", `Your offline notes need Node 22.13 or newer with node:sqlite enabled. After updating, run ${cliCommand()} local off and ${cliCommand()} local on when agents are idle.`);
  }
  if (write) throw pendingOperation(route, body);
  throw new CoordinatorError("unavailable", "Local data is temporarily unavailable. Try again shortly.");
}

// An HTTP success alone does not establish that the mutation completed.
export function checkReceipt(route, body, data) {
  const valid = route === "/memory" ? typeof data?.id === "string" && data.id.trim()
    : route === "/coordination/claim" ? typeof data?.granted === "boolean"
    : route === "/coordination/release" ? data?.released === true
    : route === "/coordination/handoff" ? data?.handed_off === true
    : true;
  if (!valid) throw pendingOperation(route, body);
  return data;
}
