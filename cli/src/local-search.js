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
function nearness(q, word, allowTypo) {
  if (q.length < 4 || word.length < 4) return 0;
  if (word.startsWith(q) || q.startsWith(word)) return 0.6;
  return allowTypo && oneTypo(q, word) ? 0.5 : 0;
}

const CORRECTION = /^(?:replaces|supersedes) ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):\s+(?=\S)/i;

// Only explicit replacement evidence can hide a fact. A correction in a
// different project or an inactive record must not suppress a visible note.
function currentItems(items, project, now) {
  const replaced = new Map();
  const visible = items.filter((m) => {
    if (project && m.project_id && m.project_id !== project) return false;
    if (m.is_superseded || m.superseded_by || m.replaced_by || m.inactive_reason ||
        m.fact_status === "planned" || m.fact_status === "cancelled" ||
        (m.valid_from && Date.parse(m.valid_from) > now) || (m.valid_until && Date.parse(m.valid_until) <= now)) return false;
    const target = m.replaces || CORRECTION.exec(m.content)?.[1].toLowerCase();
    if (target && target !== m.id) {
      if (!replaced.has(target)) replaced.set(target, new Set());
      replaced.get(target).add(m.project_id || "");
    }
    return true;
  });
  return replaced.size ? visible.filter(m => !replaced.get(m.id)?.has(m.project_id || "")) : visible;
}

/** Rank items by their content. Each result has `similarity`: the share of the
 * query's words found, 0 to 1, which the hooks compare with a threshold. */
export function createSearch() {
  const cache = new Map(); // id -> { content, counts, length }, so a query doesn't read every memory again
  const indexed = (item) => {
    let entry = cache.get(item.id);
    if (entry?.content !== item.content) {
      const all = terms(item.content.replace(CORRECTION, ""));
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
    rank(items, query, { project = "", limit = Infinity, now = Date.now() } = {}) {
      const unique = [...new Set(terms(query, { query: true }))];
      const telling = unique.filter((t) => !STOP.has(t));
      const wanted = telling.length ? telling : unique;
      if (!wanted.length || !items.length) return [];
      const visible = currentItems(items, project, now);
      const docs = visible.map(indexed);
      const average = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;
      const scores = new Float64Array(docs.length);
      const matched = new Float64Array(docs.length);
      const counts = new Float64Array(docs.length);
      let weights;
      for (const q of wanted) {
        // Most queries match literally. Only walk the vocabulary for misses,
        // and never compare every document with every similar word.
        let having = 0;
        for (let i = 0; i < docs.length; i++) {
          counts[i] = docs[i].counts.get(q) || 0;
          if (counts[i]) having++;
        }
        const exact = having > 0;
        if (!exact) {
          if (q.length < 4) continue;
          const near = new Map();
          const allowTypo = q.length >= 5 && /^\p{L}+$/u.test(q);
          weights ??= new Float64Array(docs.length);
          weights.fill(0);
          for (let i = 0; i < docs.length; i++) {
            for (const [word, n] of docs[i].counts) {
              let weight = near.get(word);
              if (weight === undefined) {
                weight = nearness(q, word, allowTypo);
                near.set(word, weight);
              }
              if (!weight) continue;
              counts[i] += n * weight;
              weights[i] = Math.max(weights[i], weight);
            }
            if (counts[i]) having++;
          }
        }
        if (!having) continue;
        const rarity = Math.log(1 + (docs.length - having + 0.5) / (having + 0.5));
        for (let i = 0; i < docs.length; i++) {
          const count = counts[i];
          if (!count) continue;
          const weight = exact ? 1 : weights[i];
          scores[i] += weight * rarity * (count * (K1 + 1)) / (count + K1 * (1 - B + B * docs[i].length / average));
          matched[i] += weight;
        }
      }
      // Apply the project boost over the full score range before selecting hits.
      if (project) {
        let low = Infinity, high = 0;
        for (let i = 0; i < scores.length; i++) {
          if (!scores[i]) continue;
          low = Math.min(low, scores[i]);
          high = Math.max(high, scores[i]);
        }
        for (let i = 0; i < scores.length; i++) {
          if (scores[i] && visible[i].project_id === project) {
            scores[i] += Math.max((high - low) * 0.5, scores[i] * 0.1, 1e-6);
          }
        }
      }
      const compare = (a, b) => scores[b] - scores[a]
        || String(visible[b].created_at).localeCompare(String(visible[a].created_at)) || a - b;
      const hits = bestHits(scores, limit, compare);
      return hits.slice(0, limit).map(i => ({ ...visible[i], similarity: matched[i] / wanted.length }));
    },
  };
}

// Keep the worst retained hit at the root, so most candidates cost one
// comparison. Scan newest insertions first for append-only histories.
// The comparator includes the original position to preserve stable ties.
function bestHits(scores, limit, compare) {
  const hits = [];
  if (!Number.isInteger(limit) || limit <= 0 || limit >= scores.length) {
    for (let i = 0; i < scores.length; i++) if (scores[i]) hits.push(i);
    return hits.sort(compare);
  }
  for (let i = scores.length - 1; i >= 0; i--) {
    if (!scores[i]) continue;
    if (hits.length < limit) {
      hits.push(i);
      // A descending array is already a max heap.
      if (hits.length === limit) hits.sort((a, b) => compare(b, a));
      continue;
    }
    if (compare(i, hits[0]) >= 0) continue;
    let parent = 0;
    while (2 * parent + 1 < limit) {
      let worse = 2 * parent + 1;
      if (worse + 1 < limit && compare(hits[worse + 1], hits[worse]) > 0) worse++;
      if (compare(i, hits[worse]) >= 0) break;
      hits[parent] = hits[worse];
      parent = worse;
    }
    hits[parent] = i;
  }
  return hits.sort(compare);
}
