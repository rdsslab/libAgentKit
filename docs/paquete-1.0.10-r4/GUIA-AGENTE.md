# Guía para el agente de IA que ejecuta este paquete

Este paquete **no se aplica a mano**: son commits reales en formato `git am`.
Lee esta guía completa antes de tocar nada. Tiempo estimado de ejecución:
20 min (sin modelos) / 2–6 h (con 3 modelos en CPU).

---

## 0. Qué vas a hacer, en una frase

Aplicar 5 commits sobre `27ff704`, dejar el repo limpio en la versión 1.0.10 con
la suite verde, correr la batería de evaluación contra **al menos 3 modelos
locales** y devolver baselines + un reporte comparativo, sin tocar el código de
producción ni descargar modelos.

## 1. Prerrequisitos (compruébalos ANTES de empezar)

| Requisito | Comando de comprobación | Si falla |
|---|---|---|
| Node ≥ 20.11 | `node -v` | instala Node 20.11, 22 o 24 |
| npm | `npm -v` | viene con Node |
| git ≥ 2.30 | `git --version` | necesario para `git am` |
| Ollama con ≥ 3 modelos | `ollama list` | `ollama serve` y `ollama pull <modelo>`: **no** lo hagas tú, pídelo al humano |
| ffmpeg + ffprobe (opcional) | `ffmpeg -version && ffprobe -version` | los casos de vídeo se omiten con motivo |
| SearXNG (opcional) | `curl -s $AGENTKIT_SEARXNG_URL/search?q=test` | los casos web se omiten con motivo |
| STT/TTS locales (opcional) | `curl -s $AGENTKIT_WHISPER_URL/health` → `status: UP` y `curl -s $AGENTKIT_SUPERTONIC_URL/v1/health` → `status: ok` | `live.video.frames+stt.es` se omite con motivo |

Nunca descargues modelos por tu cuenta. Si hay menos de 3, **para** y reporta:
`scripts/eval-matrix.mjs` aborta solo, con la lista de lo que hay.

## 2. Aplicar los parches

```bash
cd <repo-limpio-en-27ff704>
git status --short          # debe estar vacío
git log --oneline -1        # debe decir 27ff704
bash <paquete>/apply.sh     # o: bash apply.sh <ruta-al-repo>
```

`apply.sh` es idempotente y verifica cada paso; si algo no cuadra se detiene y
te dice qué comprobar. También instala dependencias con `npm ci` (necesita red o
caché local de npm) y borra `docs/pendientes*`. Al terminar imprime un resumen
con 5 evidencias (versión, ausencia de `docs/pendientes*`, tests del guard,
tests de openai-compat, suite completa). Si alguna falla, no sigas: lee la
sección 6.

## 3. Comprobación previa a las pruebas

```bash
npm test                          # esperado: 256 tests, 0 fail (2 skip solo sin ffmpeg)
npm pack --dry-run                # NO debe listar docs/pendientes*
node scripts/eval.mjs --provider scripted --suite core.v2 --output results/
                                  # esperado: 19 pass · 0 fail · 11 skipped
```

El run offline es el **gate de mecánica**: si falla aquí, el problema es del
harness o del entorno, no del modelo, y no tiene sentido gastar horas de CPU.

## 4. Las pruebas con modelos reales (el objetivo de este paquete)

```bash
ollama list                       # confirma que hay ≥ 3 modelos
node scripts/eval-matrix.mjs      # auto: los 3 más pequeños, sin descargar nada
```

Qué hace, en orden, por cada modelo:

1. corre `core.v2` completo (30 casos; los que requieren ffmpeg/SearXNG/STT/
   visión se omiten con motivo declarado);
2. escribe `results/ollama/<modelo>/<run-id>/` con `manifest.json`,
   `cases/*.json`, `metrics.json`, `summary.md`, `insights.md` y
   `transcript.md` (prompt, respuesta y herramientas turno a turno);
3. si existe `eval/baselines/<modelo>/<suite>.json`, lanza el gate de regresión
   contra ella (nunca la sobrescribe): las regresiones **por caso** cuentan
   siempre; los agregados (`passRate`, `p95`) solo si los modelos ejecutaron los
   mismos casos y con el mismo entorno —si no, dice «agregados no comparables»—;
4. al final deja `results/matrix/<id>/report.md` + `matrix.json` con la tabla
   caso × modelo y una lectura corta (mejor passRate, menos tokens de entrada,
   p95 más bajo) **solo si todos ejecutaron el mismo número de casos**; si no,
   no rankea por passRate y publica únicamente la latencia: el resto se lee
   caso a caso.

Opciones útiles:

```bash
node scripts/eval-matrix.mjs --count 4                       # 4 modelos
node scripts/eval-matrix.mjs --models a:1b,b:4b,c:8b         # explícito
node scripts/eval-matrix.mjs --min-models 2                  # exigir 2 en vez de 3
node scripts/eval-matrix.mjs --repeat 2                      # 2 pasadas por caso
node scripts/eval-matrix.mjs --searxng http://127.0.0.1:8888 # activa casos web
node scripts/eval-matrix.mjs --list-models                   # qué hay y cuánto pesa
```

