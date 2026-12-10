#!/usr/bin/env bash
# run-tests.sh — batería de pruebas del paquete 1.0.10-r4.
#
#   bash run-tests.sh                       # rápido: suite + eval offline (sin modelos)
#   bash run-tests.sh --live                # + matriz con ≥3 modelos locales
#   bash run-tests.sh --live --repeat 2     # matriz con 2 pasadas por caso
#   bash run-tests.sh --live --models a:1b,b:4b,c:8b --searxng http://127.0.0.1:8888
#   bash run-tests.sh --save-baselines      # fija baselines de las corridas live
#
# Nunca descarga modelos ni instala nada que no esté en package-lock.json.
set -Eeuo pipefail

REPO=${REPO:-$(pwd)}
cd "$REPO"

LIVE=0
SAVE=0
REPEAT=1
MODELS="auto"
SEARXNG=${AGENTKIT_SEARXNG_URL:-}
OUTPUT=results

while [ $# -gt 0 ]; do
  case "$1" in
    --live) LIVE=1 ;;
    --save-baselines) SAVE=1 ;;
    --repeat) REPEAT=${2:?--repeat necesita un número}; shift ;;
    --models) MODELS=${2:?--models necesita una lista}; shift ;;
    --searxng) SEARXNG=${2:?--searxng necesita una URL}; shift ;;
    --output) OUTPUT=${2:?--output necesita una ruta}; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "opción desconocida: $1"; exit 2 ;;
  esac
  shift
done

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
fail=0

step "Entorno"
node -v
npm -v
git log --oneline -1
grep -q '"version": "1.0.10"' package.json && echo "versión: 1.0.10" || { echo "versión inesperada"; fail=1; }

step "1. Suite unitaria (node --test)"
if npm test > /tmp/rt-suite.log 2>&1; then
  # Node 20 usa "# tests"; 22+ usa "ℹ tests". Se aceptan los dos formatos.
  grep -E '^(#|ℹ) (tests|pass|fail|skipped)' /tmp/rt-suite.log | sed 's/^[#ℹ] /   /' || true
else
  echo "   FALLÓ: últimas líneas"; tail -30 /tmp/rt-suite.log; fail=1
fi

step "2. Guard SSRF y openai-compat (bloqueantes B3/B4)"
node --test tests/tools.ssrf-guard.test.js tests/providers.openai-compat.test.js > /tmp/rt-targeted.log 2>&1 \
  && grep -E '^(#|ℹ) (tests|pass|fail)' /tmp/rt-targeted.log | sed 's/^[#ℹ] /   /' \
  || { echo "   FALLÓ"; tail -25 /tmp/rt-targeted.log; fail=1; }

step "3. Tarball publicable (B1)"
if npm pack --dry-run --json > /tmp/rt-pack.json 2>/dev/null; then
  node -e '
    const files = require("/tmp/rt-pack.json")[0].files.map((f) => f.path);
    const bad = files.filter((f) => /^docs\/pendientes/.test(f));
    console.log("   ficheros:", files.length);
    if (bad.length) { console.error("   publica notas internas:", bad); process.exit(1); }
    console.log("   OK sin docs/pendientes*");
  ' || fail=1
else
  echo "   FALLÓ npm pack"; fail=1
fi

step "4. Eval offline (mecánica del harness, sin modelos)"
if node scripts/eval.mjs --provider scripted --suite core.v2 --output "$OUTPUT" > /tmp/rt-eval.log 2>&1; then
  tail -2 /tmp/rt-eval.log | sed 's/^/   /'
else
  echo "   FALLÓ"; tail -20 /tmp/rt-eval.log; fail=1
fi

if [ "$LIVE" -eq 1 ]; then
  step "5. Matriz con modelos reales (≥3, sin descargar nada)"
  matrix_args=(--suite core.v2 --repeat "$REPEAT" --models "$MODELS" --output "$OUTPUT")
  [ -n "$SEARXNG" ] && matrix_args+=(--searxng "$SEARXNG")
  if node scripts/eval-matrix.mjs "${matrix_args[@]}" > /tmp/rt-matrix.log 2>&1; then
    tail -6 /tmp/rt-matrix.log | sed 's/^/   /'
  else
    code=$?
    echo "   la matriz terminó con código $code"
    tail -25 /tmp/rt-matrix.log | sed 's/^/   /'
    # 2 = no había modelos suficientes: es un prerrequisito, no un fallo del código.
    if [ "$code" -eq 2 ]; then
      echo "   prerrequisito no cumplido: instala modelos con 'ollama pull' y repite"
    else
      fail=1
    fi
  fi
  matrix_dir=$(ls -dt "$OUTPUT"/matrix/*/ 2>/dev/null | head -1 || true)
  [ -n "$matrix_dir" ] && echo "   reporte: ${matrix_dir}report.md"

  if [ "$SAVE" -eq 1 ]; then
    step "6. Fijando baselines (esto SÍ se commitea)"
    for dir in $(ls -dt "$OUTPUT"/ollama/*/*/ 2>/dev/null); do
      if node scripts/baseline.mjs "$dir"; then :; else echo "   no se pudo fijar baseline de $dir"; fi
    done
    git status --short eval/baselines | sed 's/^/   /'
    echo "   siguiente: git add eval/baselines && git commit -m 'eval: baselines core.v2'"
  fi
else
  step "5. Live omitido (usa --live para correrlo con los modelos instalados)"
fi

step "Resumen"
if [ "$fail" -ne 0 ]; then
  echo "HAY FALLOS: revisa los logs de arriba (/tmp/rt-*.log)."
  exit 1
fi
echo "Todo verde. Logs: /tmp/rt-suite.log /tmp/rt-eval.log $([ "$LIVE" -eq 1 ] && echo /tmp/rt-matrix.log)"
