# Seguridad: límites y responsabilidades

Este documento es parte del contrato. Una instrucción en un prompt NO
constituye una garantía de seguridad: lo que cuenta es lo que el código
verifica y lo que el host controla.

## Invariantes del núcleo

1. **Superficie de red mínima**: el núcleo solo contacta el endpoint del
   proveedor configurado. Sin disco, sin shell, sin ejecución de comandos.
2. **Autorización en el registro**: solo corren tools registradas y
   autorizadas (`allowedTools` y/o reglas por recurso). El modelo no puede
   auto-autorizarse ni ampliar permisos. Una tool alucinada produce
   `TOOL_UNKNOWN`, nunca ejecución (lección H9: jamás se reencamina a
   `run_command`).
3. **Fail closed**: `ask` sin hook de aprobación → denegado; hook que lanza →
   denegado; `defaultEffect` configurable (`deny` para despliegues estrictos).
4. **Datos no confiables**: resultados de tools, páginas web y adjuntos viajan
   delimitados y no pueden cambiar permisos ni leer otras sesiones. El corpus
   incluye un caso de inyección en resultado de búsqueda.
5. **Privacidad**: eventos metadata-only por defecto (sin argumentos ni
   resultados de tools); `toolExecutions` sin argumentos; errores acotados sin
   secretos ni rutas; el estado exportado no incluye bytes de adjuntos.
6. **Límites duros**: rondas, llamadas, bytes de argumentos/resultados,
   adjuntos, artefactos y turnos — ver tabla en `docs/PASO2_CONTRATOS_LOOP.md` §15.

## Tools opcionales (activación explícita del host)

| Tool | Riesgo | Mitigación integrada | Límite honesto |
|---|---|---|---|
| `run_command` | Ejecución arbitraria | Allowlist **vacía por defecto**, sin shell jamás, entorno restringido, aprobación/auditoría, scrubbing de secretos, sin reintentos | **Una allowlist NO es un sandbox** (§9): el aislamiento real es del host (contenedor/usuario sin privilegios) |
| `web_search` | SSRF, contenido hostil | Guard con rechazo de loopback/privada/link-local/metadata/IPv6 mapeada/enteros; revalidación de cada redirección; tope de bytes; solo tipos textuales | La comprobación literal no evita DNS rebinding/TOCTOU: para garantías fuertes el host aporta `fetchImpl` que fije la IP |
| `create_file` | Escritura | Filename saneado (sin traversal), MIME explícito, JSON validado, límites de tamaño | Crea artefactos en memoria; escribir a disco es del host |
| `speech/*`, `media/frames` | Servicios externos locales | URL fija por configuración, timeouts propios, límites de tamaño, degradación con warnings | Las credenciales solo van al servicio configurado |

## Responsabilidades intransferibles del host

- Almacenamiento, retención y borrado (el estado exportado no borra copias en
  logs, proveedores ni almacenamiento del host; el GC decide la liberación real).
- Autorización multiusuario: IDs opacos no autentican a nadie; la correlación
  chat_id↔sesión y los permisos por usuario son del host (§11.1).
- Idempotencia de efectos externos y aislamiento de handlers que ignoren
  `AbortSignal` (el turno deja de esperarlos; el proceso puede seguir).
- Entrega real de archivos y confirmación al usuario (la biblioteca solo
  informa creación).
- Ejecución de código aislada (si algún día registra `run_command`, que sea
  dentro de un contenedor sin privilegios y sin secretos en el entorno).