La selección automática elige los modelos **más pequeños** y descarta los de
embeddings (no sirven para esto). Los requisitos del entorno se leen de
variables —`AGENTKIT_SEARXNG_URL`, `AGENTKIT_WHISPER_URL`,
`AGENTKIT_SUPERTONIC_URL`—: sin ellas, los casos que las necesitan se omiten
con motivo.

Con 3 modelos en CPU, `--repeat 1` basta para el primer diagnóstico. Sube a
`--repeat 3` solo si vas a afirmar que un cambio del harness mejoró algo.

### Qué hacer con los resultados

- `pass` en un caso live significa que **ese modelo, en esa corrida**, cumplió
  la expectativa. No significa que el harness esté libre de alucinaciones.
- Un `fail` en `live.tools.*` con `toolCalls ok:false` es un fallo real de uso
  de herramientas. Un `fail` en robustez con `jsonErrorBlocks` suele ser el
  modelo, no la tool (ver "Error de dominio" en `eval/README.md`).
- `passRate` < 1 con `--repeat` > 1 significa intermitencia: anótalo, no lo
  promedies a la ligera.

## 5. Fijar baselines y commitear (solo esto)

```bash
# una vez revisada una corrida, fíjala como referencia de ese modelo
node scripts/baseline.mjs results/ollama/<modelo>/<run-id>

git add eval/baselines
git commit -m "eval: baselines de <modelo> para core.v2"
```

**Fija las baselines con `--repeat 3` y con el mismo entorno para todas.** Una
baseline a `repeat 1` de un modelo pequeño es una foto, no una referencia: la
varianza por caso supera al efecto de cualquier cambio. Y una baseline tomada
sin SearXNG no se puede comparar con una corrida que lo tenga (ejecuta 2 casos
más): el gate declarará los agregados *no comparables* / *no concluyente* —y
hace bien—.

Recomendación concreta: misma sesión y mismo entorno para todos los modelos.
Exporta `AGENTKIT_SEARXNG_URL`, `AGENTKIT_WHISPER_URL` (whisper-local) y
`AGENTKIT_SUPERTONIC_URL` (TTS), corre `run-tests.sh --live --repeat 3` y fija
ahí las de todos. Sin esas variables `live.web.cite.es` y
`live.video.frames+stt.es` se omiten: son menos casos, no un modelo mejor.

**Sí** se commitea: `eval/baselines/**` (agregados, ~2 kB por modelo y corpus).
**No** se commitea: `results/` (ya está en `.gitignore`), ni corridas, ni
reportes de matriz, ni cambios en `src/`, `tools/`, `eval/*.json` para "hacer
pasar" un caso.

## 6. Si algo falla

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| `apply.sh` se para en el paso 2 | la base `27ff704` no está en la historia de la rama, o el árbol no está limpio | `git worktree add ../limpio 27ff704` y aplica ahí |
| `git am` con conflictos | el repo ya tenía los commits | `git am --abort` y comprueba `git log` |
| `npm test` con fallos en `tools.ssrf-guard` | la base no incluye el guard SSRF (entró en `8d5300a`, antecesor de `27ff704`) | confirma que partes de `27ff704`; no edites el test |
| `ERR_MODULE_NOT_FOUND: ajv` | falta `npm install` | `npm ci` |
| `<modelo> no está disponible` | Ollama apagado o modelo ausente | `ollama serve` / pedir `ollama pull` al humano; la matriz lo registra como omitido, no como fallo del arnés |
| matrix aborta con "se necesitan al menos 3 modelos" | hay menos de 3 instalados | no descargues: reporta y espera |
| todo `skipped` en la corrida live | provider mal elegido | usa `--provider ollama --model <nombre>` |
| `p95` enorme y casos en timeout | CPU insuficiente | baja `--count` a 3 y no uses `--repeat` |
| gate de regresión falla | un caso que pasaba ahora falla | **no** actualices la baseline para "arreglarlo": reporta la regresión |
| gate dice *NO CONCLUYENTE* / «agregados no comparables» | cambió el entorno, el conjunto ejecutado o el `repeat` | no es un fallo: `passRate` y `p95` no se comparan; repite con el mismo entorno y `repeat`, o fija baseline nueva a propósito (las regresiones **por caso** de la intersección sí cuentan) |
| `passRate` baja al añadir SearXNG/STT | hay más casos ejecutados, no un modelo peor | compara caso a caso y por familia, nunca el total |

Regla de oro: **un fallo no se arregla cambiando la expectativa**. Si crees que
la expectativa está mal, documenta el caso con el envelope en
`results/.../cases/<id>.json` y propón un corpus nuevo (`core.v3`), no toques
`core.v2`.

## 7. Qué entregar

1. `results/matrix/<id>/report.md` (y `matrix.json`).
2. Los commits de baseline en `eval/baselines/`.
3. Un párrafo por modelo: passRate, qué familias fallan, si hubo omisiones y por
   qué, y si el gate de regresión se disparó.
4. Nada más: no hace falta informe extenso, el reporte ya está generado.

## 8. Reparto de responsabilidades

- **Tú (agente)**: aplicar, ejecutar, medir, commitear baselines, reportar.
- **El humano**: instalar modelos y ffmpeg/SearXNG/whisper-local, decidir qué
  baseline es la referencia, aprobar cualquier cambio de corpus o de expectativa.
- **Nadie**: reescribir el código de producción para que un caso pase. El
  arnés mide; no se autoaprueba.
