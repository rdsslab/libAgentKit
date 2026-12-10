# Orquestador local para Tetris PWA

Un único modelo (`qwen3.5:0.8b` por defecto), Ollama y libAgentKit. El host ejecuta un plan secuencial fijo: llama al modelo, verifica los archivos con pruebas externas y reintenta hasta bloquear o avanzar. No necesitas otro modelo. El Tetris NO viene creado: se genera en `project/` durante la ejecución.

## Estado real y límites

- Dependencia adicional: `undici` fijada en el package-lock raíz para controlar los tiempos de espera HTTP. Instálala mediante `npm ci` en la raíz además de instalar las dependencias de libAgentKit.
- libAgentKit incluido: código fuente v0.9.0 del commit `b64f3316aaf2f847767d3a02c6fc3d392a270589`; licencia en `vendor/agentkit/LICENSE`. Se incluyen package.json y package-lock.json originales. Instalar dependencias requiere acceso a npm (o una caché ya poblada).
- Las pruebas de `checks/check.mjs` son independientes del agente, **pero son parciales**. Algunas comprueban solo estructura/presencia; que todas pasen NO garantiza un Tetris jugable, ni que el audio, la PWA o el offline funcionen. La aceptación final en navegador es manual. El icono SVG solo puede no satisfacer la instalación en todos los navegadores; añadir PNG 192 y 512 puede ser necesario.
- Prueba incluida `tests/offline.mjs`: usa un servidor que simula Ollama, no un modelo real. Comprueba conexión de herramientas, avance, bloqueo y retry. La calidad y capacidad de Qwen real no están garantizadas; puede bloquearse en la primera tarea o necesitar cambios al plan.
- La herramienta de escritura solo permite el archivo de la tarea y rechaza enlaces simbólicos en las rutas. Esto NO es aislamiento de seguridad: las pruebas importan y ejecutan JavaScript generado, que puede leer o modificar lo accesible al proceso. Los controles de ruta no son resistentes a carreras frente a un proceso malicioso concurrente. No ejecutes este paquete junto a secretos ni con privilegios elevados. Usa contenedor o máquina virtual aislada, sin credenciales ni archivos personales. No confíes en el código generado sin revisarlo.
- No hay navegador automatizado. No hay instalación automática de dependencias ni despliegue. No hay garantía de que un servicio de Ollama u otros servicios en red queden aislados dentro del contenedor.

## Requisitos

- Node.js **22 o superior** y npm; o Docker para el host. Para construir la imagen/instalar dependencias se requiere conectividad a los registros correspondientes.
- Ollama ejecutándose y el modelo instalado, por ejemplo `ollama pull qwen3.5:0.8b` (si la etiqueta está disponible en tu catálogo). Comprueba con `ollama list`.
- Tiempo y memoria suficientes. Las respuestas en CPU pueden tardar varios minutos.

## Opción A: Docker en Linux (recomendada frente a ejecución directa)

Desde este directorio:

```bash
mkdir -p state project
docker build -t tetris-agent-local .
# Ollama debe estar accesible desde el contenedor. En Linux, host network
# permite usar el Ollama del host en 127.0.0.1:11434.
docker run --rm --network host --read-only --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 1g \
  --user "$(id -u):$(id -g)" \
  -v "$PWD/project:/app/project" -v "$PWD/state:/app/state" \
  tetris-agent-local node orchestrator.mjs doctor
```

Si el doctor pasa, repite el mismo `docker run` cambiando `doctor` por `run`. Para consultar, usa `status`; para desbloquear, `retry 02-pieces`, sustituyendo el ID. El usuario actual debe poder escribir en `project` y `state`. El código generado solo necesita acceso a esas carpetas, pero `--network host` comparte red con el host: **no proporciona aislamiento de red** y puede alcanzar Ollama y otros servicios locales. Usa VM/red y firewall adicionales si ese riesgo no es aceptable. Esta receta usa sintaxis de Linux; Docker Desktop/Windows/macOS pueden requerir una URL de Ollama y configuración de red distintas.

Para cambiar la URL, modelo o límites añade al comando Docker, antes de la imagen, por ejemplo `-e OLLAMA_URL=http://... -e OLLAMA_MODEL=...`. La URL debe ser accesible desde dentro del contenedor.

## Opción B: ejecución directa (solo entorno aislado)

