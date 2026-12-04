/**
 * Exact rational arithmetic evaluator (moved from the Telegram bot harness).
 *
 * No eval, no Function, no globals, no state kept between calls: every
 * expression becomes a bounded AST, is evaluated with BigInt fractions and the
 * AST is released when the call returns. Powers/roots are exact when possible
 * and rejected when unbounded.
 *
 * Host surface:
 *   - runCalculateTool({ expression | program, explain }) -> tool result
 *   - tryMathAnswer(text) / tryMathExplanation(text) -> '' | exact string
 *   - wantsMathSteps(text), normalizeMathText(text), formatMathValue(value)
 *   - mathTokenize/mathParse/mathEval for custom pipelines.
 */

// Exact rational arithmetic. No eval, no Function, no globals, no state kept
// between turns: every expression becomes a bounded AST, is evaluated with
// BigInt fractions, and the AST is released when the function returns.
const MATH_MAX_TOKENS = 120;
const MATH_MAX_STEPS = 32;
const MATH_MAX_EXP = 64n;
const MATH_MAX_ABS = 10n ** 30n;
const MATH_DECIMAL_DIGITS = 18;
const MATH_MAX_EXPLAIN_STEPS = 10;

const WORD_NUMBERS = {
  cero: 0, un: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
  trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17,
  dieciocho: 18, diecinueve: 19, veinte: 20, treinta: 30, cuarenta: 40,
  cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  cien: 100, mil: 1000
};

function mathAbs(value) { return value < 0n ? -value : value; }
function mathGcd(a, b) {
  a = mathAbs(a); b = mathAbs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a || 1n;
}

// A reduced fraction is the exact value. Bounded magnitude prevents a tiny
// expression such as 9^9^9 from allocating an unbounded BigInt.
function mathFrac(n, d = 1n) {
  n = BigInt(n); d = BigInt(d);
  if (d === 0n) throw new Error('division por cero');
  if (d < 0n) { n = -n; d = -d; }
  const g = mathGcd(n, d);
  n /= g; d /= g;
  if (mathAbs(n) > MATH_MAX_ABS || d > MATH_MAX_ABS) throw new Error('numero demasiado grande');
  return { n, d };
}
function fracNeg(a) { return mathFrac(-a.n, a.d); }
function fracAdd(a, b) { return mathFrac(a.n * b.d + b.n * a.d, a.d * b.d); }
function fracSub(a, b) { return mathFrac(a.n * b.d - b.n * a.d, a.d * b.d); }
function fracMul(a, b) { return mathFrac(a.n * b.n, a.d * b.d); }
function fracInv(a) {
  if (a.n === 0n) throw new Error('division por cero');
  return mathFrac(a.d, a.n);
}
function fracDiv(a, b) { return fracMul(a, fracInv(b)); }
function fracPow(a, exp) {
  if (exp < 0n) return fracPow(fracInv(a), -exp);
  if (exp > MATH_MAX_EXP) throw new Error('exponente demasiado grande');
  let out = mathFrac(1n);
  let base = a;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) out = fracMul(out, base);
    e >>= 1n;
    if (e) base = fracMul(base, base);
  }
  return out;
}
function fracFloor(a) {
  let q = a.n / a.d;
  if (a.n < 0n && a.n % a.d !== 0n) q -= 1n;
  return q;
}
function fracMod(a, b) { return fracSub(a, fracMul(fracFloor(fracDiv(a, b)), b)); }
function fracCompare(a, b) {
  const diff = a.n * b.d - b.n * a.d;
  return diff > 0n ? 1 : diff < 0n ? -1 : 0;
}
function bigIntSqrt(value) {
  if (value < 0n) throw new Error('raiz de numero negativo');
  if (value < 2n) return value;
  let x = 1n << (BigInt(value.toString(2).length + 1) / 2n);
  while (true) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}
