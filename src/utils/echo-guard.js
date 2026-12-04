/**
 * Echo guards for small models (moved from the Telegram bot harness).
 *
 * Models of 2B-4B copy the host scaffolding back into the answer ("FOTOGRAMAS
 * DEL VIDEO: ...", "Entendido. Voy a analizar..."). These deterministic
 * detectors strip that noise BEFORE the answer is delivered or persisted,
 * without touching the description body.
 */

import { normalizeForCompare } from '../policies.js';

const MEDIA_ECHO_PHRASES = [
  'fotogramas del video',
  'usalas para describir',
  'usa las para describir',
  'referencia interna de esta imagen',
  'describe la imagen en detalle',
  'analiza este video',
  'transcripcion del audio del video',
  'comentario del usuario',
  'imagen citada la imagen adjunta'
];

function isMediaInstructionEcho(text, context) {
  const norm = normalizeForCompare(text);
  if (!norm || norm.length > 600) return false;
  if (MEDIA_ECHO_PHRASES.some((p) => norm.includes(normalizeForCompare(p)))) return true;
  const own = normalizeForCompare(context && context.ownText);
  if (own.length >= 20 && (norm === own || norm.includes(own))) return true;
  const content = normalizeForCompare(context && context.userContent);
  if (content.length >= 60 && norm.includes(content)) return true;
  return false;
}

const MEDIA_METADATA_TERMS = [
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'zip',
  'fotogramas extraidos', 'archivos adjuntos', 'formato de archivo'
];

function isMediaMetadataEcho(text) {
  const norm = normalizeForCompare(text);
  if (!norm || norm.length > 1200) return false;
  const hits = MEDIA_METADATA_TERMS.filter((term) => norm.includes(normalizeForCompare(term))).length;
  return hits >= 2 || /\b\d+\s+fotogramas?\b/.test(norm);
}

const ANSWER_META_RE =
  /^(?:entendido|de acuerdo|vale|ok|listo)[,.]?\s+(?:voy a|vamos a)\s+(?:analizar|describir|revisar|explicar)/i;

function stripParadoxicalRefusal(text, results) {
  const value = String(text || '').trim();
  if (!value) return value;
  const urls = (Array.isArray(results) ? results : [])
    .map((r) => String((r && (r.url || r.link || r.href)) || ''))
    .filter((u) => /^https?:\/\//i.test(u));
  if (!urls.length && !/https?:\/\//i.test(value)) return value;
  const connector = value.match(/^\s*no\b[^.!?]{0,240}[.!?]\s*(?:sin\s+embargo|however|pero)\s*[,:]?\s*/i);
  if (connector) return value.slice(connector[0].length).trim();
  if (/^\s*no\b/i.test(value)) {
    const dot = value.indexOf('.');
    if (dot > 0 && dot < 260) {
      return value.slice(dot + 1).trim().replace(/^\s*(?:sin\s+embargo|however|pero)\s*[,:]?\s*/i, '');
    }
  }
  return value;
}

const HARNESS_ECHO_RES = [
  // Woven fragments: the model may embed them mid-sentence.
  /\bla imagen adjunta es la del mensaje al que respondes\.?\s*/gi,
  /\bte adjunto \d+ imagenes(?: extraidas)? del video(?: al que respondes)?,?\s*(?:en orden cronologico)?\.?\s*/gi,
  /\bUsalas para describir lo que se ve[^.\n]*\.\s*/gi,
];

function stripHarnessEcho(text) {
  let value = String(text || '');
  for (const re of HARNESS_ECHO_RES) {
    value = value.replace(re, (m) => (m.startsWith('\n') ? '\n' : ''));
  }
  // A leading "Describe la imagen...:" label is narration, not content.
  value = value.replace(
    /^\s*(?:Describe|Describi|Analiza|Mira)\s+(?:la\s+|el\s+|los\s+|las\s+)?(?:imagen|video|audio|fotograma|imagenes|fotogramas)[^:\n]{0,120}:\s*/i,
    ''
  );
  // A residue made ONLY of a quoted instruction and Whisper markers
  // ("Busca toda la informacion..." [Música]) is a pure echo, not an answer.
  const compact = value.trim();
  if (
    compact &&
    /^"[^"]{4,400}"(?:\s*\[[^\]]{1,40}\])*\s*[.!?]?\s*$/.test(compact) &&
    !/[a-z0-9]/i.test(compact.replace(/"[^"]*"|\[[^\]]*\]/g, ''))
  ) {
    return '';
  }
  return value.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export {
	isMediaInstructionEcho,
	isMediaMetadataEcho,
	stripParadoxicalRefusal,
	stripHarnessEcho,
	ANSWER_META_RE,
	MEDIA_ECHO_PHRASES,
	MEDIA_METADATA_TERMS,
};
