#!/usr/bin/env bash
# Aplica el parche 0010 y lo verifica de punta a punta.
#
#   ./aplicar.sh /ruta/a/libAgentKit
#
# Hace: comprobaciones → git am → npm install → npm test → evidencia antes/después.
# No toca el remoto ni hace push. Si algo falla, sale con código != 0 y deja el
# repositorio tal como estaba si el parche no llegó a aplicarse.
set -euo pipefail

REPO="${1:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/1-parches/0010-red-y-ssrf.patch"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ -n "$REPO" ] || die "uso: ./aplicar.sh /ruta/a/libAgentKit"
[ -f "$PATCH" ] || die "no encuentro el parche en $PATCH"
cd "$REPO"

# --- 1. Comprobaciones -------------------------------------------------------
say "1/6 comprobaciones previas"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$REPO no es un repositorio git"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$NODE_MAJOR" -ge 20 ] || die "Node >= 20 requerido (detectado: $(node -v 2>/dev/null || echo ninguno))"
echo "node $(node -v)"

VERSION="$(node -p 'require("./package.json").version')"
echo "versión en el árbol: $VERSION"
case "$VERSION" in
  1.0.8|1.0.9) ;;
  *) echo "AVISO: el parche está hecho sobre 1.0.8 (HEAD $(git rev-parse --short HEAD)); en $VERSION puede no aplicar en limpio." ;;
esac

if git rev-parse --verify -q MERGE_HEAD >/dev/null; then die "hay un merge en curso"; fi
if [ -n "$(git status --porcelain)" ]; then
  die "el árbol tiene cambios sin commitear; haz commit o stash antes de aplicar"
fi

# ¿Ya está aplicado? Se comprueba por contenido, no por mensaje.
if grep -q "parseIPv6Bytes" tools/shared/ssrf-guard.js 2>/dev/null; then
  say "el parche YA está aplicado en este árbol"
  APPLIED=1
else
  APPLIED=0
fi

# Identidad para git am (necesaria en repos sin user.name configurado).
GIT_ID=(-c user.name="$(git config user.name || echo revisor)" -c user.email="$(git config user.email || echo revisor@local)")

if [ "$APPLIED" -eq 0 ]; then
  say "2/6 aplicando el parche (git am)"
  # --3way: si el árbol base no es exactamente 1.0.8, intenta fusionar por contenido.
  git "${GIT_ID[@]}" am --3way "$PATCH" || {
    echo
    die "git am falló. Revisa «git am --show-current-patch=diff» y deshaz con: git am --abort"
  }
  git log --oneline -1
else
  say "2/6 parche ya presente, no se reaplica"
fi

# --- 2. Dependencias ---------------------------------------------------------
say "3/6 dependencias"
[ -d node_modules ] || npm install --silent
echo "ok"

# --- 3. Suite ----------------------------------------------------------------
say "4/6 suite completa"
LOG="$(mktemp)"
npm test >"$LOG" 2>&1 || true
grep -E '^# (tests|pass|fail|skipped)' "$LOG" || true
SUMMARY="$(grep -E '^# (tests|pass|fail)' "$LOG" | tr '\n' ' ')"
[ -n "$SUMMARY" ] || { tail -30 "$LOG"; die "la suite no produjo resumen (¿node --test tests/?)"; }
echo "$SUMMARY" | grep -q 'fail 0' || die "la suite tiene fallos"
echo "$SUMMARY" | grep -q 'tests 245' || die "se esperaban 245 tests (¿base distinta de 1.0.8?)"
echo "esperado: tests 245 · pass 243 · fail 0 · skip 2"

# --- 4. Evidencia ------------------------------------------------------------
say "5/6 evidencia contra el árbol ya parcheado"
EV="$(mktemp)"
ROOT="$PWD" node "$HERE/3-verificacion/evidencia-0010.mjs" >"$EV" 2>&1 || true
cat "$EV"
grep -q 'bloqueado: SSRF_BLOCKED' "$EV" || die "la evidencia no muestra el bloqueo del guard"
grep -q 'refusing to forward the API key' "$EV" || die "la evidencia no muestra el rechazo del redirect en whisper"
grep -q 'exceeds 1048576 bytes' "$EV" || die "la evidencia no muestra el tope de bytes en búsqueda"
echo
echo "las tres comprobaciones de la evidencia pasan"

say "6/6 listo"
echo "Parche aplicado y verificado. Revisa:"
echo "  - 2-plan/plan-0010.md            (causa raíz y qué NO cierra)"
echo "  - 3-verificacion/evidencia-*     (antes/después)"
echo
echo "Para publicar cuando quieras:  git push origin HEAD"