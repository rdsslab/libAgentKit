# `calculator`

Tool opcional de producción: aritmética **exacta** con fracciones BigInt
(sin punto flotante). Motor portado de libAgentKit v0.8.3 (`math-exact.js`).

## Qué NO hace (a propósito)

- **No intercepta prosa.** El modelo decide llamarla vía tool calling (§4).
  Los interceptores `tryMathAnswer`/`wantsMathSteps` y el diccionario de
  números en palabras del repo anterior **no** fueron portados.
- No evalúa JavaScript: `program` es una lista cerrada de operaciones
  (`const/add/sub/mul/div/pow/sqrt/abs/neg/mod/result`), no código.

## Uso

```js
import { createCalculatorTool } from "@rdsslab/agentkit/tools/calculator/index.js";

const agent = createAgent({
  provider,
  tools: [createCalculatorTool()],
});
```

## Contrato

- Nombre: `calculator` (configurable).
- `output: "json"` → el consumidor recibe un bloque `json` real con
  `{ result, note, steps? }`.
- `idempotent: true` → reintentos permitidos según política del host (D-09).
- Límites: expresiones ≤ 300 caracteres, ≤ 120 tokens, magnitudes ≤ 10^30,
  exponentes ≤ 64 — rebasados → error acotado al modelo, nunca un crash.
- Raíces no exactas se marcan `≈` (aproximadas) explícitamente.
