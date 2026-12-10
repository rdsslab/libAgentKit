#!/usr/bin/env bash
# apply.sh — aplica el paquete 1.0.10-r4 sobre un repo limpio en 27ff704.
#
#   bash apply.sh                     # aplica en el directorio actual
#   bash apply.sh /ruta/al/repo       # aplica en otro repo
#
# Idempotente: si los commits ya están, no hace nada y solo verifica.
# Crea las carpetas que faltan y borra las que no deben existir (docs/pendientes*).
# Al final imprime 5 comprobaciones de evidencia: si alguna falla, sale con 1.
set -Eeuo pipefail

REPO=${1:-.}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PATCHES="$HERE/1-parches"
BASE_SHA=27ff704
LAST_SUBJECT="fix(eval): la matriz no rankea por passRate si los denominadores difieren"

ok()   { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
bad()  { printf '  \033[31mFALLA\033[0m %s\n' "$1"; }
step() { printf '\n\033[1m[%s]\033[0m %s\n' "$1" "$2"; }

step 1/6 "Comprobando el repositorio"
cd "$REPO"
git rev-parse --git-dir >/dev/null 2>&1 || { echo "no es un repositorio git: $REPO"; exit 1; }
[ -d "$PATCHES" ] || { echo "no encuentro $PATCHES: ejecuta apply.sh desde el paquete descomprimido"; exit 1; }
shopt -s nullglob
patch_list=("$PATCHES"/*.patch)
[ ${#patch_list[@]} -gt 0 ] || { echo "no hay parches en $PATCHES"; exit 1; }
echo "  repo: $(pwd)"
echo "  parches: ${#patch_list[@]}"

# Identidad: los worktrees limpios suelen no tenerla y `git am` falla con
# "Author identity unknown".
if ! git config user.email >/dev/null 2>&1 || [ -z "$(git config user.email || true)" ]; then
  echo "  sin identidad git: se configura una local (revisor <agente@local>)"
  git config user.email "agente@local"
  git config user.name "Agente de implementación"
fi

# Ojo: nada de `git log | grep -q` — grep cierra el pipe al primer match, git
# muere con SIGPIPE (141) y con `pipefail` el pipeline entero parece fallido.
already_applied() {
  local subjects
  subjects=$(git log --format=%s -n 400)
  grep -qxF "$LAST_SUBJECT" <<<"$subjects"
}

if already_applied; then
  step 2/6 "Aplicación de parches"
  ok "ya estaban aplicados (nada que hacer)"
else
  # Un `git am` interrumpido deja rebase-apply y bloquea el siguiente intento.
  rebase_dir=$(git rev-parse --git-path rebase-apply)
  if [ -d "$rebase_dir" ]; then
    echo "  hay un git am interrumpido de un intento anterior: se aborta para reintentar limpio"
    git am --abort >/dev/null 2>&1 || rm -rf "$rebase_dir"
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "  el árbol no está limpio; los parches esperan un repo limpio:"
    git status --short | sed 's/^/    /'
    echo "  guarda o descarta esos cambios y vuelve a ejecutar."
    exit 1
  fi
  if ! git merge-base --is-ancestor "$BASE_SHA" HEAD 2>/dev/null; then
    echo "  $BASE_SHA no está en la historia de esta rama."
    echo "  crea un worktree en la base: git worktree add ../limpio $BASE_SHA"
    exit 1
  fi
  step 2/6 "Aplicando ${#patch_list[@]} parches con git am"
  if ! git am --whitespace=nowarn "${patch_list[@]}"; then
    echo
    echo "  git am se detuvo. Revisa el conflicto y luego:"
    echo "    git am --show-current-patch=diff"
    echo "    git am --abort     # para volver atrás"
    exit 1
  fi
  ok "$(git log --oneline "$BASE_SHA"..HEAD | wc -l | tr -d ' ') commits aplicados"
fi

step 3/6 "Creando y limpiando carpetas"
mkdir -p results eval/baselines
ok "results/ y eval/baselines/ existen"
removed=0
for dir in docs/pendientes-1.0.9 docs/pendientes-1.0.9-r2 docs/pendientes-1.0.9-r3; do
  if [ -d "$dir" ]; then rm -rf "$dir"; removed=$((removed + 1)); fi
done
[ "$removed" -eq 0 ] && ok "docs/pendientes* ya no estaban" || ok "$removed carpeta(s) docs/pendientes* borradas"
if git ls-files --error-unmatch docs/pendientes-1.0.9 >/dev/null 2>&1; then
  bad "docs/pendientes-1.0.9 sigue versionado"
else
  ok "docs/pendientes* fuera del índice de git"
fi

step 4/6 "Instalando dependencias"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund >/tmp/agentkit-npm-ci.log 2>&1 || { tail -20 /tmp/agentkit-npm-ci.log; exit 1; }
else
  npm install --no-audit --no-fund >/tmp/agentkit-npm-ci.log 2>&1 || { tail -20 /tmp/agentkit-npm-ci.log; exit 1; }
fi
ok "dependencias instaladas"

step 5/6 "Evidencias"
fail=0
checks=()

VERSION=$(node -p "require('./package.json').version" 2>/dev/null || echo "?")
[ "$VERSION" = "1.0.10" ] && checks+=("versión 1.0.10") || { bad "versión $VERSION (esperada 1.0.10)"; fail=1; }

if node -e 'const {execSync}=require("child_process"); const out=execSync("npm pack --dry-run --json",{encoding:"utf8"}); const files=JSON.parse(out)[0].files.map(f=>f.path); process.exit(files.some(f=>/^docs\/pendientes/.test(f))?1:0)' >/dev/null 2>&1; then
  checks+=("tarball sin docs/pendientes*")
else
  bad "el tarball publica docs/pendientes*"; fail=1
fi

if node --test tests/tools.ssrf-guard.test.js >/tmp/agentkit-guard.log 2>&1; then
  checks+=("guard SSRF 11/11")
else
  bad "tests del guard SSRF"; tail -15 /tmp/agentkit-guard.log; fail=1
fi

if node --test tests/providers.openai-compat.test.js >/tmp/agentkit-compat.log 2>&1; then
  checks+=("openai-compat 8/8")
else
  bad "tests de openai-compat"; tail -15 /tmp/agentkit-compat.log; fail=1
fi

if npm test >/tmp/agentkit-suite.log 2>&1; then
  # Node 20 emite "# tests N"; 22+ emite "ℹ tests N". Hay que aceptar ambos: con
  # solo "^#" el grep falla, pipefail+set -e matan el script sin mensaje.
  summary=$(grep -E '^(#|ℹ) (tests|pass|fail|skipped)' /tmp/agentkit-suite.log | awk '{printf "%s=%s ", $2, $3}' || true)
  checks+=("suite completa verde (${summary% })")
else
  bad "suite completa"; tail -25 /tmp/agentkit-suite.log; fail=1
fi

step 6/6 "Resumen"
for check in "${checks[@]}"; do ok "$check"; done
echo
if [ "$fail" -ne 0 ]; then
  echo "Aplicación INCOMPLETA: corrige los fallos de arriba antes de correr las pruebas de modelos."
  exit 1
fi
cat <<'EOF'
Aplicación correcta. Siguiente paso:

  bash run-tests.sh            # suite + eval offline (2 min, sin modelos)
  bash run-tests.sh --live     # además, matriz con los 3 modelos instalados

Lee GUIA-AGENTE.md antes de la fase live.
EOF
