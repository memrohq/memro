// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Ranking for the offline memory (#364): BM25 over words, word forms, parts of
// code names and, for scripts written without spaces, pairs of characters.
// Words only: "release day" doesn't find "deploy on Tuesdays". Copied next to
// the hooks with local.js, so it imports nothing.

const K1 = 1.2;
const B = 0.75;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}ー]+/gu;
const STOP = new Set(("a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my "
  + "of on or our should so than that the their them then there these they this those to was we were what when where which who whom "
  + "whose why will with would you your").split(" "));

/** One form for deploy, deploys, deployed and deploying. English only; other words pass through. */
export function stem(word) {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let w = word;
  if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "y";
  else if (/(?:ss|sh|ch|x|zz)es$/.test(w)) w = w.slice(0, -2);
  else if (/[^su]s$/.test(w)) w = w.slice(0, -1);
  const cut = w.replace(/(?:ing|ed)$/, "");
  if (cut !== w && cut.length >= 3 && /[aeiouy]/.test(cut)) w = cut.replace(/([^aeiouylsz])\1$/, "$1");
  if (w.length > 4) w = w.replace(/e$/, "");
  return w.replace(/([^aeiou])y$/, "$1i");
}

/** The terms of a text: words by their stem, cartTotal also as cart and total, and 決済 in pairs. */
export function terms(text, { query = false } = {}) {
  const out = [];
  const plain = String(text).normalize("NFKC").replace(UNSPACED, (run) => {
    const chars = [...run];
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
    if (!query || chars.length === 1) out.push(...chars);
    return " ";
  });
  for (const [word] of plain.matchAll(/[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*/gu)) {
    const parts = word.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").split(/[\s_]+/);
    for (const part of parts.length > 1 ? [word, ...parts] : parts) {
      // Accents are optional when typing: "resume" finds "résumé". Marks of other scripts are letters and stay.
      const t = part.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
      if ([...t].length > 1) out.push(stem(t));
    }
  }
  return out;
}

/** Whether two words differ by one letter added, dropped, changed or swapped with its neighbour. */
function oneTypo(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (x, n) => x.slice(i + n);
  return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, 2) === rest(b, 2));
}

/** How well a stored word stands in for a query word it isn't equal to: its start, or one typo. */
function nearness(q, word) {
  if (q.length < 4 || word.length < 4) return 0;
  if (word.startsWith(q) || q.startsWith(word)) return 0.6;
  return q.length >= 5 && /^\p{L}+$/u.test(q) && oneTypo(q, word) ? 0.5 : 0;
}

/** Rank items by their content. Each result has `similarity`: the share of the
 * query's words found, 0 to 1, which the hooks compare with a threshold. */
export function createSearch() {
  const cache = new Map(); // id -> { content, counts, length }, so a query doesn't read every memory again
  const indexed = (item) => {
    let entry = cache.get(item.id);
    if (entry?.content !== item.content) {
      const all = terms(item.content);
      const counts = new Map();
      for (const t of all) counts.set(t, (counts.get(t) || 0) + 1);
      entry = { content: item.content, counts, length: all.length };
      cache.set(item.id, entry);
    }
    return entry;
  };
  return {
    forget: (id) => cache.delete(id),
    /** Read memories ahead of the first query, a few at a time: the coordinator answers file claims in the same process. */
    async warm(items, step = 50) {
      for (let i = 0; i < items.length; i += step) {
        items.slice(i, i + step).forEach(indexed);
        await new Promise((next) => setImmediate(next));
      }
    },
    rank(items, query) {
      const unique = [...new Set(terms(query, { query: true }))];
      const telling = unique.filter((t) => !STOP.has(t));
      const wanted = telling.length ? telling : unique;
      if (!wanted.length || !items.length) return [];
      const docs = items.map((item) => ({ item, ...indexed(item) }));
      const average = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;
      const found = docs.map(() => ({ score: 0, matched: 0 }));
      const vocabulary = new Set(docs.flatMap((d) => [...d.counts.keys()]));
      for (const q of wanted) {
        // Words close to this one count only when no memory has the word itself.
        const matches = vocabulary.has(q) ? [[q, 1]] : [...vocabulary].map((w) => [w, nearness(q, w)]).filter(([, weight]) => weight);
        if (!matches.length) continue;
        const hits = docs.map((d) => {
          let count = 0, weight = 0;
          for (const [w, near] of matches) {
            const n = d.counts.get(w);
            if (n) { count += n * near; weight = Math.max(weight, near); }
          }
          return { count, weight };
        });
        const having = hits.filter((h) => h.count).length;
        const rarity = Math.log(1 + (docs.length - having + 0.5) / (having + 0.5));
        hits.forEach(({ count, weight }, i) => {
          if (!count) return;
          found[i].score += weight * rarity * (count * (K1 + 1)) / (count + K1 * (1 - B + B * docs[i].length / average));
          found[i].matched += weight;
        });
      }
      return docs.map((d, i) => ({ item: d.item, score: found[i].score, similarity: found[i].matched / wanted.length }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score || String(b.item.created_at).localeCompare(String(a.item.created_at)))
        .map(({ item, similarity }) => ({ ...item, similarity }));
    },
  };
}
