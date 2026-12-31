// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


// One instance per request. Only expose a bounded in-memory stdin/stdout.
// There is no WASI environment, filesystem, clock, random source or socket.
const MemroLocalSearch = (() => {
  const terms = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  function fallback(query, notes) {
    const wanted = terms(query);
    return notes.map((text,i) => {
      const set = terms(text);
      let n = 0;
      for (const word of wanted) if (set.has(word)) n++;
      return {i,n};
    }).filter(r=>r.n).sort((a,b)=>b.n-a.n || a.i-b.i).slice(0,10).map(r=>r.i);
  }

  function run(module, query, notes) {
    const input = new TextEncoder().encode(JSON.stringify({query,notes}));
    if (input.length > 8388608) throw Error("Input too large");
    let offset = 0, output = "", instance;
    function transfer(fd, ptr, count, result, read) {
      if (read ? fd !== 0 : fd !== 1) return 8;
      const view = new DataView(instance.exports.memory.buffer);
      let size = 0;
      for (let i=0;i<count;i++,ptr+=8) {
        const start = view.getUint32(ptr,true), length = view.getUint32(ptr+4,true);
        const bytes = new Uint8Array(view.buffer,start,length);
        if (read) {
          const n = Math.min(length,input.length-offset);
          bytes.set(input.subarray(offset,offset+n));
          offset += n;
          size += n;
          if (n < length) break;
        } else {
          if (length + output.length > 4096) throw Error("Output too large");
          output += new TextDecoder().decode(bytes);
          size += length;
        }
      }
      view.setUint32(result,size,true);
      return 0;
    }
    const done = {};
    instance = new WebAssembly.Instance(module,{wasi_snapshot_preview1:{
      fd_read:(...args)=>transfer(...args,true),
      fd_write:(...args)=>transfer(...args,false),
      proc_exit(code){ if (code) throw Error("Search failed"); throw done; },
    }});
    try { instance.exports._start(); } catch(e) { if(e !== done) throw e; }
    const ids = JSON.parse(output);
    if (!Array.isArray(ids) || ids.length>10 || new Set(ids).size!==ids.length ||
        !ids.every(i=>Number.isSafeInteger(i) && i>=0 && i<notes.length)) throw Error("Invalid ranking");
    return ids;
  }

  function search(bytes,query,notes) {
    if (bytes) {
      try {
        return {engine:"WebAssembly",ids:run(new WebAssembly.Module(bytes),query,notes)};
      } catch { /* preserve local search if the experimental module fails */ }
    }
    return {engine:"JavaScript",ids:fallback(query,notes)};
  }
  return {search,run,fallback};
})();
if (typeof module === "object") module.exports = MemroLocalSearch;
