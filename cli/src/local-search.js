// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Ranking for the offline memory (#364): BM25 over words, word forms, parts of
// code names and, for scripts written without spaces, pairs of characters.
// Optional semantic scores come from the coordinator. Copied next to the
// hooks with local.js, so it imports nothing.

const SEMANTIC_FLOOR = 0.47;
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

function isoTime(date) {
  if (typeof date !== "string" || date.length !== 24) return NaN;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString() === date ? time : NaN;
}

const CORRECTION = /^(?:replaces|supersedes) ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):\s+(?=\S)/i;

// Save once. Old rows deliberately stay neutral, even if today's rule
// would classify their text differently. Keep Go and Blood in sync.
export function savedImportance({ content, memory_type, saved_by, source, importance, replaces }) {
  const result = (importance, importance_reason) => ({ importance, importance_reason });
  if (importance !== undefined) return result(importance, "explicit");
  if (replaces || CORRECTION.test(content)) return result(3, "correction");
  if (memory_type === "profile") return result(3, "profile");
  if ([source, saved_by].includes(".memro/rules.md")) return result(3, "project rule");
  const text = " " + content.toLowerCase().replace(/[^a-z]+/g, " ") + " ";
  const decision = / (decided|decision|chose|chosen|adopted|selected) /.test(text);
  if (decision && / (because|reason|so that) /.test(text)) return result(3, "decision with reason");
  if (!decision && memory_type === "episodic") return result(1, "event");
  return result(2, decision ? "decision" : "fact or procedure");
}

