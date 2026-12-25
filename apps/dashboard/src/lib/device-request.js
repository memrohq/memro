// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

export function deviceOperatingSystem(info = {}) {
  const source = `${info.client_name || ""} ${info.request_user_agent || ""}`.toLowerCase();
  if (/iphone|ipad|ios/.test(source)) return "iOS";
  if (/android/.test(source)) return "Android";
  if (/windows/.test(source)) return "Windows";
  if (/macos|mac os|darwin|macintosh/.test(source)) return "macOS";
  if (/linux/.test(source)) return "Linux";
  return "Unknown";
}

export function deviceRequestDetails(info = {}) {
  return [
    { label: "Device", value: info.client_name || "Memro CLI" },
    { label: "Operating system", value: deviceOperatingSystem(info) },
    { label: "Request IP", value: info.request_ip || "Unavailable" },
    { label: "Started", value: info.created_at || "Just now" },
  ];
}
