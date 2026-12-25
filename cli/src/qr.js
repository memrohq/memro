// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import QRCode from "qrcode-terminal";

function render(url) {
  let output = "";
  QRCode.generate(url, { small: true }, (text) => { output = text; });
  return output;
}

export function deviceApprovalQR(url, { columns = 0, noQR = false, generate = render } = {}) {
  if (noQR) return { url, qr: "", reason: "disabled" };
  const qr = generate(url);
  const width = Math.max(0, ...qr.split("\n").map((line) => line.length));
  if (!columns || width > columns) return { url, qr: "", reason: "narrow" };
  return { url, qr, reason: "" };
}