function fracSqrt(a) {
  if (a.n < 0n) throw new Error('raiz de numero negativo');
  const rn = bigIntSqrt(a.n);
  const rd = bigIntSqrt(a.d);
  if (rn * rn === a.n && rd * rd === a.d) return mathFrac(rn, rd);
  // Non-perfect roots are approximate and explicitly marked as such.
  const scale = 10n ** 12n;
  const scaled = (a.n * scale * scale) / a.d;
  return mathFrac(bigIntSqrt(scaled), scale);
}

function mathValue(f, approx = false) { return { f, approx: !!approx }; }
function valueAdd(a, b) { return mathValue(fracAdd(a.f, b.f), a.approx || b.approx); }
function valueSub(a, b) { return mathValue(fracSub(a.f, b.f), a.approx || b.approx); }
function valueMul(a, b) { return mathValue(fracMul(a.f, b.f), a.approx || b.approx); }
function valueDiv(a, b) { return mathValue(fracDiv(a.f, b.f), a.approx || b.approx); }

// Compact exact rendering for an explanation step. Never uses floating point.
function inlineMathValue(value) {
  const body = value.f.d === 1n
    ? value.f.n.toString()
    : value.f.n.toString() + '/' + value.f.d.toString();
  return (value.approx ? '≈ ' : '') + body;
}
function pushMathStep(steps, text) {
  if (Array.isArray(steps) && steps.length < MATH_MAX_EXPLAIN_STEPS) steps.push(text);
}

function parseDecimalFraction(raw) {
  const text = String(raw || '').trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw new Error('numero no permitido');
  const negative = text[0] === '-';
  const parts = (negative ? text.slice(1) : text).split('.');
  const digits = parts[1] ? parts[1].length : 0;
  const numerator = BigInt(parts.join('') || '0');
  return mathFrac(negative ? -numerator : numerator, 10n ** BigInt(digits));
}

function mathTokenize(expression) {
  const text = String(expression || '');
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      tokens.push({ t: 'num', v: parseDecimalFraction(text.slice(i, j)) });
      i = j;
    } else if (/[a-z]/.test(ch)) {
      let j = i;
      while (j < text.length && /[a-z0-9]/.test(text[j])) j++;
      tokens.push({ t: 'id', v: text.slice(i, j) });
      i = j;
    } else if ('+-*/^%=(),'.includes(ch)) {
      tokens.push({ t: ch });
      i++;
    } else {
      throw new Error('caracter no permitido');
    }
    if (tokens.length > MATH_MAX_TOKENS) throw new Error('expresion demasiado larga');
  }
  return tokens;
}

function mathHasVariable(node) {
  if (!Array.isArray(node)) return false;
  if (node[0] === 'var') return true;
  return node.slice(2).some((part) => mathHasVariable(part));
}

function mathParse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const parseExpr = () => {
    let node = parseTerm();
    while (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = peek().t; pos++;
      node = ['bin', op, node, parseTerm()];
    }
    return node;
  };
  const parseTerm = () => {
    let node = parsePower();
    while (peek()) {
      const t = peek().t;
      if (t === '*' || t === '/' || t === '%') {
        pos++; node = ['bin', t, node, parsePower()];
      } else if (t === 'num' || t === 'id' || t === '(' || t === '[') {
        // Implicit product: "2x", "3(4+1)", "2 raiz(9)".
        node = ['bin', '*', node, parsePower()];
      } else break;
    }
    return node;
  };
  const parsePower = () => {
    const base = parseUnary();
    if (peek() && peek().t === '^') {
      pos++;
      return ['bin', '^', base, parseUnary()];
    }
    return base;
  };
  const parseUnary = () => {
    if (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = peek().t; pos++;
      return ['un', op, parseUnary()];
    }
    if (peek() && peek().t === 'id' && (peek().v === 'sqrt' || peek().v === 'abs')) {
      const name = peek().v; pos++;
      return ['call', name, parseUnary()];
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const token = peek();
    if (!token) throw new Error('expresion incompleta');
    if (token.t === 'num') { pos++; return ['num', token.v]; }
    if (token.t === 'id') {
      if (token.v !== 'x') throw new Error('variable no permitida');
      pos++; return ['var'];
    }
    if (token.t === '(' || token.t === '[') {
      const close = token.t === '(' ? ')' : ']';
      pos++;
      const node = parseExpr();
      if (!peek() || peek().t !== close) throw new Error('parentesis sin cerrar');
      pos++;
      return node;
    }
    throw new Error('token inesperado');
  };
  const ast = parseExpr();
  if (pos !== tokens.length) throw new Error('expresion sobrante');
  return ast;
}

