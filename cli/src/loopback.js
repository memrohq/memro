// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import http from "node:http";

// A stale port can point to an unrelated listener. Bound both fixed-length
// and streamed replies before parsing. Health is checked before authentication.
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

// Offline hooks exit after one event. Use the small HTTP client for their
// loopback JSON calls, without starting the web fetch stack on every edit.
// Never follow redirects, honor a proxy or send the token off this machine.
export function loopback(url, { method = "GET", headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
        parsed.username || parsed.password || !parsed.port) throw Error("Invalid local coordinator");
    const req = http.request({
      hostname: "127.0.0.1", port: parsed.port, path: parsed.pathname + parsed.search,
      method, signal, agent: false,
      headers: body == null ? headers : { ...headers, "Content-Length": Buffer.byteLength(body) },
    }, res => {
      const status = res.statusCode;
      const chunks = [];
      let bytes = 0;
      res.on("error", reject);
      const tooLarge = () => {
        reject(Error("Local coordinator response too large"));
        res.destroy();
      };
      if (Number(res.headers["content-length"]) > MAX_REPLY_BYTES) return tooLarge();
      res.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > MAX_REPLY_BYTES) return tooLarge();
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (!res.complete || (status >= 300 && status < 400)) return reject(Error("Invalid local response"));
        resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