```bash
npm ci --ignore-scripts --no-audit --no-fund
cd vendor/agentkit
npm ci --ignore-scripts --no-audit --no-fund
cd ../..
node tests/offline.mjs
node orchestrator.mjs doctor
node orchestrator.mjs run
```

`doctor` comprueba `/api/tags` y solicita una llamada real a `write_file` sobre `project/pilot.txt`, comprobando su contenido. No sobrescribe ese archivo si ya existe. No inicia el proyecto si esta prueba no se ha aprobado para el modelo y URL actuales. Si el modelo no llama a la herramienta correctamente, revisa los logs: el orquestador no tiene un modo alternativo de parsing de texto.

En Linux/macOS puedes configurar, por ejemplo:

```bash
export OLLAMA_URL=http://127.0.0.1:11434
export OLLAMA_MODEL=qwen3.5:0.8b
export MAX_ATTEMPTS=3
export TIMEOUT_MS=600000
export NUM_CTX=8192
```

En PowerShell usa `$env:OLLAMA_URL = 'http://127.0.0.1:11434'`. Ajusta contexto y timeout según memoria y rendimiento. `MAX_ATTEMPTS` admite 1–20. El timeout es el límite de una interacción con el agente; las pruebas tienen un límite de 30 segundos. Ninguno garantiza detener procesos hijos hostiles: utiliza aislamiento del sistema operativo.

## Actualizar desde el paquete anterior

Detén el orquestador. Haz una copia de seguridad de `project/` y `state/`. Extrae el nuevo paquete en otro directorio y copia esas dos carpetas al nuevo directorio; no sobrescribas `tasks.json` con otra versión. Esta revisión mantiene el mismo plan y su hash. Instala dependencias de la raíz y de `vendor/agentkit` como se indica arriba. El `retry` solo se usa si la tarea figura como `blocked`; conserva el último error de pruebas. Si construiste una imagen Docker, reconstruye la imagen con `docker build`.

La traza ahora incluye `cause.code` del error de transporte cuando existe. El límite de cabeceras del cliente HTTP se configura por encima de `TIMEOUT_MS`, para evitar el valor predeterminado más corto de algunas versiones de Node. Eso no garantiza que Ollama o la red no corten la conexión antes. Investiga la causa y los logs de Ollama si persiste.

## Reanudación y diagnóstico

```bash
node orchestrator.mjs status
node orchestrator.mjs retry 02-pieces  # solo si esa tarea está blocked
node orchestrator.mjs run
```

No cambies el plan mientras una ejecución está activa. El host detecta cambios en `tasks.json` y se niega a reanudar con un plan diferente; para modificarlo, guarda un respaldo de `state/` y decide conscientemente cómo reiniciar o migrar. No ejecutes dos instancias simultáneas ni uses `retry` mientras `run` está activo. Si se interrumpe bruscamente, verifica que el proceso anterior terminó antes de borrar `state/run.lock`. Un intento interrumpido cuenta como consumido.

Archivos de interés:

- `state/progress.json`: estados e intentos; escritura por reemplazo.
- `state/events.jsonl`: respuestas, metadatos y resultados de verificación; puede contener código generado, así que no lo compartas sin revisarlo.
- `state/checkpoints/<tarea>/before.file` y `after.file`: copia del archivo asignado; `.absent` significa que no existía. **No se restauran automáticamente**. Para volver atrás, detén el proceso y restaura manualmente. Una restauración puede invalidar tareas posteriores: reinicia el estado después de hacer una copia.
- `state/report.md`: informe de lo aprobado y limitaciones.

El modelo solo puede cambiar el archivo indicado en la tarea actual. Si indica exactamente su nombre base (por ejemplo `board.js` cuando la tarea es `js/board.js`), se resuelve al único archivo autorizado y se registra `path_alias`; no se aceptan otras rutas para escritura. Si el problema está en un archivo previo, quedará bloqueado: revisa el diagnóstico y ajusta el plan manualmente. No hay subdivisión automática. Si falla el agente o el proveedor sin escritura exitosa, el host se detiene con código 3 y no consume el intento; si ya hubo escritura exitosa, bloquea la tarea y conserva los cambios para revisión. Una interrupción abrupta aún puede consumir un intento. Si el modelo escribe código defectuoso se conserva para diagnóstico.

## Trazas detalladas para evaluar prompts y harness

Cada ejecución de `doctor` o `run` crea su propio archivo en `state/traces/`, con fecha, comando e identificador único en el nombre. Se escribe progresivamente durante la ejecución, sin esperar al final. Si se interrumpe de forma abrupta puede faltar el último evento o quedar una línea incompleta. `status` y `retry` no generan una traza detallada; los eventos resumidos de los intentos se mantienen también en `state/events.jsonl`.

