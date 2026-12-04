/**
 * Answer budgets and loop cuts (moved from the Telegram bot harness).
 *
 * - requestedParagraphs / countParagraphs: honour "dame 3 parrafos" with the
 *   bounded continuation loop instead of delivering a one-paragraph cut.
 * - repetitionCut / nonContiguousLoop: cut degenerate repetition loops
 *   (contiguous token runs and interleaved phrase loops).
 * - trimIncompleteTail: drop a dangling last line mid-sentence.
 */

import { short } from './policies.js';

function requestedParagraphs(text) {
  const s = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const patterns = [
    /(?:minimo|al menos|por lo menos|como minimo|minimo de)\s+(\d{1,3})\s+(?:parrafos?|apartados?|secciones?|bloques?)/,
    /(\d{1,3})\s+(?:parrafos?|apartados?|secciones?|bloques?)\s+(?:como minimo|minimo|al menos)/,
    // v252: "en 20 párrafos resume..." is an explicit length request too.
    /\b(?:en|con)\s+(\d{1,3})\s+(?:parrafos?|apartados?|secciones?|bloques?)\b/
  ];
  for (const re of patterns) {
    const match = s.match(re);
    if (match) return Math.min(40, Math.max(1, parseInt(match[1], 10) || 0));
  }
  return 0;
}

function countParagraphs(text) {
  const value = String(text || '').trim();
  if (!value) return 0;
  const blocks = value.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  if (blocks.length > 1) return blocks.length;
  // Some models separate paragraphs with single newlines only.
  const lines = value.split(/\n+/).filter((line) => line.trim().length >= 60);
  if (lines.length > 1) return lines.length;
  // v252: numbered/bulleted paragraphs are often short; count them as well.
  const numbered = value.split(/\n+/).filter((line) => /^\s*(?:\d+[.)]|[-*•])\s+\S/.test(line)).length;
  return Math.max(1, numbered || lines.length);
}

function trimIncompleteTail(text) {
  const value = String(text || '').replace(/\s+$/, '');
  if (!value || /[;:{}()\[\]>`.!?…"']$/.test(value)) return value;
  const cut = Math.max(value.lastIndexOf('\n'), value.lastIndexOf(' '), value.lastIndexOf(';'));
  return cut > value.length * 0.5 ? value.slice(0, cut).trim() : value;
}

const LOOP_STOPWORDS = new Set(['de', 'la', 'el', 'los', 'las', 'un', 'una', 'que', 'y', 'o', 'en', 'con', 'por', 'para', 'a', 'al', 'se', 'su', 'sus', 'es', 'no', 'si', 'lo', 'mas', 'como', 'del']);

function repetitionCut(text) {
  const value = String(text || '');
  const words = value.split(/\s+/);
  if (words.length < 10) return null;
  for (let start = 0; start < words.length - 8; start++) {
    const token = words[start];
    if (token.length < 4) continue;
    let runs = 1;
    while (start + runs < words.length && words[start + runs] === token) runs++;
    if (runs < 5) continue;
    const offset = words.slice(0, start).join(' ').length + (start ? 1 : 0);
    return { text: value.slice(0, offset).trim(), phrase: token, runs: runs };
  }
  // Slower but bounded: repeated multi-word phrases ("panel de panel de ...")
  // and short punctuation units ("(o) (o) ..."). The old \p{L}{3} test skipped
  // one-letter loops, so a 2826-char bread answer ended with 89 "(o)" tokens.
  const lower = value.toLowerCase();
  let best = null;
  for (let at = 0; at < Math.min(lower.length, 4000); at++) {
    for (let size = 2; size <= 80; size++) {
      if (at + size * 5 > lower.length) break;
      const phrase = lower.slice(at, at + size);
      if (!/[\p{L}\p{N}]/u.test(phrase)) continue;
      let runs = 1;
      let cursor = at + size;
      while (lower.startsWith(phrase, cursor)) {
        runs++;
        cursor += size;
        if (cursor + size > lower.length) break;
      }
      if (runs < 5) continue;
      // Prefer the earliest loop start; on a tie, the shortest repeated unit.
      if (!best || at < best.at || (at === best.at && size < best.size)) {
        best = { at: at, size: size, phrase: phrase.trim(), runs: runs };
      }
    }
  }
  if (!best) return null;
  return { text: value.slice(0, best.at).trim(), phrase: best.phrase, runs: best.runs };
}

function nonContiguousLoop(text) {
  const value = String(text || '');
  const words = value.split(/\s+/);
  if (words.length < 12) return null;
  const lower = words.map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}.#_-]/gu, ''));
  const counts = new Map();
  for (const size of [4, 5, 6, 8]) {
    for (let at = 0; at + size <= lower.length; at++) {
      const chunk = lower.slice(at, at + size);
      const content = chunk.filter((w) => !LOOP_STOPWORDS.has(w) && /[\p{L}\p{N}]/u.test(w));
      if (content.length < 2) continue;
      const key = chunk.join(' ');
      if (key.length < 18) continue;
      const known = counts.get(key);
      if (!known) counts.set(key, { at: at, size: size, count: 1 });
      else known.count++;
    }
  }
  let best = null;
  for (const [key, info] of counts) {
    if (info.count < 4) continue;
    if (!best || info.count > best.count || (info.count === best.count && info.at < best.at)) {
      best = { key: key, at: info.at, size: info.size, count: info.count };
    }
  }
  if (!best) return null;
  const escaped = best.key.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const match = new RegExp(escaped.join('\\s+'), 'i').exec(value);
  const offset = match ? match.index : 0;
  return { text: value.slice(0, offset).trim(), phrase: best.key, runs: best.count };
}

export {
	requestedParagraphs,
	countParagraphs,
	trimIncompleteTail,
	repetitionCut,
	nonContiguousLoop,
	LOOP_STOPWORDS,
};
