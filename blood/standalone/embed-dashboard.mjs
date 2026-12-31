// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

// Regenerate the compiled-in page from the shared CLI source. The deployed
// binary never opens a file from the workspace or executes a build tool.
const input=process.argv[2] || new URL("../../cli/src/dashboard.html",import.meta.url);
const page=readFileSync(input,"utf8").replaceAll("\r\n","\n");
function hash(tag) {
  const parts=page.split("<"+tag+">");
  if (parts.length!==2) throw Error("Expected one inline "+tag);
  const text=parts[1].split("</"+tag+">")[0];
  return "'sha256-"+createHash("sha256").update(text).digest("base64")+"'";
}
const csp=["default-src 'none'","base-uri 'none'","frame-ancestors 'none'","form-action 'none'",
  "connect-src 'self'","img-src data:","style-src "+hash("style"),"script-src "+hash("script")].join("; ");
const lines=page.split("\n").map(line=>"        "+JSON.stringify(line).replaceAll("$",()=>"$$")+",").join("\n");
const header=readFileSync(new URL(import.meta.url),"utf8").split("\n").slice(0,2).join("\n");
writeFileSync(new URL("../coordinator/dashboard_page.blood",import.meta.url),header+"\n\nnamespace coordinator\n\n"+
  "// Generated from cli/src/dashboard.html by blood/standalone/embed-dashboard.mjs.\n"+
  "priv fn dashboard_policy() -> str { "+JSON.stringify(csp)+" }\n\n"+
  "priv fn dashboard_page() -> str {\n    let lines: Vec<str> = [\n"+lines+"\n    ]\n    std.text.join(lines, \"\\n\")\n}\n");
