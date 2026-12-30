// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Shared by the WebView and the Node stdio server. No imports or network.
function memoryTools() {
  const valid = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(name);
  const normalize = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
  function note(content) {
    if (typeof content !== 'string' || !content.trim() || content.length > 4000)
      throw Error('Enter a note of 1 to 4,000 characters.');
    return { content: content.trim(), created_at: new Date().toISOString() };
  }
  function search(items, query = '') {
    if (typeof query !== 'string' || query.length > 500) throw Error('Use a shorter search.');
    const phrase = normalize(query);
    const terms = [...new Set(phrase.split(/[^\p{L}\p{M}\p{N}_]+/u).filter(Boolean))].slice(0, 20);
    return items.map(item => {
      const text = normalize(item.content);
      const score = (text.includes(phrase) ? 25 : 0) + terms.filter(t => text.includes(t)).length;
      return { item, score };
    }).filter(hit => hit.score).sort((a, b) => b.score - a.score ||
      b.item.created_at.localeCompare(a.item.created_at)).slice(0, 8).map(hit => hit.item);
  }
  return { valid, normalize, note, search };
}
