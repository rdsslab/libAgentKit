/**
 * Text preparation for TTS (moved from the Telegram bot harness).
 *
 * Spanish cardinals/decimals written as words, speech-friendly cleanup and
 * sentence-bounded chunking. `lang` is always explicit: the host decides the
 * language (the bot derived it per turn with language-detect).
 */

import { langBase } from './language-detect.js';

const ES_ONES = [
  'cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve',
  'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete',
  'dieciocho', 'diecinueve', 'veinte'
];

const ES_TENS = ['', '', 'veinte', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];

const ES_VEINTI = ['uno', 'dós', 'trés', 'cuatro', 'cinco', 'séis', 'siete', 'ocho', 'nueve'];

const ES_HUNDREDS = [
  '', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos',
  'seiscientos', 'setecientos', 'ochocientos', 'novecientos'
];

function spanishCardinal(value) {
  const n = Math.floor(Math.abs(value));
  if (n < ES_ONES.length) return ES_ONES[n];
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    if (tens === 2 && ones > 0) return 'veinti' + ES_VEINTI[ones - 1];
    return ones ? ES_TENS[tens] + ' y ' + ES_ONES[ones] : ES_TENS[tens];
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rest = n % 100;
    return (hundreds === 1 ? 'ciento' : ES_HUNDREDS[hundreds]) + (rest ? ' ' + spanishCardinal(rest) : '');
  }
  if (n < 1000000) {
    const thousands = Math.floor(n / 1000);
    const rest = n % 1000;
    return (thousands === 1 ? 'mil' : spanishCardinal(thousands) + ' mil') + (rest ? ' ' + spanishCardinal(rest) : '');
  }
  if (n < 1000000000) {
    const millions = Math.floor(n / 1000000);
    const rest = n % 1000000;
    return (millions === 1 ? 'un millón' : spanishCardinal(millions) + ' millones') + (rest ? ' ' + spanishCardinal(rest) : '');
  }
  return String(value);
}

function numbersForSpeech(text, lang) {
  if (langBase(lang || 'es') !== 'es') return String(text || '');
  return String(text || '').replace(/(?<![\w:.])\d+(?:[.,]\d+|\.\d{3})*(?![\w:]|\.\d)/g, (match) => {
    const raw = match.replace(/\s/g, '');
    const comma = raw.lastIndexOf(',');
    let integerPart = raw;
    let decimals = '';
    if (comma >= 0) {
      integerPart = raw.slice(0, comma);
      decimals = raw.slice(comma + 1);
    } else {
      // A single dot with 1/2/4+ digits is a decimal; 3 digits group thousands.
      const dot = raw.lastIndexOf('.');
      if (dot >= 0 && raw.split('.').length === 2 && raw.length - dot - 1 !== 3) {
        integerPart = raw.slice(0, dot);
        decimals = raw.slice(dot + 1);
      }
    }
    integerPart = integerPart.replace(/\./g, '');
    if (!/^\d+$/.test(integerPart) || !/^\d*$/.test(decimals)) return raw;
    const n = Number(integerPart);
    if (!Number.isSafeInteger(n) || n > 999999999) return raw;
    let spoken = spanishCardinal(n);
    if (decimals) spoken += ' coma ' + decimals.split('').map((d) => ES_ONES[Number(d)]).join(' ');
    return spoken;
  });
}

function cleanForSpeech(text, lang) {
  return numbersForSpeech(String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' enlace ')
    .replace(/[*_#>|~]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n'), lang)
    .trim();
}

function splitSentences(text, maxLen) {
  const out = [];
  const sentences = text.match(/[^.!?]+[.!?]*/g) || [text];
  let current = '';
  for (const raw of sentences) {
    let sentence = raw.trim();
    if (!sentence) continue;
    while (sentence.length > maxLen) {
      if (current) {
        out.push(current);
        current = '';
      }
      let cut = sentence.lastIndexOf(' ', maxLen);
      if (cut < maxLen * 0.6) cut = maxLen;
      out.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trim();
    }
    if (!sentence) continue;
    if (current && current.length + 1 + sentence.length > maxLen) {
      out.push(current);
      current = sentence;
    } else {
      current = current ? current + ' ' + sentence : sentence;
    }
  }
  if (current) out.push(current);
  return out;
}

function splitForSpeech(text, maxLen) {
  const paragraphs = String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks = [];
  let current = '';
  for (const para of paragraphs) {
    const parts = splitSentences(para, maxLen);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!current) {
        current = part;
        continue;
      }
      const sep = i === 0 ? '\n\n' : ' ';
      if (current.length + sep.length + part.length <= maxLen) {
        current += sep + part;
      } else {
        chunks.push(current);
        current = part;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export {
	spanishCardinal,
	numbersForSpeech,
	cleanForSpeech,
	splitSentences,
	splitForSpeech,
};
