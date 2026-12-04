/**
 * Marker-based ES/EN detector (moved from the Telegram bot harness).
 *
 * Deliberately cheap: word markers plus Spanish punctuation hints. Good enough
 * to pick a TTS voice or a prompt language; not a language-ID library.
 */

const ES_LANG_MARKERS = ['el', 'la', 'los', 'las', 'de', 'del', 'que', 'por', 'para', 'con', 'es', 'son', 'fue', 'fueron', 'muy', 'mas', 'pero', 'como', 'cuando', 'donde', 'gracias', 'hola', 'esta', 'tambien', 'porque', 'unos', 'unas'];

const EN_LANG_MARKERS = ['the', 'and', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'for', 'with', 'you', 'your', 'this', 'that', 'how', 'what', 'very', 'but', 'because', 'thanks', 'hello', 'from', 'an', 'it'];

function langBase(code) {
  return String(code || '').split('-')[0].toLowerCase();
}

function detectTextLanguage(text, fallback) {
  const value = String(text || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ');
  const count = (words) => words.reduce((total, word) =>
    total + (value.match(new RegExp('\\b' + word + '\\b', 'g')) || []).length, 0);
  const es = count(ES_LANG_MARKERS) + (/[áéíóúñ¿¡]/.test(value) ? 2 : 0);
  const en = count(EN_LANG_MARKERS);
  if (es > en + 1) return 'es';
  if (en > es + 1) return 'en';
  return fallback;
}

export {
	langBase,
	detectTextLanguage,
	ES_LANG_MARKERS,
	EN_LANG_MARKERS,
};