function mathEval(node, x, steps) {
  switch (node[0]) {
    case 'num': return mathValue(node[1]);
    case 'var': return x;
    case 'un': {
      const value = mathEval(node[2], x, steps);
      if (node[1] !== '-') return value;
      const out = mathValue(fracNeg(value.f), value.approx);
      pushMathStep(steps, '-' + inlineMathValue(value) + ' = ' + inlineMathValue(out));
      return out;
    }
    case 'bin': {
      const a = mathEval(node[2], x, steps);
      const b = mathEval(node[3], x, steps);
      let out;
      switch (node[1]) {
        case '+': out = valueAdd(a, b); break;
        case '-': out = valueSub(a, b); break;
        case '*': out = valueMul(a, b); break;
        case '/': out = valueDiv(a, b); break;
        case '%': out = mathValue(fracMod(a.f, b.f), a.approx || b.approx); break;
        case '^': {
          if (a.approx || b.approx || b.f.d !== 1n) throw new Error('exponente no entero');
          out = mathValue(fracPow(a.f, b.f.n));
          break;
        }
        default: throw new Error('operador no permitido');
      }
      pushMathStep(steps, inlineMathValue(a) + ' ' + node[1] + ' ' + inlineMathValue(b) +
        ' = ' + inlineMathValue(out));
      return out;
    }
    case 'call': {
      const value = mathEval(node[2], x, steps);
      let out;
      if (node[1] === 'abs') {
        out = mathValue(mathFrac(mathAbs(value.f.n), value.f.d), value.approx);
      } else if (node[1] === 'sqrt') {
        if (mathHasVariable(node[2])) throw new Error('raiz con variable');
        const root = fracSqrt(value.f);
        const exact = fracCompare(fracMul(root, root), value.f) === 0;
        out = mathValue(root, !exact || value.approx);
      } else {
        throw new Error('funcion no permitida');
      }
      pushMathStep(steps, node[1] + '(' + inlineMathValue(value) + ') = ' + inlineMathValue(out));
      return out;
    }
    default: throw new Error('nodo no permitido');
  }
}

function solveLinearEquation(leftText, rightText, steps) {
  const left = mathParse(mathTokenize(leftText));
  const right = mathParse(mathTokenize(rightText));
  if (mathHasVariable(left) && mathHasVariable(right)) {
    // Both sides may use x; the coefficient test below still applies.
  }
  const difference = (x) => valueSub(
    mathEval(left, mathValue(mathFrac(x))),
    mathEval(right, mathValue(mathFrac(x)))
  );
  const g0 = difference(0n);
  const g1 = difference(1n);
  const g2 = difference(2n);
  if (g0.approx || g1.approx || g2.approx) throw new Error('ecuacion no lineal');
  const a = fracSub(g1.f, g0.f);
  if (fracCompare(a, fracSub(g2.f, g1.f)) !== 0) throw new Error('ecuacion no lineal');
  if (a.n === 0n) throw new Error('solucion no unica');
  const result = mathValue(fracDiv(fracNeg(g0.f), a));
  if (fracCompare(mathEval(left, result).f, mathEval(right, result).f) !== 0) {
    throw new Error('solucion no verificada');
  }
  if (Array.isArray(steps)) {
    pushMathStep(steps, 'Llevo todo a un lado: (' + leftText.trim() + ') - (' + rightText.trim() + ') = 0');
    pushMathStep(steps, 'En x=0: ' + inlineMathValue(g0) + '; en x=1: ' + inlineMathValue(g1) +
      '; en x=2: ' + inlineMathValue(g2));
    pushMathStep(steps, 'Coeficiente de x: ' + inlineMathValue(mathValue(a)) +
      '; termino independiente: ' + inlineMathValue(g0));
    pushMathStep(steps, 'x = -(' + inlineMathValue(g0) + ') / ' + inlineMathValue(mathValue(a)) +
      ' = ' + inlineMathValue(result));
    pushMathStep(steps, 'Verificacion: ' + inlineMathValue(mathEval(left, result)) + ' = ' +
      inlineMathValue(mathEval(right, result)));
  }
  return result;
}

