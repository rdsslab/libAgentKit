# `create_file`

Tool opcional de producción: produce artefactos reales con el contrato del
núcleo (`src/core/artifacts.js`): descriptor versionado, filename saneado,
MIME explícito, tamaño y sha256 calculados de los bytes.

- `kind` fija el MIME (`text/markdown`, `application/json`, …); `json`
  **valida** que el contenido parsea antes de crear el artefacto.
- **Crear ≠ entregar** (v2 §6): la tool informa creación; la entrega la
  confirma la aplicación consumidora.
- Artefactos ≤ `artifacts.inlineMaxBytes` viajan inline (base64); mayores
  por el protocolo de partes que la sesión emite (§10).
