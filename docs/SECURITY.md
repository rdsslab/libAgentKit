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
| `web_search` | SSRF, contenido hostil | Guard con rechazo de loopback/privada/link-local/metadata/enteros y de **todo IPv6 que lleve una IPv4 dentro** (mapeada, traducida, NAT64, compatible; en forma hexadecimal, que es como la deja `URL`) parseando el literal a 16 bytes y fallando cerrado; revalidación de cada redirección; tope de bytes; solo tipos textuales | La comprobación literal no evita DNS rebinding/TOCTOU: para garantías fuertes el host aporta `fetchImpl` que fije la IP |
| `create_file` | Escritura | Filename saneado (sin traversal), MIME explícito, JSON validado, límites de tamaño | Crea artefactos en memoria; escribir a disco es del host |
| `mcp` | Superficie de tools de terceros (remota o local) | URL/comando configurado por el HOST (nunca elegido por el modelo, mismo nivel de confianza que `baseUrl` del proveedor); nombres MCP saneados con prefijo del servidor (un servidor no puede ensombrecer tools nativas ni `ask_user`); `maxTools` acota el menú de contexto; `isError` → `{error}` acotado; cabeceras de auth jamás logueadas ni incluidas en errores; las tools resultantes pasan por el registro (ajv, permisos `allow/deny/ask`, límites, auditoría) | El contenido de un servidor MCP es datos no confiables: los resultados viajan delimitados y acotados como cualquier tool, pero lo que el servidor EJECUTA es responsabilidad de quien lo despliega. Annotations MCP son HINTS (la spec lo dice): sin hints el puente es conservador (`destructive` por defecto) |
| `speech/*`, `media/frames` | Servicios externos locales | URL fija por configuración, timeouts propios, límites de tamaño, degradación con warnings, **sin seguir redirects** (una 3xx es error: la clave no viaja a otro host) | Las credenciales solo van al servicio configurado — verificado por test |

## Hardening de red para producción (opt-in)

El guard SSRF de `web_search`/`fetch_page` hace una comprobación literal del
host en cada salto (loopback, privada, link-local, metadata, tricks
decimal/hex/octal, y cualquier IPv6 que embeba una IPv4 —mapeada
`::ffff:0:0/96`, traducida `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`, compatible
`::/96`—, parseado a bytes y no por texto: lo que no parsea se rechaza) y
revalida cada redirección. Esa
comprobación **no previene por sí sola DNS rebinding ni TOCTOU**: entre la
validación y el conectado la DNS puede resolverse a otra IP.

Para garantías más fuertes en producción, el host debe inyectar un
`fetchImpl` endurecido (tanto `guardedFetch` como `createFetchPageTool`
aceptan `fetchImpl`; v2 §8 permite delegar la seguridad del transporte al
host). Patrón recomendado para ese `fetchImpl`:

1. Resolver el nombre con `node:dns` a su(s) IP(s).
2. Rechazar cualquier IP que no sea pública (loopback/privada/link-local/CGNAT/metadata).
3. Conectar a esa IP específica fijando `Host`/`SNI` al nombre original, para evitar que una posterior redirección o rebinding alcance un host distinto.
4. Aplicar los mismos tope de bytes, timeout y tipos de contenido del guard.

`fetch_page` ya expone `fetchImpl` y `allowPrivateNetwork` (off por defecto);
el host puede pasarle un `fetchImpl` pinado y dejar `allowPrivateNetwork: false`.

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
