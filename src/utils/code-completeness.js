/**
 * Code/HTML completeness heuristics (moved from the Telegram bot harness).
 *
 * `validateSyntax` (syntax-validator.js) is authoritative but async and
 * process-spawning. These sync checks answer the cheaper question "is this
 * answer structurally unfinished?" so hosts can gate delivery or decide
 * whether a continuation round is worth it.
 */

import { short } from "../policies.js";

function cssBlocksBalanced(text) {
  const styles = Array.from(String(text || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1]).join('\n');
  if (!styles.trim()) return true;
  let depth = 0;
  const clean = styles.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const ch of clean) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function codeCompletionNeeded(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  if (!/(?:```\s*(?:html|js|javascript|py|python|json|css)|<!doctype\s+html|<html\b|^\s*(?:\.|@media|function|const|let|var|def)\b)/im.test(value)) return false;
  if (/<html\b/i.test(value) && !/<\/html>/i.test(value)) return true;
  if (!cssBlocksBalanced(value)) return true;
  const opens = (value.match(/\{/g) || []).length;
  const closes = (value.match(/\}/g) || []).length;
  if (opens > closes) return true;
  const fences = (value.match(/```/g) || []).length;
  return fences % 2 === 1;
}

function looksIncompleteCode(content, format) {
  const s = String(content || '');
  if (/\.\.\.\[contenido truncado\]/i.test(s)) return 'El contenido quedó truncado';
  if (format === 'json') {
    try { JSON.parse(s); return ''; } catch (e) { return 'JSON inválido: ' + short(e.message, 120); }
  }
  if (format === 'js' || format === 'py' || format === 'html' || format === 'csv' || format === 'markdown') {
    const stack = [];
    const pairs = { '{': '}', '[': ']', '(': ')' };
    const close = new Set(['}', ']', ')']);
    let inStr = null, esc = false, lineComment = false, blockComment = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i], nx = s[i + 1];
      if (lineComment) { if (ch === '\n') lineComment = false; continue; }
      if (blockComment) { if (ch === '*' && nx === '/') { blockComment = false; i++; } continue; }
      if (inStr) { if (esc) { esc = false; continue; } if (ch === '\\') { esc = true; continue; } if (ch === inStr) inStr = null; continue; }
      if (ch === '/' && nx === '/' && format !== 'html') { lineComment = true; i++; continue; }
      if (ch === '/' && nx === '*' && format !== 'html') { blockComment = true; i++; continue; }
      if (ch === '"' || ch === '\'' || ch === '`') { inStr = ch; continue; }
      if (pairs[ch]) stack.push(pairs[ch]);
      else if (close.has(ch)) { if (stack[stack.length - 1] === ch) stack.pop(); }
    }
    if (inStr) return 'Código incompleto: cadena sin cerrar';
    if (blockComment) return 'Código incompleto: comentario sin cerrar';
    if (stack.length > 0) return 'Código incompleto: faltan cierres (' + stack.slice(-3).reverse().join('') + ')';
  }
  return '';
}

export {
	cssBlocksBalanced,
	codeCompletionNeeded,
	looksIncompleteCode,
};
