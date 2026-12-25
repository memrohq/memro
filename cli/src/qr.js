// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

async function render(url, loadQRCode) {
  const { default: QRCode } = await loadQRCode();
  let output = "";
  QRCode.generate(url, { small: true }, (text) => { output = text; });
  return output;
}

export async function deviceApprovalQR(url, { columns = 0, noQR = false, loadQRCode = () => import("qrcode-terminal") } = {}) {
  if (noQR) return { url, qr: "", reason: "disabled" };
  let qr;
  try {
    qr = await render(url, loadQRCode);
  } catch {
    return { url, qr: "", reason: "unavailable" };
  }
  const width = Math.max(0, ...qr.split("\n").map((line) => line.length));
  if (!columns || width > columns) return { url, qr: "", reason: "narrow" };
  return { url, qr, reason: "" };
}