function fracDecimal(value, digits = MATH_DECIMAL_DIGITS) {
  const negative = value.n < 0n;
  const scale = 10n ** BigInt(digits);
  let whole = mathAbs(value.n) / value.d;
  const remainder = mathAbs(value.n) % value.d;
  let part = (remainder * scale * 2n + value.d) / (value.d * 2n);
  if (part >= scale) { whole += 1n; part = 0n; }
  let out = whole.toString();
  if (part) {
    const decimals = part.toString().padStart(digits, '0').replace(/0+$/, '');
    if (decimals) out += '.' + decimals;
  }
  return (negative && (whole !== 0n || part !== 0n) ? '-' : '') + out;
}

function formatMathValue(value) {
  if (value.approx) return '≈ ' + fracDecimal(value.f, 12) + ' (aproximado).';
  if (value.f.d === 1n) return value.f.n.toString() + '.';
  return value.f.n.toString() + '/' + value.f.d.toString() +
    ' (' + fracDecimal(value.f) + ').';
}

// Natural Spanish phrasing -> a small ASCII expression. Unknown words survive
// and make the tokenizer fail, so prose never becomes a maths answer.
function normalizeMathText(value) {
  let text = String(value || '').trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[¿?¡!]+/g, ' ')
    .replace(/\s+/g, ' ');
  // Drop a trailing instruction that does not change the arithmetic, e.g.
  // "calcula 2^20 y dime solo el resultado" or "2 elevado a 20 usando pasos".
  // Requests that say "explica"/"paso a paso" are handled by tryMathExplanation,
  // which strips them first and then reuses this normalizer.
  text = text.replace(/\s+(?:y\s+)?(?:dime|di me|indicame|muestra|escribe|responde)(?:\s+(?:solo|solamente|unicamente))?(?:\s+(?:el\s+)?(?:resultado|respuesta|valor))?\s*$/, '');
  text = text.replace(/\s+(?:usando\s+pasos|paso a paso|por favor|gracias)\s*$/, '');
  text = text.replace(/\b(?:por favor|dime|di me|calcula|calculame|cuanto es|cuando es|cual es|que es|resuelve|resultado de|suma)\b/g, ' ');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*,\s*(\d+)\b/g, '$1.$2');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s+por ciento de\s+(\d+(?:\.\d+)?)/g, '($1/100)*$2');
  text = text.replace(/\b(\d+(?:\.\d+)?)%\s+de\s+(\d+(?:\.\d+)?)/g, '($1/100)*$2');
  text = text.replace(/\braiz cuadrada de\s+(\d+(?:\.\d+)?)/g, 'sqrt($1)');
  text = text.replace(/\braiz de\s+(\d+(?:\.\d+)?)/g, 'sqrt($1)');
  text = text.replace(/\belevado a\b/g, '^')
    .replace(/\bal cuadrado\b/g, '^2')
    .replace(/\bal cubo\b/g, '^3');
  text = text.replace(/\bmultiplicado por\b|\bpor\b/g, '*')
    .replace(/\bdividido entre\b|\bdividido por\b|\bentre\b/g, '/')
    .replace(/\bmas\b/g, '+')
    .replace(/\bmenos\b/g, '-');
  text = text.replace(/(\d)\s+y\s+(?=\d)/g, '$1 + ');
  for (const word of Object.keys(WORD_NUMBERS).sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp('\\b' + word + '\\b', 'g'), String(WORD_NUMBERS[word]));
  }
  return text.replace(/\s+/g, ' ').trim();
}

