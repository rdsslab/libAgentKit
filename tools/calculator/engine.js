/**
 * Exact rational arithmetic engine (ported from libAgentKit v0.8.3
 * `src/math-exact.js`, MIT). Bounded AST + BigInt fractions: no eval, no
 * Function, no state between calls; powers/roots are exact when possible and
 * rejected when unbounded.
 *
 * Ported on purpose: the deterministic interceptor (`tryMathAnswer`,
 * `wantsMathSteps`, word-number normalization) was NOT ported — the model
 * decides when to call the tool (v2 §4). Error messages are neutral English
 * (H16 lesson: model-facing text must not be language-specific).
 */

const MAX_TOKENS = 120;
const MAX_STEPS = 32;
const MAX_EXP = 64n;
const MAX_ABS = 10n ** 30n;
const DECIMAL_DIGITS = 18;
const MAX_EXPLAIN_STEPS = 10;

const abs = (v) => (v < 0n ? -v : v);

function gcd(a, b) {
  a = abs(a); b = abs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a || 1n;
}

/** Reduced fraction is the exact value; bounded magnitude blocks 9^9^9. */
function frac(n, d = 1n) {
  n = BigInt(n); d = BigInt(d);
  if (d === 0n) throw new Error("division by zero");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d);
  n /= g; d /= g;
  if (abs(n) > MAX_ABS || d > MAX_ABS) throw new Error("number too large");
  return { n, d };
}
const neg = (a) => frac(-a.n, a.d);
const add = (a, b) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a, b) => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => frac(a.n * b.n, a.d * b.d);
const inv = (a) => (a.n === 0n ? (() => { throw new Error("division by zero"); })() : frac(a.d, a.n));
const div = (a, b) => mul(a, inv(b));
function pow(a, exp) {
  if (exp < 0n) return pow(inv(a), -exp);
  if (exp > MAX_EXP) throw new Error("exponent too large");
  let out = frac(1n);
  let base = a;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) out = mul(out, base);
    e >>= 1n;
    if (e) base = mul(base, base);
  }
  return out;
}
function floor(a) {
  let q = a.n / a.d;
  if (a.n < 0n && a.n % a.d !== 0n) q -= 1n;
  return q;
}
const mod = (a, b) => sub(a, mul(frac(floor(div(a, b))), b));
function compare(a, b) {
  const diff = a.n * b.d - b.n * a.d;
  return diff > 0n ? 1 : diff < 0n ? -1 : 0;
}
function intSqrt(value) {
  if (value < 0n) throw new Error("square root of negative number");
  if (value < 2n) return value;
  let x = 1n << (BigInt(value.toString(2).length + 1) / 2n);
  for (;;) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}
function sqrt(a) {
  if (a.n < 0n) throw new Error("square root of negative number");
  const rn = intSqrt(a.n);
  const rd = intSqrt(a.d);
  if (rn * rn === a.n && rd * rd === a.d) return frac(rn, rd);
  // Non-perfect roots are approximate and explicitly marked as such.
  const scale = 10n ** 12n;
  return frac(intSqrt((a.n * scale * scale) / a.d), scale);
}

const value = (f, approx = false) => ({ f, approx: !!approx });
const vAdd = (a, b) => value(add(a.f, b.f), a.approx || b.approx);
const vSub = (a, b) => value(sub(a.f, b.f), a.approx || b.approx);
const vMul = (a, b) => value(mul(a.f, b.f), a.approx || b.approx);
const vDiv = (a, b) => value(div(a.f, b.f), a.approx || b.approx);

const inline = (v) => {
  const body = v.f.d === 1n ? v.f.n.toString() : `${v.f.n}/${v.f.d}`;
  return (v.approx ? "≈ " : "") + body;
};
const step = (steps, text) => {
  if (Array.isArray(steps) && steps.length < MAX_EXPLAIN_STEPS) steps.push(text);
};

function parseDecimal(raw) {
  const text = String(raw ?? "").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw new Error("number not allowed");
  const negative = text[0] === "-";
  const parts = (negative ? text.slice(1) : text).split(".");
  const digits = parts[1] ? parts[1].length : 0;
  const numerator = BigInt(parts.join("") || "0");
  return frac(negative ? -numerator : numerator, 10n ** BigInt(digits));
}

export function tokenize(expression) {
  const text = String(expression ?? "");
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j += 1;
      tokens.push({ t: "num", v: parseDecimal(text.slice(i, j)) });
      i = j;
    } else if (/[a-z]/.test(ch)) {
      let j = i;
      while (j < text.length && /[a-z0-9]/.test(text[j])) j += 1;
      tokens.push({ t: "id", v: text.slice(i, j) });
      i = j;
    } else if ("+-*/^%=(),".includes(ch)) {
      tokens.push({ t: ch });
      i += 1;
    } else {
      throw new Error("character not allowed");
    }
    if (tokens.length > MAX_TOKENS) throw new Error("expression too long");
  }
  return tokens;
}

