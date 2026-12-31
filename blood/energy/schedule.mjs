// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


export function schedule(engine) {
  const blocks=["node","blood","blood","node"];
  if (!engine) return blocks;
  if (!blocks.includes(engine)) throw Error("LOAD_ENGINE must be node or blood");
  return blocks.filter(name=>name===engine);
}