function tryMathAnswer(text) {
  const expression = normalizeMathText(text);
  if (!expression || expression.length > 160) return '';
  if (!/\d/.test(expression)) return '';
  const isEquation = expression.includes('=');
  if (!isEquation && !/[+\-*/^%]/.test(expression) && !/\b(?:sqrt|abs)\s*\(/.test(expression)) {
    return '';
  }
  try {
    let value;
    if (isEquation) {
      const sides = expression.split('=');
      if (sides.length !== 2) return '';
      value = solveLinearEquation(sides[0], sides[1]);
    } else {
      value = mathEval(mathParse(mathTokenize(expression)), mathValue(mathFrac(0n)));
    }
    return formatMathValue(value);
  } catch (_) {
    return '';
  }
}

// v251: "explicame paso a paso..." must not go to a small model that invents
// intermediate arithmetic. The same exact evaluator records its own steps and
// the harness renders them. The trace is local, capped and discarded on return.
const MATH_STEPS_RE = /\b(?:explicame|explica|explique|explicalo|explicarlo|paso a paso|los pasos|muestrame los pasos|muestrame|detallame|detalla|como se hace|como hacer|como se resuelve|como resolver|como se calcula|como calcular|como se obtiene|como obtener)\b/;
const MATH_GENERIC_GUIDE =
  'Dime la operacion concreta y te muestro los pasos exactos. ' +
  'Orden: 1) parentesis, 2) potencias y raices, 3) multiplicacion y division, ' +
  '4) suma y resta. Trabajo con fracciones exactas y las reduzco. ' +
  'En ecuaciones lineales agrupo los terminos con x, despejo y verifico.';

const MATH_TOPIC_RE = /\b(?:operacion|operaciones|matematica|matematicas|algebra|algebraica|algebraicas|ecuacion|ecuaciones|calculo|suma|resta|multiplicacion|division|raiz|potencia|potencias|fraccion|fracciones|porcentaje)\b/;
function wantsMathSteps(text) {
  const clean = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return MATH_STEPS_RE.test(clean) && (/\d/.test(clean) || MATH_TOPIC_RE.test(clean));
}

function normalizeMathExplanationText(text) {
  let clean = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[¿?¡!]+/g, ' ').replace(/\s+/g, ' ');
  clean = clean.replace(/\b(?:por favor|me puedes|puedes|podrias|quisiera|quiero que|necesito que)\b/g, ' ');
  clean = clean.replace(/\b(?:explicame|explica|explique|explicalo|explicarlo|muestrame|muestralo|detallame|detalla|paso a paso|los pasos|muestrame los pasos)\b/g, ' ');
  clean = clean.replace(/\b(?:como (?:se )?(?:hace|hacer|resuelve|resolver|calcula|calcular|obtiene|obtener)|y luego|luego)\b/g, ' ');
  clean = clean.replace(/\b(?:matematica|matematicas|algebraica|algebra|operacion|operaciones|ejemplo)\b/g, ' ');
  return normalizeMathText(clean);
}