Cada línea JSONL es un evento con fecha UTC, secuencia, ID de ejecución, tarea e intento. Incluye:

- Configuración, versión de libAgentKit, hash del plan y límites.
- Prompt del host y mensaje de sistema (`agent_send`).
- Solicitudes HTTP reales enviadas al proveedor y respuestas completas recibidas: cuerpos de `/api/chat`, `/api/tags` y `/api/show` cuando se usan. El cuerpo de chat incluye mensajes, esquemas de herramientas y opciones, por cada ronda. No se guardan cabeceras HTTP.
- `tool_start` con argumentos y `tool_result` con salida o error. Los rechazos previos al handler aparecen en el resultado del agente y/o la respuesta del proveedor, no necesariamente como `tool_start`.
- `agent_result` con envelope, advertencias, herramientas y uso que devuelve libAgentKit.
- Salida estándar y errores de las pruebas por fragmentos, resultado, decisión, checkpoints y errores registrados del host.

Los textos usados para reintentar siguen limitados a los últimos 3500 caracteres del error y los resultados de `read_file` a 16000 caracteres; la traza muestra lo que recibió el modelo, no el contenido que la herramienta omitió. La verificación conserva en la traza los fragmentos emitidos, aunque el resumen reenviado al modelo se recorta. Las salidas del proveedor no incluyen información que Ollama no devuelva. La traza no captura todo el sistema operativo ni los eventos que ocurran antes de que se cree el archivo.

Analiza una ejecución (Node.js 22):

```bash
node analyze.mjs state/traces/NOMBRE_DEL_ARCHIVO.jsonl
```

El resumen cuenta llamadas, herramientas, fallos y decisiones por tarea/intento, además de duración y tokens reportados cuando Ollama los proporciona. Para investigar, lee el JSONL y compara `agent_send`/`http_request` con `http_response`, `tool_result` y `check_output`. Esto ayuda a distinguir, por ejemplo, una llamada mal formada de una especificación ambigua o una prueba fallida. Los conteos no son una evaluación de calidad ni indican por sí solos qué cambio de prompt funcionará.

**Privacidad y seguridad:** las trazas pueden contener prompts completos, contenido leído, código escrito, respuestas, errores, rutas y datos sensibles que el modelo o las herramientas procesen. No se anonimiza ni filtra automáticamente información sensible. Guarda los logs en un entorno privado, limita el acceso, controla el espacio en disco y revísalos antes de compartirlos. Los archivos se solicitan con permisos 0600 en sistemas compatibles, pero esto no sustituye aislamiento ni aplica igual en todos los sistemas. Las trazas no son inmutables ni a prueba de manipulaciones: el código generado corre en el entorno de pruebas y puede tener acceso a `state/`. Si necesitas auditoría resistente a alteraciones, envía los registros a un colector externo protegido. No pongas credenciales en la URL de Ollama ni en los prompts.

## Revisar el juego

Cuando las tareas pasen, desde el directorio del paquete y **dentro del mismo entorno aislado**:

```bash
node serve.mjs
```

Abre `http://localhost:8080` en un navegador de esa máquina. El servidor escucha solo en loopback. Alternativamente utiliza cualquier servidor estático local que sirva `project/` con tipos MIME apropiados. El service worker requiere localhost o HTTPS.

Lista de aceptación manual:

1. Comprueba las siete piezas, colisiones, rotación, eliminación de varias líneas, puntuación y fin de partida.
2. Comprueba las tres velocidades, pausa, reinicio, teclado y botones táctiles en móvil.
3. Recarga y comprueba la mejor puntuación. Prueba sonido activado y desactivado.
4. Abre las herramientas de desarrollador; revisa consola, manifest, iconos y que el service worker se active.
5. Después de la primera carga completa y activación, pon el navegador offline y recarga. Comprueba que todos los recursos están disponibles.
6. Verifica instalación en los navegadores/dispositivos objetivo; SVG por sí solo puede ser insuficiente.
7. Revisa visualmente el sombreado, accesibilidad y comportamiento; las pruebas actuales no los validan.

Si algo falla, no consideres que el producto está terminado aunque el informe muestre todas las tareas aprobadas. Conserva el informe y agrega pruebas independientes antes de permitir correcciones.