function hasVariable(node) {
  if (!Array.isArray(node)) return false;
  if (node[0] === "var") return true;
  return node.slice(2).some((part) => hasVariable(part));
}

export function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const parseExpr = () => {
    let node = parseTerm();
    while (peek() && (peek().t === "+" || peek().t === "-")) {
      const op = peek().t; pos += 1;
      node = ["bin", op, node, parseTerm()];
    }
    return node;
  };
  const parseTerm = () => {
    let node = parsePower();
    while (peek()) {
      const t = peek().t;
      if (t === "*" || t === "/" || t === "%") {
        pos += 1; node = ["bin", t, node, parsePower()];
      } else if (t === "num" || t === "id" || t === "(") {
        node = ["bin", "*", node, parsePower()]; // implicit product: 2x, 3(4+1)
      } else break;
    }
    return node;
  };
  const parsePower = () => {
    const base = parseUnary();
    if (peek() && peek().t === "^") {
      pos += 1;
      return ["bin", "^", base, parseUnary()];
    }
    return base;
  };
  const parseUnary = () => {
    if (peek() && (peek().t === "+" || peek().t === "-")) {
      const op = peek().t; pos += 1;
      return ["un", op, parseUnary()];
    }
    if (peek() && peek().t === "id" && (peek().v === "sqrt" || peek().v === "abs")) {
      const name = peek().v; pos += 1;
      return ["call", name, parseUnary()];
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const token = peek();
    if (!token) throw new Error("incomplete expression");
    if (token.t === "num") { pos += 1; return ["num", token.v]; }
    if (token.t === "id") {
      if (token.v !== "x") throw new Error("variable not allowed");
      pos += 1; return ["var"];
    }
    if (token.t === "(") {
      // 1.23.1: el tokenizer solo emite "(" — las ramas "["/"]" eran código muerto.
      pos += 1;
      const node = parseExpr();
      if (!peek() || peek().t !== ")") throw new Error("unclosed parenthesis");
      pos += 1;
      return node;
    }
    throw new Error("unexpected token");
  };
  const ast = parseExpr();
  if (pos !== tokens.length) throw new Error("trailing expression");
  return ast;
}

export function evaluate(node, x, steps) {
  switch (node[0]) {
    case "num": return value(node[1]);
    case "var": return x;
    case "un": {
      const v = evaluate(node[2], x, steps);
      if (node[1] !== "-") return v;
      const out = value(neg(v.f), v.approx);
      step(steps, `-${inline(v)} = ${inline(out)}`);
      return out;
    }
    case "bin": {
      const a = evaluate(node[2], x, steps);
      const b = evaluate(node[3], x, steps);
      let out;
      switch (node[1]) {
        case "+": out = vAdd(a, b); break;
        case "-": out = vSub(a, b); break;
        case "*": out = vMul(a, b); break;
        case "/": out = vDiv(a, b); break;
        case "%": out = value(mod(a.f, b.f), a.approx || b.approx); break;
        case "^": {
          if (a.approx || b.approx || b.f.d !== 1n) throw new Error("exponent must be an integer");
          out = value(pow(a.f, b.f.n));
          break;
        }
        default: throw new Error("operator not allowed");
      }
      step(steps, `${inline(a)} ${node[1]} ${inline(b)} = ${inline(out)}`);
      return out;
    }
    case "call": {
      const v = evaluate(node[2], x, steps);
      let out;
      if (node[1] === "abs") {
        out = value(frac(abs(v.f.n), v.f.d), v.approx);
      } else if (node[1] === "sqrt") {
        if (hasVariable(node[2])) throw new Error("square root with variable");
        const root = sqrt(v.f);
        const exact = compare(mul(root, root), v.f) === 0;
        out = value(root, !exact || v.approx);
      } else {
        throw new Error("function not allowed");
      }
      step(steps, `${node[1]}(${inline(v)}) = ${inline(out)}`);
      return out;
    }
    default: throw new Error("node not allowed");
  }
}

function solveLinearEquation(leftText, rightText, steps) {
  const left = parse(tokenize(leftText));
  const right = parse(tokenize(rightText));
  const difference = (x) => vSub(
    evaluate(left, value(frac(x))),
    evaluate(right, value(frac(x))),
  );
  const g0 = difference(0n);
  const g1 = difference(1n);
  const g2 = difference(2n);
  if (g0.approx || g1.approx || g2.approx) throw new Error("not a linear equation");
  const a = sub(g1.f, g0.f);
  if (compare(a, sub(g2.f, g1.f)) !== 0) throw new Error("not a linear equation");
  if (a.n === 0n) throw new Error("no unique solution");
  const result = value(div(neg(g0.f), a));
  if (compare(evaluate(left, result).f, evaluate(right, result).f) !== 0) {
    throw new Error("solution not verified");
  }
  if (Array.isArray(steps)) {
    step(steps, `Bring to one side: (${leftText.trim()}) - (${rightText.trim()}) = 0`);
    step(steps, `At x=0: ${inline(g0)}; at x=1: ${inline(g1)}; at x=2: ${inline(g2)}`);
    step(steps, `Coefficient of x: ${inline(value(a))}; constant term: ${inline(g0)}`);
    step(steps, `x = -(${inline(g0)}) / ${inline(value(a))} = ${inline(result)}`);
    step(steps, `Verification: ${inline(evaluate(left, result))} = ${inline(evaluate(right, result))}`);
  }
  return result;
}