// A request for a saved file often describes the artifact without spelling
// out its path. Keep location words out of the subject match in that case.
const LOCATION = /\b(?:folder|directory|filepath|file path|path to)\b/i;
const ARTIFACT = /\b(?:saved?|stored?|files?|exports?|outputs?|videos?|renders?|reports?|images?|clips?)\b/i;
const PATH = /(?:^|[\s('"`=])(?:[A-Za-z]:[\\/]|~?\/|\.\.?\/|[\w.-]+[\\/])[^\\/\s]+/u;
const LOCATION_WORDS = new Set(["folder", "directory", "filepath", "path", "file", "saved", "stored"].map(stem));
// Tokenization loses both path order and separators. Prefer the literal
// reference over a different path containing the same words. Only use this
// tie-break for an unambiguous, single file reference, never a URL.
function fileReference(query) {
  if (!/[\\/]/.test(query) || query.includes("://")) return;
  let ref;
  for (const [token] of query.replaceAll("\\", "/").matchAll(/[\p{L}\p{N}_.\/-]+/gu)) {
    const path = token.replace(/^\.?\//, "").replace(/\.$/, "");
    if (!path.includes("/") || !/[\p{L}\p{N}_-]\.[\p{L}\p{N}_-]+$/u.test(path)) continue;
    if (ref) return;
    ref = path;
  }
  return ref;
}

function mentionsFile(content, ref) {
  const text = content.replaceAll("\\", "/");
  for (let i = text.indexOf(ref); i !== -1; i = text.indexOf(ref, i + ref.length)) {
    if (i && /[\p{L}\p{N}_.-]/u.test(text[i - 1])) continue;
    const end = i + ref.length;
    if (!/^[\p{L}\p{N}_/-]|^\.[\p{L}\p{N}_-]/u.test(text.slice(end, end + 2))) return true;
  }
  return false;
}
// Hooks look up literal resource paths, including paths with spaces.
const prose = query => /\s/.test(query) && !/[\\/]/.test(query)
  && !/\.[\p{L}\p{N}_-]+$/u.test(query.trim());

// Match the server's day precision (the end of the UTC day). Leave dates
// in paths, ranges and malformed requests alone. Date.parse normalizes
// e.g. February 30, so verify the calendar date after parsing.
function historicalQuery(query) {
  if (!prose(query)) return;
  const prior = /^what did (?:we|i|you) use before(?: (?:for|in|on) (.+?))?[?.!]*$/i.exec(query.trim());
  if (prior && !/\d{4}-\d{2}-\d{2}/.test(query)) return { prior: true, topic: prior[1] || "" };
  if (!query.includes("-")) return;
  const match = /\b(?:what was true on|as of)\s+(\d{4}-\d{2}-\d{2})\b/i.exec(query);
  if (!match) return;
  const at = Date.parse(match[1] + "T23:59:59.999Z");
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== match[1]) return;
  const topic = query.replace(match[0], " ").trim();
  if (!/\d{4}-\d{2}-\d{2}/.test(topic)) return { at, topic };
}

// The date filters eligible rows. It is not part of the meaning to embed.
// A snapshot without any searchable terms is ordered by effective time alone.
export function embeddingQuery(query) {
  const history = historicalQuery(query);
  if (!history) return query;
  return terms(history.topic, { query: true }).length ? history.topic : "";
}

export function relativeDay(query) {
  if (!prose(query)) return;
  // A range boundary or exclusion is not a request for that one day.
  // Leave these to ordinary ranking until we support range filtering.
  if (/\bbetween\b.+\band\b/i.test(query) ||
      /\b(?:before|after|since|until|through|excluding|except|not|prior to|earlier than|other than)\s+(?:(?:for|from|on|as of)\s+)?(?:today|yesterday|yday|yester)\b/i.test(query) ||
      /\b(?:today|yesterday|yday|yester)\s+(?:to|through|until)\s+/i.test(query)) return;
  const today = /\btoday\b(?!\.\w)/i.test(query);
  const yesterday = /\b(?:yesterday|yday|yester)\b(?!\.\w)/i.test(query);
  if (today !== yesterday) return today ? "today" : "yesterday";
}
const DAY_WORDS = new Set(["today", "yesterday", "yday", "yester"].map(stem));

// Quantity and question words can be useful clues, but should not dominate
// the actual subject. Keep them for coverage and as a fallback.
function questionHints(query, wanted) {
  if (wanted.length > 32 || !prose(query) || !/\?|\b(?:who|when|why|where|what|which|how|did|have|could|can|should)\b/i.test(query)) return;
  const phrases = query.match(/\b(?:how (?:many|much)(?: (?:different|distinct|total))?(?: (?:times|types|kinds|days|weeks|months|years|hours|minutes))?|in total|the (?:total )?(?:number|name) of|have i mentioned|did i mention|how (?:long|often))\b/gi);
  const soft = new Set(terms((phrases || []).join(" ")));
  const subject = wanted.filter(t => !soft.has(t));
  if (!subject.length) return;
  // Don't turn an open-ended recommendation into a personal history lookup.
  if (/\b(?:recommend|recommendations?|suggest|suggestions?|advice|ideas|tips)\b/i.test(query)) return;
  const personal = /\b(?:i|my|me|mine|we|our)\b/i.test(query) && !/\b(?:you|your)\b/i.test(query);
  return { soft, subject: new Set(subject), personal };
}

// Prefer nearby topic terms over incidental mentions scattered through a
// long exchange. In personal questions, distinguish the user's own account
// from suggestions in a reply. Ordinary notes need no speaker labels.
function passageBonus(content, { subject, personal }, tokenize) {
  const user = personal && /^User:\s*([\s\S]*?)(?:\nAssistant:|$)/i.exec(content);
  const text = user ? user[1] : content;
  const { tokens, title } = tokenize(text);
  // The GitHub connector repeats the title on each chunk. Two different
  // subject terms there carry more evidence than a passing mention in a reply.
  const heading = title ? title.filter(t => subject.has(t)).length : 0;
  const titleBonus = heading >= 2 ? 0.5 * heading / subject.size : 0;
  const positions = new Map();
  let best = 0;
  for (let i = 0; i < tokens.length; i++) {
    const term = tokens[i];
    if (!subject.has(term)) continue;
    positions.set(term, i);
    for (const [key, position] of positions) if (i - position > 16) positions.delete(key);
    best = Math.max(best, positions.size);
    if (best === subject.size) break;
  }
  const coverage = best / subject.size;
  return titleBonus + (best >= 2 ? 0.28 * coverage : 0) + (user ? 0.8 * coverage : 0);
}

function dayRange(day, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (day === "yesterday") start.setDate(start.getDate() - 1);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}

// A correction's UUID is provenance, never part of its search text.
export function searchableContent(content) {
  return content.replace(CORRECTION, "");
}

const effectiveTime = m => Date.parse(m.valid_from ?? m.event_date ?? m.document_date ?? m.created_at);

// Only explicit replacement evidence can hide a fact. A correction in a
// different project or an inactive record must not suppress a visible note.
function currentItems(items, docs, project, now, historical, prior = false) {
  // Historical visibility must never become the cached present, even
  // when all the notes have only a creation timestamp.
  let size = 0, length = 0, temporal = historical;
  const replaced = new Map();
  // Leave space for ordinary appends between full visibility passes.
  const capacity = items.length + Math.max(64, Math.ceil(items.length / 16));
  const visible = new Uint8Array(capacity);
  const dates = docs && new Float64Array(capacity);
  const lengths = docs && new Uint32Array(capacity);
  let iso = true;
  items.forEach((m, i) => {
    if (m.valid_from || m.valid_until) temporal = true;
    if (project && m.project_id && m.project_id !== project) return;
    // Exclude later corrections before collecting their replacement IDs.
    if (historical && !(effectiveTime(m) <= now)) return;
    if (m.fact_status === "planned" || m.fact_status === "cancelled" ||
        (m.valid_from && Date.parse(m.valid_from) > now)) return;
    const past = m.is_superseded || m.superseded_by || m.replaced_by || m.inactive_reason === "expired" ||
      (m.valid_until && Date.parse(m.valid_until) <= now);
    // Mark expired rows separately until all in-scope replacement IDs are known.
    if (past || m.inactive_reason) {
      if (!prior || !past || m.merged_into || (m.inactive_reason && m.inactive_reason !== "expired")) return;
    }
    const target = !past && (m.replaces || CORRECTION.exec(m.content)?.[1].toLowerCase());
    if (target && target !== m.id) {
      if (!replaced.has(target)) replaced.set(target, new Set());
      replaced.get(target).add(m.project_id || "");
    }
    visible[i] = past ? 2 : 1;
    if (!docs) return;
    lengths[i] = docs[i].length;
    // The coordinator emits fixed-width ISO UTC dates. Imported dates may
    // use other formats, so keep the old locale comparator for those.
    if (iso) {
      const date = m.created_at;
      const time = date === docs[i].date ? docs[i].time : isoTime(date);
      if (Number.isFinite(time)) dates[i] = time;
      else iso = false;
    }
  });
  if (prior || replaced.size) items.forEach((m, i) => {
    if (!visible[i]) return;
    const previous = visible[i] === 2 || !!replaced.get(m.id)?.has(m.project_id || "");
    visible[i] = previous === prior ? 1 : 0;
  });
  if (!docs) return { visible };
  for (let i = 0; i < docs.length; i++) {
    if (!visible[i]) continue;
    size++;
    length += docs[i].length;
  }
  return { dates: iso ? dates : null, lengths, visible, replaced, size, length, average: length / size || 1, temporal, items, project };
}

// A link is a review hint, never an automatic correction. Derive it from
// the append order of visible rows so a restart needs no sidecar migration.
function ruleKey(row) {
  const m = /^(always|never) use ([A-Za-z0-9_./ -]+?)[!.]?$/i.exec(row.content);
  if (!m || !row.id || m[2].length > 200 || !/^[A-Za-z0-9_]/.test(m[2]) || m[2].includes(". ")) return;
  return [JSON.stringify([row.project_id || "", row.memory_type || "", m[2]]), m[1].toLowerCase()];
}

function ruleLinks(items, visible) {
  const latest = new Map(), links = new Map();
  for (let i = 0; i < items.length; i++) {
    if (!visible[i]) continue;
    const rule = ruleKey(items[i]);
    if (!rule) continue;
    const [key, sign] = rule, last = latest.get(key);
    if (last && last.sign !== sign) {
      links.set(last.i, i);
      links.set(i, last.i);
    }
    latest.set(key, { i, sign });
  }
  return links;
}

export function opposingRule(items, now) {
  const i = items.length - 1;
  if (!ruleKey(items[i])) return;
  const { visible } = currentItems(items, null, items[i].project_id, now, false);
  return items[ruleLinks(items, visible).get(i)]?.id;
}

/** Rank items by their content. Each result has `similarity`: the share of the
 * query's words found, 0 to 1, which the hooks compare with a threshold. */
export function createSearch({ immutable = false, checkRules = false } = {}) {
  // The local coordinator replaces the array on every write. Mutable
  // callers instead get a fresh visibility check on every search.
  let snapshot;
  // Reranking repeatedly tokenizes the top 20 passages. Cache only their
  // terms within this index, never scores, eligibility, or query results.
  // Bound both the number and size of strings held by long-running workers.
  const passages = new Map();
  function passageTerms(text) {
    const known = passages.get(text);
    if (known) return known;
    const label = /^\[GitHub [^/\s]+\/[^#\s]+#\d+ · ([^\n]+)\]\r?\n/.exec(text)?.[1];
    const entry = { tokens: terms(text), title: label ? [...new Set(terms(label))] : null };
    if (text.length <= 4096) {
      if (passages.size >= 512) passages.delete(passages.keys().next().value);
      passages.set(text, entry);
    }
    return entry;
  }
  const starts = new Map(), ends = new Map();
  function addWord(index, key, word) {
    const list = index.get(key);
    if (list) list.push(word);
    else index.set(key, [word]);
  }
  // For a one-edit query of length >= 5, including adjacent swaps,
  // either the first two or last two UTF-16 units survive. Both prefix
  // directions also share the first pair. Always verify with nearness.
  function* candidates(q, typo) {
    const start = q.slice(0, 2);
    yield* starts.get(start) || [];
    if (typo) for (const word of ends.get(q.slice(-2)) || []) {
      if (!word.startsWith(start)) yield word;
    }
  }
  // Postings refer to array positions, never memory IDs. The coordinator
  // appends on save. Edits, reorders and removals invalidate the index.
  const docs = [], postings = new Map(), repeated = new Set();
  function clear() {
    docs.length = 0;
    postings.clear();
    repeated.clear();
    passages.clear();
    starts.clear();
    ends.clear();
    snapshot = undefined;
  }
  function append(item) {
    const i = docs.length;
    const all = terms(searchableContent(item.content));
    const counts = new Map();
    for (const t of all) counts.set(t, (counts.get(t) || 0) + 1);
    for (const [word, count] of counts) {
      if (count > 1) repeated.add(word);
      const found = postings.get(word);
      // Most names and IDs occur once. Store their offset directly.
      if (found === undefined) {
        postings.set(word, i);
        if (word.length >= 4) {
          addWord(starts, word.slice(0, 2), word);
          addWord(ends, word.slice(-2), word);
        }
      } else if (typeof found === "number") postings.set(word, [found, i]);
      else found.push(i);
    }
    docs.push({ content: item.content, counts, length: all.length, date: item.created_at, time: isoTime(item.created_at) });
  }
  return {
    forget: clear,
    // Only the coordinator knows the new array is exactly [...previous, item].
    // A correction can affect older rows. Defer those and all temporal cases
    // to the normal full visibility pass on the next query.
    appended(previous, items) {
      const view = snapshot;
      const i = previous.length;
      if (!immutable || view?.items !== previous || view.temporal || items.length !== i + 1 ||
          docs.length !== i || i >= view.visible.length) return;
      const item = items[i];
      if (item.replaces || CORRECTION.test(item.content) || item.valid_from || item.valid_until ||
          item.is_superseded || item.superseded_by || item.replaced_by || item.inactive_reason || item.fact_status) return;
      append(item);
      view.items = items;
      if ((view.project && item.project_id && item.project_id !== view.project) ||
          view.replaced.get(item.id)?.has(item.project_id || "")) return;
      view.links = undefined;
      view.visible[i] = 1;
      view.lengths[i] = docs[i].length;
      view.length += docs[i].length;
      view.size++;
      view.average = view.length / view.size || 1;
      if (view.dates && Number.isFinite(docs[i].time)) view.dates[i] = docs[i].time;
      else view.dates = null;
    },
    /** Read memories ahead of the first query, a few at a time: the coordinator answers file claims in the same process. */
    async warm(items, step = 50) {
      if (docs.length) return;
      for (let i = 0; i < items.length && docs.length === i; i += step) {
        items.slice(i, i + step).forEach(append);
        await new Promise((next) => setImmediate(next));
      }
    },
    rank(items, query, { project = "", limit = Infinity, now = Date.now(), semantic, distinct = false, recent = false, explain = false } = {}) {
      const history = historicalQuery(query);
      if (history) query = history.topic;
      const unique = [...new Set(terms(query, { query: true }))];
      const telling = unique.filter((t) => !STOP.has(t));
      const location = prose(query) && (LOCATION.test(query) || (/\bwhere\b/i.test(query) && ARTIFACT.test(query)));
      const day = relativeDay(query);
      const subject = location || day ? telling.filter(t =>
        !(location && LOCATION_WORDS.has(t)) && !(day && DAY_WORDS.has(t))) : telling;
      const wanted = subject.length ? subject : telling.length ? telling : unique;
      if ((!history && !recent && !wanted.length) || !items.length) return [];
      const hints = questionHints(query, wanted);
      if (history || !immutable || snapshot?.items !== items || snapshot.project !== project || snapshot.temporal) {
        if (docs.length > items.length || docs.some((doc, i) => doc.content !== items[i].content)) clear();
        while (docs.length < items.length) append(items[docs.length]);
        snapshot = currentItems(items, docs, project, history?.at ?? now, !!history, !!history?.prior);
      }
      const { dates, lengths, visible, size, average } = snapshot;
      if (!size) return [];
      const hit = (i, similarity) => {
        const row = { ...items[i], similarity };
        if (checkRules) {
          const links = snapshot.links ??= ruleLinks(items, visible);
          const j = links.get(i);
          if (j !== undefined) {
            const { id, content, created_at } = items[j];
            row.contradiction = { id, content, created_at, relative: j > i ? "newer" : "older" };
          }
        }
        return row;
      };
      // A date alone asks for a snapshot. There is no lexical match to
      // report to the hooks, so use zero similarity and newest facts first.
      if (!wanted.length) {
        const compare = (a, b) => effectiveTime(items[b]) - effectiveTime(items[a]) || a - b;
        const mask = visible.subarray(0, items.length);
        const hits = distinct ? distinctHits(items, mask, limit, compare) : bestHits(mask, limit, compare);
        return hits.map(i => hit(i, 0));
      }
      const eligible = offsets => typeof offsets === "number" ? (visible[offsets] ? [offsets] : [])
        : size === docs.length ? offsets : offsets.filter(i => visible[i]);
      // Rank is synchronous. Reuse the scratch space for the next query.
      const scores = (snapshot.scores ??= new Float64Array(visible.length)).subarray(0, docs.length);
      const matched = (snapshot.matched ??= new Float64Array(visible.length)).subarray(0, docs.length);
      // Rare identifiers usually touch just a few postings. Reuse those
      // offsets for clearing, project boosts and selection. Dense queries
      // and semantic queries still use a contiguous scan.
      if (snapshot.touched) {
        for (const i of snapshot.touched) scores[i] = matched[i] = 0;
      } else {
        scores.fill(0);
        matched.fill(0);
      }
      const sparseLimit = Math.min(4096, Math.ceil(docs.length / 16));
      let touched = snapshot.touched = semantic ? null : [];
      const reasons = explain ? [] : null;
      for (const q of wanted) {
        let word = q, weight = 1, near;
        let hits = eligible(postings.get(q) ?? []);
        if (!hits.length) {
          if (q.length < 4) continue;
          const allowTypo = q.length >= 5 && /^\p{L}+$/u.test(q);
          for (const candidate of candidates(q, allowTypo)) {
            const w = nearness(q, candidate, allowTypo);
            if (!w) continue;
            const matches = eligible(postings.get(candidate));
            if (!matches.length) continue;
            if (!near && !hits.length) {
              word = candidate;
              weight = w;
              hits = matches;
              continue;
            }
            // Several spellings can occur in one document.
            if (!near) {
              near = new Map([[word, weight]]);
              hits = new Set(hits);
            }
            near.set(candidate, w);
            for (const i of matches) hits.add(i);
          }
          if (near) hits = [...hits];
          if (!hits.length) continue;
        }
        const rarity = Math.log(1 + (size - hits.length + 0.5) / (hits.length + 0.5)) * (hints?.soft.has(q) ? 0.25 : 1);
        // Record the spelling alternatives once, not one list per document.
        reasons?.push([q, near ? [...near.keys()] : [word]]);
        const single = !repeated.has(word);
        for (let j = 0; j < hits.length; j++) {
          const i = hits[j];
          let count = 0;
          if (!near) count = single ? weight : docs[i].counts.get(word) * weight;
          else {
            // Keep the original term order for floating-point ties.
            weight = 0;
            for (const [term, n] of docs[i].counts) {
              const w = near.get(term);
              if (!w) continue;
              count += n * w;
              weight = Math.max(weight, w);
            }
          }
          if (touched && !scores[i] && touched.push(i) > sparseLimit) touched = snapshot.touched = null;
          scores[i] += weight * rarity * (count * (K1 + 1)) / (count + K1 * (1 - B + B * lengths[i] / average));
          matched[i] += weight;
        }
      }
      // Apply the project boost over the full score range before selecting hits.
      const span = touched ? touched.length : scores.length;
      if (project) {
        let low = Infinity, high = 0;
        for (let j = 0; j < span; j++) {
          const i = touched ? touched[j] : j;
          if (!scores[i]) continue;
          low = Math.min(low, scores[i]);
          high = Math.max(high, scores[i]);
        }
        for (let j = 0; j < span; j++) {
          const i = touched ? touched[j] : j;
          if (scores[i] && items[i].project_id === project) {
            scores[i] += Math.max((high - low) * 0.5, scores[i] * 0.1, 1e-6);
          }
        }
      }
      // Fuse partial BM25 matches and cosine on comparable scales. Keep
      // full lexical coverage first, and never resurrect a hidden note.
      if (semantic) {
        let peak = 0;
        for (const score of scores) if (score > peak) peak = score;
        for (let i = 0; i < docs.length; i++) {
          if (!visible[i]) continue;
          const cosine = semantic[i];
          const meaning = cosine > SEMANTIC_FLOOR ? Math.min(1, cosine) : 0;
          if (!scores[i] && !meaning) continue;
          const exact = matched[i] === wanted.length;
          // A cosine just above the acceptance threshold should contribute
          // only a small boost, not a discontinuous half of the BM25 range.
          const boost = meaning ? (meaning - SEMANTIC_FLOOR) / (1 - SEMANTIC_FLOOR) : 0;
          scores[i] = (exact ? 3 : 0) + scores[i] / (peak || 1) + boost
            + (project && items[i].project_id === project ? 0.1 : 0);
          if (!matched[i]) matched[i] = meaning * wanted.length;
        }
      }
      // Only rerank eligible hits. Keep similarity as lexical coverage for
      // hooks, and preserve the gap between full and partial hybrid matches.
      let datedExact;
      if ((location || day) && subject.length) {
        const range = day && dayRange(day, now);
        for (let i = 0; i < scores.length; i++) {
          if (!scores[i]) continue;
          let bonus = 0;
          if (location && (docs[i].hasPath ??= PATH.test(docs[i].content))) bonus += 0.35;
          if (range) {
            const time = dates ? dates[i] : Date.parse(items[i].created_at);
            if (time >= range[0] && time < range[1]) {
              // For a complete lexical match the requested calendar day is
              // more specific than term frequency. Keep other days as fallback.
              if (matched[i] === wanted.length && (!semantic || scores[i] >= 3)) {
                (datedExact ??= new Set()).add(i);
              }
              bonus += 0.45;
            }
          }
          scores[i] += bonus * (semantic ? 1 : scores[i]);
        }
      }
      const ref = fileReference(query);
      let literal;
      if (ref) {
        for (let j = 0; j < span; j++) {
          const i = touched ? touched[j] : j;
          if (scores[i] && mentionsFile(searchableContent(items[i].content), ref)) (literal ??= new Set()).add(i);
        }
      }
      // A file mention alone must never displace a full answer about that
      // file. Preserve the same ordering during the passage rerank below.
      const complete = i => semantic ? scores[i] >= 3 : matched[i] === wanted.length;
      const compare = (a, b) => (datedExact && Number(datedExact.has(b)) - Number(datedExact.has(a)))
        || ((literal || semantic) && Number(complete(b)) - Number(complete(a)))
        || (literal && Number(literal.has(b)) - Number(literal.has(a))) || scores[b] - scores[a]
        || (items[b].importance ?? 2) - (items[a].importance ?? 2)
        || (dates ? dates[b] - dates[a] : String(items[b].created_at).localeCompare(String(items[a].created_at))) || a - b;
      const count = hints && limit > 0 ? Math.max(20, limit) : limit;
      const hits = distinct ? distinctHits(items, scores, count, compare, touched) : bestHits(scores, count, compare, touched);
      let bonus;
      if (hints && hits.length > 1) {
        const candidates = hits.slice(0, 20);
        bonus = new Map(candidates.map(i => [i, passageBonus(searchableContent(items[i].content), hints, passageTerms)]));
        candidates.sort((a, b) => {
          if (datedExact?.has(a) !== datedExact?.has(b) || literal?.has(a) !== literal?.has(b) ||
              ((literal || semantic) && complete(a) !== complete(b))) return compare(a, b);
          if (semantic) {
            return (scores[b] + bonus.get(b)) - (scores[a] + bonus.get(a)) || compare(a, b);
          }
          return scores[b] * (1 + bonus.get(b)) - scores[a] * (1 + bonus.get(a)) || compare(a, b);
        });
        hits.splice(0, candidates.length, ...candidates);
      }
      return hits.slice(0, limit).map(i => ({ ...hit(i, matched[i] / wanted.length),
        ...(explain && { score: semantic ? scores[i] + (bonus?.get(i) || 0) : scores[i] * (1 + (bonus?.get(i) || 0)),
          matched: reasons.filter(([, forms]) => forms.some(t => docs[i].counts.has(t))).map(([q]) => q) }) }));
    },
  };
}

// Grow the shortlist only when duplicate copies would hide a distinct hit.
// Retain the best-ranked copy, with its own ID, in each project.
function distinctHits(items, scores, limit, compare, touched) {
  let count = limit;
  for (;;) {
    const ranked = bestHits(scores, count, compare, touched);
    const hits = [], seen = new Set();
    for (const i of ranked) {
      const key = JSON.stringify([items[i].project_id || "", searchableContent(items[i].content)]);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(i);
      if (hits.length >= limit) return hits;
    }
    if (ranked.length < count || count >= items.length || !Number.isInteger(count) || count <= 0) return hits;
    count = Math.min(count * 2, items.length);
  }
}

// Keep the worst retained hit at the root, so most candidates cost one
// comparison. Scan newest insertions first for append-only histories.
// The comparator includes the original position to preserve stable ties.
function bestHits(scores, limit, compare, touched) {
  const hits = [];
  if (touched && (!Number.isInteger(limit) || limit <= 0 || limit >= touched.length)) {
    return touched.slice().sort(compare);
  }
  if (!Number.isInteger(limit) || limit <= 0 || limit >= scores.length) {
    for (let i = 0; i < scores.length; i++) if (scores[i]) hits.push(i);
    return hits.sort(compare);
  }
  for (let j = (touched ? touched.length : scores.length) - 1; j >= 0; j--) {
    const i = touched ? touched[j] : j;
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
