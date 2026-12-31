// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import fs from "node:fs";
import {fileURLToPath} from "node:url";
const here = name=>fileURLToPath(new URL(name,import.meta.url));
const wasm = fs.readFileSync(here("search.wasm"));
const js = fs.readFileSync(here("../../integrations/vscode/resources/wasm-host.js"),"utf8");
const template = fs.readFileSync(here("demo.template.html"),"utf8");
fs.writeFileSync(here("demo.html"),template.replace("/* HOST */",()=>js).replace("WASM_BASE64",wasm.toString("base64")));
fs.writeFileSync(here("../../integrations/vscode/resources/search.wasm"),wasm);