function decimal(f, digits = DECIMAL_DIGITS) {
  const negative = f.n < 0n;
  const scale = 10n ** BigInt(digits);
  let whole = abs(f.n) / f.d;
  const remainder = abs(f.n) % f.d;
  let part = (remainder * scale * 2n + f.d) / (f.d * 2n);
  if (part >= scale) { whole += 1n; part = 0n; }
  let out = whole.toString();
  if (part) {
    const decimals = part.toString().padStart(digits, "0").replace(/0+$/, "");
    if (decimals) out += `.${decimals}`;
  }
  return (negative && (whole !== 0n || part !== 0n) ? "-" : "") + out;
}

export function formatValue(v) {
  if (v.approx) return `≈ ${decimal(v.f, 12)} (approximate)`;
  if (v.f.d === 1n) return `${v.f.n}`;
  return `${v.f.n}/${v.f.d} (${decimal(v.f)})`;
}

// Whitelisted-operation program (not JavaScript text). The scope is local to
// the call and dropped on return.
const PROGRAM_OPS = new Set(["const", "add", "sub", "mul", "div", "pow", "sqrt", "abs", "neg", "mod", "result"]);
export function runProgram(program) {
  const steps = Array.isArray(program) ? program : [];
  if (!steps.length || steps.length > MAX_STEPS) throw new Error("program empty or too long");
  const scope = Object.create(null);
  let result = null;
  for (const s of steps) {
    if (!s || typeof s !== "object") throw new Error("invalid step");
    const op = String(s.op ?? "").toLowerCase();
    if (!PROGRAM_OPS.has(op)) throw new Error("operation not allowed");
    const args = Array.isArray(s.args) ? s.args.slice() : [];
    if (op === "const" && s.value !== undefined) args.push(s.value);
    const values = args.map((arg) => (
      (typeof arg === "string" && Object.hasOwn(scope, arg)) ? scope[arg] : value(parseDecimal(arg))
    ));
    if (op === "const") {
      const name = String(s.name ?? "").trim();
      if (!/^[a-z][a-z0-9_]{0,20}$/.test(name) || values.length !== 1) throw new Error("invalid constant");
      scope[name] = values[0];
      continue;
    }
    // 1.23.1 (R6): nº mínimo de argumentos por operación — sin esto, un op
    // con args vacío lanzaba el TypeError crudo de `reduce` ("Reduce of empty
    // array with no initial value") en vez de un mensaje legible.
    const MIN_ARGS = { add: 1, sub: 1, mul: 1, div: 1, pow: 2, sqrt: 1, abs: 1, neg: 1, mod: 2, result: 1 };
    const minArgs = MIN_ARGS[op] ?? 1;
    if (values.length < minArgs) {
      throw new Error(`${op} requires at least ${minArgs} argument(s) (got ${values.length})`);
    }
    let v;
    switch (op) {
      case "add": v = values.reduce(vAdd); break;
      case "sub": v = values.reduce(vSub); break;
      case "mul": v = values.reduce(vMul); break;
      case "div": v = values.reduce(vDiv); break;
      case "pow":
        if (values[1].f.d !== 1n) throw new Error("exponent must be an integer");
        v = value(pow(values[0].f, values[1].f.n), values[0].approx || values[1].approx);
        break;
      case "sqrt": {
        const root = sqrt(values[0].f);
        v = value(root, !values[0].approx && compare(mul(root, root), values[0].f) !== 0);
        break;
      }
      case "abs": v = value(frac(abs(values[0].f.n), values[0].f.d), values[0].approx); break;
      case "neg": v = value(neg(values[0].f), values[0].approx); break;
      case "mod": v = value(mod(values[0].f, values[1].f), values[0].approx || values[1].approx); break;
      case "result": v = values[0]; break;
      default: throw new Error("operation not executable");
    }
    if (op === "result" || s.name) {
      result = v;
      if (s.name) scope[String(s.name)] = v;
    }
  }
  if (!result) throw new Error("no result");
  return result;
}

/**
 * Evaluate an expression or equation. `expression` may contain `=` for a
 * linear equation in x. Returns { text, steps? } with the exact value.
 */
export function evaluateExpression(expression, { explain = false } = {}) {
  const text = String(expression ?? "").trim();
  if (text.length === 0 || text.length > 300) throw new Error("expression empty or too long");
  const steps = explain ? [] : null;
  const isEquation = text.includes("=");
  let result;
  if (isEquation) {
    const sides = text.split("=");
    if (sides.length !== 2) throw new Error("expected exactly one '='");
    result = solveLinearEquation(sides[0], sides[1], steps);
  } else {
    result = evaluate(parse(tokenize(text)), value(frac(0n)), steps);
  }
  return { text: formatValue(result), steps };
}
