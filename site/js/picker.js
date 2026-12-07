// Song search for the guess dropdown. Adapted from Mangadle's picker.js.
// Entries come from /api/songs: { i: VocaDB id, n: title, r?: romaji, a?: [other names], ar: producer, v: [singers], p: score, y: year }
// A search matches titles, other names, the producer ("wowaka" lists every wowaka song) and the singers
// ("teto" lists Kasane Teto songs), with singer matches ranked a little below the rest.

import { normalize as baseNormalize } from "./match.js";

// Like match.js normalize, but also treats letter-like symbols as spaces: ǂ in 電ǂ鯨 / ElectricǂWhale counts
// as a letter in Unicode, yet people type it as nothing.
const SYMBOL_LETTERS = /[\u01c0-\u01c3\u02b9-\u02ff]/g;
const normalize = (text) => baseNormalize(String(text || "").replace(SYMBOL_LETTERS, " "));

export const MAX_RESULTS = 40;

const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/;
// The two titles a dropdown row shows, the more commonly used one first: English and the original title in
// romaji (the original as written when there's no romaji). Japanese script is searchable but not shown.
export function shownTitles(e) {
  const orig = e.r || e.o || null;
  const second = orig && orig !== e.n ? orig : null;
  return e.m && second ? { first: second, second: e.n } : { first: e.n, second };
}

// Splits text into plain and highlighted parts: [{text, hit}], marking where each word of the query appears.
export function highlightParts(text, query) {
  const words = normalize(query).split(" ").filter(Boolean);
  text = String(text);
  // Same length as text, one character each: accents dropped (ō -> o) and lowercased, so positions map back.
  const lower = Array.from({ length: text.length }, (_, k) => {
    if (/[\u01c0-\u01c3\u02b9-\u02ff]/.test(text[k])) return " ";
    const x = text[k].normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    return x.length === 1 ? x : text[k].toLowerCase().slice(0, 1) || text[k];
  }).join("");
  const marks = new Array(lower.length).fill(false);
  // The text with symbols and spaces skipped, and where each kept character came from, for "renai" in "Ren'ai".
  const keep = [];
  for (let k = 0; k < lower.length; k++) if (/[\p{L}\p{N}]/u.test(lower[k])) keep.push(k);
  const bare = keep.map((k) => lower[k]).join("");
  const markBare = (w) => {
    const at = bare.indexOf(w);
    if (at === -1) return false;
    for (let k = keep[at]; k <= keep[at + w.length - 1]; k++) marks[k] = true;
    return true;
  };
  let found = 0;
  for (const w of words) {
    let at = -1, from = 0;
    // prefer a match at the start of a word, else anywhere
    while ((at = lower.indexOf(w, from)) !== -1 && at > 0 && /[\p{L}\p{N}]/u.test(lower[at - 1]) && !JAPANESE.test(w)) from = at + 1;
    if (at === -1) at = lower.indexOf(w);
    if (at !== -1) { for (let k = at; k < at + w.length; k++) marks[k] = true; found++; }
    else if (markBare(w)) found++;
  }
  if (!found && words.length > 1) markBare(words.join(""));
  const parts = [];
  for (let k = 0; k < marks.length; k++) {
    const last = parts[parts.length - 1];
    if (last && last.hit === marks[k]) last.text += text[k];
    else parts.push({ text: text[k], hit: marks[k] });
  }
  return parts.length ? parts : [{ text, hit: false }];
}
export const MIN_QUERY_LENGTH = 1;

export function buildIndex(list) {
  return list.map((e) => {
    const main = [e.n, e.r].filter(Boolean);
    const producers = String(e.ar || "").split(/,\s*/).filter(Boolean);
    const singers = [...(e.v || []), ...(e.va || [])].filter(Boolean);
    const names = [...main, ...(e.a || []), ...producers, ...(e.pa || []), ...singers];
    return { ...e, names, mainCount: main.length, singerFrom: names.length - singers.length, norms: names.map((n) => normalize(n)) };
  });
}

// 100 exact, 90 leading words, 85 prefix, 70/60 every word starts a word (in order / any order), 50 substring.
function scoreName(q, qWords, name) {
  if (!name) return 0;
  const s = scoreWords(q, qWords, name);
  if (s) return s;
  // Symbols and spaces skipped: "renai" finds "Ren'ai", "rollinggirl" finds "Rolling Girl".
  const bq = q.replace(/ /g, ""), bn = name.replace(/ /g, "");
  if (bq.length < 2) return 0;
  if (bn === bq) return 95;
  if (bn.startsWith(bq)) return 80;
  if (bn.includes(bq)) return 45;
  return 0;
}

function scoreWords(q, qWords, name) {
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
      const raw = scoreName(q, qWords, nm);
      const sc = raw && k >= e.singerFrom ? raw - 5 : raw;
      const isMain = k < e.mainCount;
      if (sc > best || (sc === best && sc && isMain && !onMain)) { best = sc; matched = e.names[k]; onMain = isMain; }
    });
    if (best) hits.push({ entry: e, matched, score: best, onMain });
  }
  hits.sort((a, b) => b.score - a.score || (b.onMain - a.onMain) || (b.entry.p || 0) - (a.entry.p || 0));
  return hits.slice(0, limit);
}
