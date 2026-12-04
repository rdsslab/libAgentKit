/**
 * "The user wants a file" intent detection (moved from the Telegram bot).
 *
 * Pure regex policy over the user's own words: format requested (answer as
 * pdf/json/...), file request ("crea un archivo js con..."), creation intent
 * and artifact-turn detection so hosts can raise output budgets BEFORE the
 * first token.
 */

import { short } from './policies.js';

const FILE_REQUEST_RE = /\b(?:archivo|file|documento|codigo|script)\b[^.]{0,50}\b(js|javascript|typescript|ts|python|py|html|json|txt|texto|csv|md|markdown|pdf|imagen|png|jpeg|jpg)\b|\b(?:js|javascript|typescript|python|py|html|json|txt|csv|markdown|pdf|png|jpeg|jpg)\b[^.]{0,40}\b(?:archivo|file|documento)\b/i;

function normalizeFileFormat(word) {
  const w = String(word || '').toLowerCase();
  if (/^(?:js|javascript|ts|typescript)$/.test(w)) return 'js';
  if (/^(?:py|python)$/.test(w)) return 'py';
  if (/^(?:png|jpeg|jpg|imagen)$/.test(w)) return 'image';
  if (w === 'md') return 'markdown';
  if (/^texto/.test(w)) return 'text';
  return w;
}

function detectFileRequestFormat(text) {
  const match = FILE_REQUEST_RE.exec(String(text || ''));
  return match ? normalizeFileFormat(match[1] || match[2]) : '';
}

function detectAnswerFormat(text) {
  const raw = String(text || '');
  const s = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!s) return '';
  let word = '';
  const short = ANSWER_FORMAT_SHORT_RE.exec(s);
  if (short) {
    word = String(short[2] || '');
  } else {
    const long = ANSWER_FORMAT_RE.exec(s);
    if (long) word = String(long[1] || '');
  }
  if (!word) return '';
  if (/pdf/.test(word)) return 'pdf';
  if (/json/.test(word)) return 'json';
  if (/html/.test(word)) return 'html';
  if (/csv/.test(word)) return 'csv';
  if (/markdown/.test(word)) return 'markdown';
  if (/(imagen|png|jpeg|jpg)/.test(word)) return 'image';
  if (/(txt|texto plano)/.test(word)) return 'text';
  return '';
}

function creationFormat(text) {
  const s = String(text || '');
  if (/\b(?:landing|html|css)\b/i.test(s)) return 'html';
  if (/\b(?:javascript|js|node(?:\.?js|\s+js)?|typescript|\bts\b)\b/i.test(s)) return 'js';
  if (/\bpython\b/i.test(s)) return 'py';
  if (/\bjson\b/i.test(s)) return 'json';
  if (/\bcsv\b/i.test(s)) return 'csv';
  if (/\bpdf\b/i.test(s)) return 'pdf';
  return '';
}

function detectArtifactTurn(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      // Accent-insensitive: "código" must trigger the same as "codigo", and a
      // landing/web page request is an artifact turn even without the word
      // "archivo". The shared FILE_REQUEST_RE stays untouched.
      const flat = m.content.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (detectFileRequestFormat(flat)) return true;
      return /\b(?:landing\s*page|pagina\s+web|sitio\s+web|aplicacion\s+web)\b/i.test(flat);
    }
  }
  return false;
}

// "dame la respuesta en pdf" / "crea un html" / "expórtalo a json".
const ANSWER_FORMAT_RE = /\b(?:respuesta|responde|resultado|contesta|devuelve|entrega|entregame|entregarme|envia|enviame|manda|escribe|genera|exporta|crea|crear|haz|hacer)\b[^.]{0,80}\b(?:en|como|un|una|archivo|file)?\s*(pdf|json|html|txt|texto plano|markdown|csv|imagen|png|jpeg|jpg)\b/i;

// Formato pedido en una palabra ("a pdf", "en json").
const ANSWER_FORMAT_SHORT_RE = /^\s*(en|como)\s+(pdf|json|html|txt|texto plano|markdown|csv|imagen|png|jpeg|jpg)\s*[.!?]?$/i;

export {
	FILE_REQUEST_RE,
	normalizeFileFormat,
	detectFileRequestFormat,
	detectAnswerFormat,
	creationFormat,
	detectArtifactTurn,
};
