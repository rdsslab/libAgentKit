# Contribuir a libAgentKit

## Cómo proponer cambios

1. Abre un issue describiendo el problema (no la solución) antes de escribir
   código sustancial.
2. Los cambios de contrato requieren actualizar primero el documento
   normativo correspondiente (`docs/PASO2_CONTRATOS_LOOP.md`,
   `docs/DECISIONS.md`) — el código sigue al contrato, no al revés.
3. Toda herramienta nueva va en `tools/<nombre>/` con su `README.md` (permisos,
   límites, degradación) y pruebas. El núcleo no crece para alojarla.
4. Las pruebas deben pasar offline: `npm test` (Node 22 y 24 en CI). Nada de
   red, modelos ni credenciales en la suite por defecto; lo live es opt-in
   (`eval/`) y nunca corre con credenciales en pull requests no confiables.
5. La regla de dependencias se verifica con `tests/architecture.test.js`:
   el núcleo no importa opcionales; las tools no se importan entre sí.

## Estilo

- ESM, sin framework de pruebas (node:test), sin dependencias nuevas sin
  justificación medida (tamaño, licencia, mantenimiento — §3).
- Texto que ve el modelo: inglés neutro (H16). Documentación: español.
- Comentarios explican el «por qué», no el «qué».

## Reporte de vulnerabilidades

**No abras un issue público para vulnerabilidades.** Usa el reporte privado
de GitHub («Report a vulnerability» en la pestaña Security del repositorio).
Incluye repro mínimo y, si aplica, el hallazgo del modelo de amenazas
(`docs/SECURITY.md`) que se ve afectado.

## Código de conducta

Sé preciso y amable: este proyecto valora la honestidad sobre el marketing —
los reportes que admiten limitaciones son bienvenidos; los que prometen
capacidades no medidas, no.
