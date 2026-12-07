// Song search for the guess dropdown. Adapted from Mangadle's picker.js.
// Entries come from /api/songs: { i: VocaDB id, n: title, r?: romaji, a?: [other names], ar: producer, v: [singers], p: score, y: year }
// A search matches titles, other names and the producer ("wowaka" lists every wowaka song).

import { normalize } from "./match.js";

export const MAX_RESULTS = 40;
export const MIN_QUERY_LENGTH = 1;

export function buildIndex(list) {
  return list.map((e) => {
    const main = [e.n, e.r].filter(Boolean);
    const producers = String(e.ar || "").split(/,\s*/).filter(Boolean);
    const names = [...main, ...(e.a || []), ...producers];
    return { ...e, names, mainCount: main.length, norms: names.map((n) => normalize(n)) };
  });
}

// 100 exact, 90 leading words, 85 prefix, 70/60 every word starts a word (in order / any order), 50 substring.
function scoreName(q, qWords, name) {
  if (!name) return 0;
  if (name === q) return 100;
  const words = name.split(" ");
  if (qWords.length <= words.length && qWords.every((w, k) => words[k].startsWith(w))) return 90;
  if (name.startsWith(q)) return 85;
  if (qWords.every((w) => words.some((nw) => nw.startsWith(w)))) {
    const inOrder = qWords.every((w, k) => k === 0 || name.indexOf(w) > name.indexOf(qWords[k - 1]));
    return inOrder ? 70 : 60;
  }
  if (name.includes(q)) return 50;
  return 0;
}

export function search(index, query, limit = MAX_RESULTS) {
  const q = normalize(query);
  if (q.replace(/ /g, "").length < MIN_QUERY_LENGTH) return [];
  const qWords = q.split(" ");
  const hits = [];
  for (const e of index) {
    let best = 0, matched = null, onMain = false;
    e.norms.forEach((nm, k) => {
      const sc = scoreName(q, qWords, nm);
      const isMain = k < e.mainCount;
      if (sc > best || (sc === best && sc && isMain && !onMain)) { best = sc; matched = e.names[k]; onMain = isMain; }
    });
    if (best) hits.push({ entry: e, matched, score: best, onMain });
  }
  hits.sort((a, b) => b.score - a.score || (b.onMain - a.onMain) || (b.entry.p || 0) - (a.entry.p || 0));
  return hits.slice(0, limit);
}
