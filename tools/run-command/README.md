# `run_command`

Tool opcional de producción: ejecución de binarios con política fail-closed
(portada de libAgentKit v0.8.3 `terminal.js`).

## Política

1. **Sin shell jamás**: binario + array de argumentos; `;`, `|`, `&&` y
   backticks son argumentos literales.
2. **Allowlist VACÍA por defecto**: la tool es inerte hasta que el host nombra
   los binarios permitidos. Una allowlist **no es un sandbox** (v2 §9) — solo
   reduce alcance accidental; el aislamiento es responsabilidad del host.
3. **El entorno no se filtra**: PATH restringido + nombres heredados
   explícitos; las API keys del host nunca llegan al proceso hijo.
4. **Hooks**: `approve` (decisión humana por comando) y `audit` (registro).
5. **Scrubbing de secretos** en la salida (patrones conocidos + literales del
   host), sin coste de dependencias.
6. **No idempotente**: los errores nunca se reintentan automáticamente (D-09).

## Uso

```js
import { createRunCommandTool } from "@rdsslab/agentkit/tools/run-command/index.js";

const runCommand = createRunCommandTool({
  allowedBinaries: ["uname", "df"],   // explícito y mínimo
  audit: (record) => log(record),
});
```