function tryMathExplanation(text) {
  if (!wantsMathSteps(text)) return '';
  const original = String(text || '');
  if (!/\d|[a-z]/.test(original.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase())) {
    return MATH_GENERIC_GUIDE;
  }
  if (!/\d/.test(normalizeMathText(original))) return MATH_GENERIC_GUIDE;
  const expression = normalizeMathExplanationText(original);
  if (!expression || expression.length > 160) return MATH_GENERIC_GUIDE;
  const isEquation = expression.includes('=');
  if (!isEquation && !/[+\-*/^%]/.test(expression) && !/\b(?:sqrt|abs)\s*\(/.test(expression)) {
    return MATH_GENERIC_GUIDE;
  }
  const steps = [];
  try {
    let value;
    if (isEquation) {
      const sides = expression.split('=');
      if (sides.length !== 2) return MATH_GENERIC_GUIDE;
      value = solveLinearEquation(sides[0], sides[1], steps);
    } else {
      value = mathEval(mathParse(mathTokenize(expression)), mathValue(mathFrac(0n)), steps);
    }
    if (!steps.length) return formatMathValue(value);
    return 'Resultado: ' + formatMathValue(value) + '\nPasos:\n' +
      steps.map((s, i) => (i + 1) + '. ' + s).join('\n');
  } catch (_) {
    return MATH_GENERIC_GUIDE;
  }
}

// The model may emit a small, validated program instead of prose. It is not
// JavaScript text: only whitelisted operations and literal numbers are allowed.
// The environment is local to the call and is dropped as soon as it returns,
// so a thousand requests cannot grow the harness heap.
const MATH_PROGRAM_OPS = new Set(['const', 'add', 'sub', 'mul', 'div', 'pow', 'sqrt', 'abs', 'neg', 'mod', 'result']);
function runMathProgram(program) {
  const steps = Array.isArray(program) ? program : [];
  if (!steps.length || steps.length > MATH_MAX_STEPS) throw new Error('programa vacio o demasiado largo');
  const scope = Object.create(null);
  let result = null;
  for (const step of steps) {
    if (!step || typeof step !== 'object') throw new Error('paso no valido');
    const op = String(step.op || '').toLowerCase();
    if (!MATH_PROGRAM_OPS.has(op)) throw new Error('operacion no permitida');
    const args = Array.isArray(step.args)
      ? step.args.slice()
      : [];
    if (op === 'const' && step.value !== undefined) args.push(step.value);
    const values = args.map((arg) => {
      if (typeof arg === 'string' && Object.prototype.hasOwnProperty.call(scope, arg)) return scope[arg];
      return mathValue(parseDecimalFraction(arg));
    });
    if (op === 'const') {
      const name = String(step.name || '').trim();
      if (!/^[a-z][a-z0-9_]{0,20}$/.test(name) || values.length !== 1) throw new Error('constante no valida');
      scope[name] = values[0];
      continue;
    }
    let value;
    switch (op) {
      case 'add': value = values.reduce(valueAdd); break;
      case 'sub': value = values.reduce(valueSub); break;
      case 'mul': value = values.reduce(valueMul); break;
      case 'div': value = values.reduce(valueDiv); break;
      case 'pow': {
        if (values[1].f.d !== 1n) throw new Error('exponente no entero');
        value = mathValue(fracPow(values[0].f, values[1].f.n), values[0].approx || values[1].approx);
        break;
      }
      case 'sqrt': {
        const root = fracSqrt(values[0].f);
        const squared = fracMul(root, root);
        value = mathValue(root, !values[0].approx && fracCompare(squared, values[0].f) !== 0);
        break;
      }
      case 'abs': value = mathValue(mathFrac(mathAbs(values[0].f.n), values[0].f.d), values[0].approx); break;
      case 'neg': value = mathValue(fracNeg(values[0].f), values[0].approx); break;
      case 'mod': value = mathValue(fracMod(values[0].f, values[1].f), values[0].approx || values[1].approx); break;
      case 'result': value = values[0]; break;
      default: throw new Error('operacion no ejecutable');
    }
    if (op === 'result' || step.name) {
      result = value;
      if (step.name) scope[String(step.name)] = value;
    }
  }
  if (!result) throw new Error('sin resultado');
  return formatMathValue(result);
}

function runCalculateTool(args) {
  try {
    const expression = String((args && args.expression) || '').trim();
    let result = '';
    if (expression) {
      result = args.explain === true
        ? (tryMathExplanation('explicame ' + expression) || tryMathAnswer(expression))
        : tryMathAnswer(expression);
    }
    else if (args && Array.isArray(args.program)) result = runMathProgram(args.program);
    else return { ok: false, error: 'Falta expression o program' };
    if (!result) return { ok: false, error: 'Operacion no reconocida o resultado no exacto' };
    return {
      ok: true,
      result: result,
      note: 'Resultado calculado por el harness con aritmetica exacta. Respondelo tal cual, sin recalcularlo.'
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

export {
	runCalculateTool,
	tryMathAnswer,
	tryMathExplanation,
	wantsMathSteps,
	normalizeMathText,
	normalizeMathExplanationText,
	formatMathValue,
	solveLinearEquation,
	mathTokenize,
	mathParse,
	mathEval,
	runMathProgram,
};
