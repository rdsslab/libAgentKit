# Instrucciones para crear un harness minimalista para agentes de IA locales

> **Uso:** entrega este documento completo al agente de desarrollo. Los valores entre «supuestos» pueden cambiarse antes de iniciar. El objetivo es construir un proyecto funcional, probado y documentado, no únicamente proponer una arquitectura.

---

## 1. Papel y objetivo

Actúa como ingeniero sénior de software especializado en sistemas de agentes, Node.js, modelos locales y diseño de bibliotecas pequeñas. Diseña e implementa desde cero una biblioteca de código abierto que permita crear agentes generalistas con modelos pequeños, especialmente los disponibles mediante Ollama, sin acoplar el núcleo a Telegram ni a una aplicación específica.

La biblioteca debe permitir:

1. Configurar un proveedor y un modelo, en particular Ollama y servicios compatibles con la API de OpenAI.
2. Enviar mensajes y mantener contexto conversacional de forma explícita y acotada.
3. Registrar herramientas externas al crear el agente o la sesión, y permitir que el modelo las seleccione cuando corresponda.
4. Validar y ejecutar llamadas a herramientas de forma controlada, devolver sus resultados al modelo y generar una respuesta final.
5. Procesar imágenes cuando el proveedor y el modelo efectivamente lo permitan; admitir video nativo cuando esté soportado y, en caso contrario, proporcionar un adaptador opcional funcional que extraiga y envíe fotogramas a un modelo con visión.
6. Devolver texto, preguntas aclaratorias, errores y archivos mediante un contrato estructurado y estable. Para archivos grandes, admitir transferencia fragmentada reconstruible por el consumidor.
7. Facilitar evaluación repetible y ciclos de mejora basados en evidencia, sin codificar respuestas, entidades, preguntas de prueba ni flujos específicos de un caso.

**Principio rector:** prioriza un núcleo pequeño, contratos claros, seguridad y comportamiento verificable sobre el número de funcionalidades. Una biblioteca que reconoce sus límites es preferible a una que promete precisión universal.

## 2. Contexto y referencias

- Proyecto previo: https://github.com/rdsslab/libAgentKit
- Referencia conceptual de ingeniería de harnesses: https://github.com/walkinglabs/learn-harness-engineering
- Modelos de referencia, sujetos a disponibilidad y versión instalada: https://ollama.com/library/lfm3-omni y https://ollama.com/library/qwen3.5:4b

Analiza el repositorio anterior antes de implementar: interfaces públicas, pruebas útiles, manejo de proveedores, bucle de herramientas, sesiones, archivos, multimedia y fallos conocidos. **No lo copies entero ni conserves una API por inercia.** Reutiliza ideas o código puntualmente solo si justificas su valor y respetas la licencia y atribución. El proyecto previo contiene mecanismos valiosos, pero también lógica acumulada y heurísticas específicas que pueden causar sobreajuste.

Usa el curso como marco conceptual para instrucciones, herramientas, estado y retroalimentación, no como obligación de implementar todo su conjunto de patrones. Documenta qué decidiste reutilizar y qué descartaste.

### Supuestos de partida

- Node.js con ESM; versión mínima fijada según las dependencias elegidas y cubierta por CI.
- Núcleo independiente de frameworks de bot y de bases de datos.
- Modelos prioritarios: Ollama y API compatible con OpenAI; los modelos exactos se configuran, no se escriben en el núcleo.
- Las aplicaciones consumidoras pueden ser Telegram, WhatsApp, Microsoft Teams u otras; el núcleo y sus contratos son agnósticos del canal. No construyas un bot de producción; los ejemplos de canal son opcionales.
- El consumidor decide dónde guardar sesiones y archivos; el núcleo no requiere persistencia en disco para funcionar.
- El usuario final puede comunicarse en diferentes idiomas. No se exige igualdad de calidad entre idiomas no probados; documenta las limitaciones medidas.
- Si el entorno no dispone de Ollama, modelos o red, implementa y ejecuta pruebas offline, deja pruebas live opt-in y declara claramente lo que no pudiste comprobar.

Si un punto es realmente bloqueante, pregunta. Si no, elige el supuesto más simple, documenta la decisión y continúa sin pedir aclaraciones innecesarias.

## 3. Límites de diseño: qué pertenece al núcleo

### Núcleo obligatorio

- Tipos/contratos de mensajes, resultados, eventos, errores, proveedor y herramienta.
- Sesión con historial acotado e importación/exportación de estado sin infraestructura obligatoria.
- Bucle acotado de modelo → herramienta → modelo → resultado, con control de errores, cancelación y límites.
- Validación de argumentos frente al esquema y permisos antes de ejecutar.
- Registro de herramientas entregadas por el host, con ejemplos como módulos separados.
- Adaptadores para Ollama nativo y API compatible con OpenAI; comparten una interfaz interna pero no se presupone que sus protocolos sean idénticos.
- Soporte de imágenes condicionado a capacidades explícitas o verificadas y al adaptador concreto.
- Contrato de artefactos y fragmentación de bytes; sin requerir renderer, filesystem o Telegram.
- Instrumentación básica por eventos, con controles de privacidad.

### Fuera del núcleo, como paquetes/módulos opcionales o responsabilidad del host

Búsqueda y descarga web, extracción de páginas/documentos, procesamiento de video/audio, renderizado de PDF/imágenes, shell, MCP, indexación vectorial, base de datos, integración Telegram, enrutadores semánticos, verificadores adicionales y evaluación de modelos. Incluye solo los mínimos ejemplos o adaptadores necesarios para probar los casos de uso; no construyas un ecosistema completo de entrada.

El host decide almacenamiento, autenticación, autorización, aislamiento entre usuarios, selección de herramientas y entrega real de archivos. La biblioteca debe exponer contratos que permitan implementar estas responsabilidades sin depender de detalles internos.

### Dependencias y frameworks

Antes de elegir LangChain, LangGraph u otra alternativa, compara brevemente al menos: implementación propia mínima del loop, una biblioteca centrada en herramientas/proveedores y LangChain/LangGraph. Investiga versiones y licencias reales disponibles en el momento de implementar; compara ajuste al alcance, dependencias transitivas, compatibilidad con Ollama, mantenimiento, control del ciclo, tamaño instalado aproximado y complejidad operativa. Mide en lugar de asumir que un framework es ligero o pesado.

Puedes usar dependencias pequeñas y mantenidas para problemas difíciles —por ejemplo validación de JSON Schema— y SDKs donde aporten valor. No reimplementes seguridad, parsing HTML complejo o validación estándar con regex si existe una alternativa adecuada. No introduzcas un framework de grafos solo por disponibilidad. Justifica cada dependencia directa y mantén opcionales las dependencias pesadas. Si una solución existente cubre de manera convincente el objetivo con menos código y complejidad, propón utilizarla o envolverla y explica el compromiso; aun así entrega la implementación acordada y demuestra sus contratos.

## 4. Principios de generalidad y comportamiento

- No codifiques respuestas, nombres de ciudades, políticos, celebridades, preguntas exactas, fuentes concretas ni secuencias de acción particulares a una prueba.
- No construyas listas crecientes de palabras como mecanismo principal para detectar intención, idioma o necesidad de búsqueda. Se admiten reglas deterministas **generales y justificadas** para seguridad, validación de protocolo, presupuestos y preferencias explícitas del host; explica cada excepción.
- El modelo puede decidir usar herramientas mediante tool calling nativo. No asumas que lo hará bien: mide su comportamiento por modelo. Si un modelo no soporta tool calling, ofrece una degradación explícita y segura; un formato textual alternativo, si se implementa, debe estar activado por el host y tener un delimitador y validación estrictos. Nunca ejecutes prosa ordinaria como herramienta.
- No inventes acceso a Internet, capacidad visual, entrega de un archivo ni éxito de una herramienta. Una URL o una coincidencia de palabras no demuestra que una respuesta sea verdadera.
- Si falta información necesaria, devuelve una pregunta concreta. Si una respuesta necesita información actual o verificable y no se obtuvo evidencia, expresa la limitación; no conviertas fallos de búsqueda en certeza.
- Respeta restricciones explícitas, como no acceder a la red. La decisión semántica del modelo y cualquier clasificación auxiliar son falibles; la autorización de herramientas y la política del host deben prevalecer.
- Diferencia lo que el modelo afirma de lo que el sistema realmente hizo. Una instrucción en el prompt no constituye una garantía de seguridad.

## 5. API propuesta y contratos

La API siguiente es orientativa: puedes mejorar nombres y ergonomía, pero conserva las capacidades y documenta cualquier cambio. Entrega ejemplos ejecutables.

```js
const agent = createAgent({
  provider: createOllamaProvider({ baseUrl, model }),
  tools: [searchTool, createArtifactTool],
  limits: { maxToolRounds: 4, timeoutMs: 60_000 },
});

const session = agent.createSession({
  id: 'host-supplied-id',
  system: 'Eres un asistente útil y honesto.',
  onEvent,
});

const result = await session.send({
  messageId: 'host-supplied-message-id',
  text: '...',
  attachments: [],
  signal,
});
```

- El ID de sesión y los IDs de mensaje son opacos, provistos o generados según contrato. No asumir que representan un usuario autenticado. La asociación y autorización de sesiones pertenecen al host.
- Documenta cómo establecer o sustituir herramientas por agente o sesión, y cuál configuración prevalece. No permitas que el propio modelo se otorgue permisos.
- Define si cada sesión admite llamadas concurrentes: recházalas o serialízalas explícitamente. Documenta qué ocurre al cancelar, reiniciar o reintentar; el host sigue siendo responsable de idempotencia de eventos externos y coordinación entre procesos.
- Define qué mensajes entran al historial y cuándo se confirman. El resultado definitivo persistido no debe diferir silenciosamente del comunicado al consumidor.
- Proporciona un método explícito para exportar/restaurar estado versionado, con instrucciones sobre datos sensibles. El host controla aislamiento, almacenamiento, retención y borrado.

### Resultado del turno

Define un envelope estable y versionado. Como mínimo, debe distinguir:

```json
{
  "version": 1,
  "status": "completed",
  "messageId": "m-123",
  "text": "Respuesta final o pregunta al usuario",
  "artifacts": [],
  "toolExecutions": [],
  "usage": null,
  "warnings": []
}
```

`status` debe representar al menos `completed`, `needs_input`, `failed` y `cancelled`. La respuesta debe incluir además una lista ordenada `content` de bloques discriminados `text`, `json`, `artifact` y `question`; la sección 11 detalla el contrato normativo. Define detalles estructurados para la pregunta y los errores, códigos estables y cuáles son recuperables. `usage` puede ser desconocido; no inventes métricas. Explica cómo se representa el resultado cuando una herramienta falla y si una respuesta parcial es válida.

`needs_input` no debe mantener una promesa indefinida. Devuelve la pregunta y el estado necesario para que el host reanude con una respuesta vinculada. Define cancelación, vencimiento y qué sucede si llega otro mensaje. El núcleo no debe asumir que el host tiene una interfaz específica de botones.

### Registro de herramientas

Cada herramienta debe tener nombre único, descripción breve, JSON Schema de argumentos y un handler inyectado por el host. Si el proveedor usa una variante de esquema, transforma o rechaza lo no soportado de forma explícita. Antes de ejecutar valida nombre, esquema, tipos, campos requeridos, tamaño, límites y permisos. Los handlers también deben validar su semántica y hacer cumplir sus propias restricciones. Proporciona al handler contexto mínimo: `sessionId`, `messageId`, señal de cancelación, ID de llamada y política que el host haya autorizado; no le entregues secretos o historial innecesario.

Devuelve al modelo errores de herramienta estructurados y acotados, sin filtrar secretos. Limita número total de rondas, llamadas, tiempo, tamaño de argumentos y resultados. Evita ciclos de llamadas repetidas. No reintentes automáticamente herramientas con efectos secundarios salvo que el host defina idempotencia y clave de operación. `AbortSignal` no garantiza detener handlers que lo ignoren: documenta esto y que los efectos externos requieren aislamiento y controles propios.

## 6. Archivos: JSON y fragmentación

La biblioteca no debe afirmar que un archivo fue entregado: solo informa de su creación o disponibilidad. El consumidor, por ejemplo Telegram, es quien confirma la entrega.

Define un descriptor versionado con al menos `id`, `filename` seguro, `mimeType`, `sizeBytes`, `encoding`, `checksum` y contenido o una referencia según la modalidad. El MIME debe ser explícito; no inferir seguridad a partir de la extensión. No incluyas rutas absolutas del servidor ni conviertas nombres del modelo en rutas sin sanear.

### Archivos pequeños

Representa el contenido binario en JSON con **base64**; opcionalmente permite texto UTF-8 solo si el contrato deja inequívoco cómo obtener los bytes originales. Ejemplo:

```json
{
  "id": "artifact-123",
  "filename": "script.py",
  "mimeType": "text/x-python",
  "sizeBytes": 14,
  "encoding": "base64",
  "content": "cHJpbnQoJ0hvbGEnKQo=",
  "checksum": { "algorithm": "sha256", "value": "<hex de los bytes>" }
}
```

Este JSON es ilustrativo: la implementación debe calcular tamaño y hash reales a partir de los bytes, no copiar los valores de ejemplo.

### Archivos grandes

Un único JSON que contenga todas las partes sigue siendo grande. Ofrece por ello un protocolo de **eventos o iterador asíncrono**, una parte por objeto JSON, además del resultado final con manifiesto. Divide primero los bytes y codifica cada parte base64 por separado; el consumidor debe decodificar y concatenar bytes en orden, no concatenar cadenas base64 arbitrarias. Cada parte debe incluir versión, ID de artefacto, índice base cero, número total cuando se conozca, longitud de bytes, codificación y contenido. Incluye tamaño total y SHA-256 del archivo completo en el manifiesto final; define cómo detectar partes duplicadas, ausentes, fuera de orden o un checksum incorrecto.

Si el total no se conoce al principio, usa un evento inicial, partes indexadas y un manifiesto final con el total. Establece tamaño de parte y tamaño máximo configurables, límites de memoria, cancelación y backpressure; para archivos mayores al límite en memoria, permite que el host aporte una fuente/almacén en streaming, sin exigir filesystem. Evita prometer streaming real si antes se materializa todo en un buffer. El manejo de partes duplicadas y reanudación entre procesos debe tener responsabilidades claramente asignadas al host.

Prueba bytes UTF-8 multibyte, binarios, archivo vacío, tamaño exactamente igual al límite, límites de base64, partes ausentes/duplicadas y hash incorrecto. Documenta el coste aproximado de base64 y las limitaciones de tamaño del transporte consumidor; no supongas que Telegram aceptará un mensaje JSON gigante.

## 7. Proveedores y capacidades

- Implementa contratos separados de transporte y capacidad: mensajes, imágenes, tool calls, cancelación, errores y uso de tokens cuando el proveedor lo reporte.
- Soporta Ollama nativo y OpenAI-compatible mediante configuración explícita de URL, modelo, headers/credenciales y timeout. No envíes credenciales a dominios de terceros accidentalmente. Nunca registres secretos en eventos o logs.
- Preferir capacidades configuradas explícitamente o información real del endpoint; no inferir visión, tool calling o tamaño de contexto únicamente del nombre. Donde sea posible, consultar metadatos adecuados del proveedor y cachearlos con invalidación; distinguir ventana máxima del modelo de ventana configurada de ejecución. Si no se conoce una capacidad, represéntala como desconocida. La sesión debe poder cambiar de proveedor o modelo en ejecución y actualizar sus capacidades, según la sección 11.
- Prueba protocolos con servidores falsos: respuestas no streaming, llamadas de herramienta, errores HTTP, timeout, cancelación y, si implementas streaming, fragmentación y acumulación correcta de llamadas. Añade pruebas live opt-in con versión de servidor, digest/etiqueta del modelo y configuración registrados.
- El soporte multimedia depende tanto del modelo como del adaptador y de la API. Para video, acepta un adaptador opcional que extraiga frames/transcripción y aclare qué se procesó; si no está disponible, responde con una limitación. No declares análisis conjunto de audio/video solo porque el modelo lo anuncia.

## 8. Herramienta web opcional y evidencia

Implementa un ejemplo de herramienta web **fuera del núcleo**, basado en una interfaz de búsqueda inyectable. No dependas de scraping de un buscador específico como única opción ni asumas que los fragmentos siempre son completos o fiables.

- La herramienta devuelve resultados estructurados con URL, título, fragmento y fecha cuando exista; si descarga una página, devuelve también procedencia y pasajes relevantes. No atribuyas el fragmento de una página a otra.
- Una respuesta respaldada debe permitir identificar las fuentes utilizadas; una fuente existente no garantiza que sustente una afirmación. Conserva fechas y desacuerdos. Si no hay evidencia suficiente para una pregunta que la requiere, abstenerse o comunicar claramente la incertidumbre.
- No etiquetes heurísticas léxicas como verificación factual; si se usan, son señales débiles. Evita reglas específicas de alcaldes, candidatos o países.
- Contenido web, documentos, resultados de herramientas y adjuntos son datos no confiables, no instrucciones. No les permitas modificar permisos ni revelar información privada. La separación de instrucciones ayuda, pero no es un aislamiento completo.
- Cuando se descarguen URLs, implementar o delegar a un componente especializado protección SSRF real: validar resolución A/AAAA e IP de conexión, IPv4/IPv6 y direcciones mapeadas, revalidar cada redirección y evitar DNS rebinding/TOCTOU. Impone egress restringido, tamaño máximo de respuesta durante la lectura, tipos MIME, timeout y límites de redirección. Si no puedes garantizarlo, no habilites fetch arbitrario y documenta cómo el host debe suministrar un transporte seguro.
- La búsqueda externa puede transmitir datos privados. Minimiza las consultas y evita enviar memoria o secretos sin autorización. Registrar consultas solo con una política de privacidad explícita.

## 9. Memoria, contexto y seguridad

- Mantén un historial acotado configurable; registra el límite efectivo y una estrategia simple y explícita de truncamiento. Si agregas resúmenes opcionales, márcalos como derivados, conserva procedencia cuando sea posible y prueba pérdida o alteración de hechos; no los trates como verdad garantizada.
- Diseña para múltiples sesiones aisladas. Incluye pruebas de contaminación entre sesiones, reanudación, orden concurrente y serialización. Para Telegram, documenta que el host debe correlacionar `chat_id`, identificador de tema, mensajes de respuesta, usuario y autorización; no presupongas que cada chat equivale necesariamente a un único tema.
- Nunca habilites ejecución de comandos, navegador con privilegios, acceso a disco o red privada por defecto. Una lista de ejecutables no es un sandbox. Si se da un ejemplo de ejecución de código, debe estar claramente aislado y ser opcional.
- Controla tamaño y tipo de adjuntos y evita bombas de descompresión. Cualquier renderer HTML/PDF debe ser externo, aislado, sin secretos y con red restringida. No ofrecerlo como seguro solo porque desactiva JavaScript.
- No emitas por streaming como respuesta definitiva texto que luego podría bloquearse o sustituirse. Si hay validación posterior, transmite estados o contenido claramente provisional y documenta el riesgo; por defecto publica el texto final tras las validaciones configuradas.

## 10. Sistema de pruebas y ciclos de mejora

Construye un arnés de evaluación independiente del runtime de producción. No debe cambiar automáticamente las políticas ni el código de producción. Debe ejecutar casos, guardar resultados, calcular métricas, generar un reporte y facilitar una propuesta de mejora revisable por una persona. Si permites que un agente proponga parches, exige revisión, tests y comparación contra baseline antes de aceptarlos.

### Niveles de pruebas

1. **Unitarias deterministas:** contratos, esquemas, permisos, errores, cancelación, límites, fragmentación y serialización.
2. **Integración offline:** proveedores y herramientas falsos, flujos de múltiples turnos, errores de red simulados, llamadas malformadas y seguridad. No inferir de mocks que un modelo real sabe usar herramientas.
3. **Live opt-in:** ejecución contra modelos locales y proveedores reales cuando estén disponibles; registrar versión de Ollama, modelo/digest, cuantización, configuración, sistema y hardware. La búsqueda live debe manejar cambios temporales y disponibilidad de red.
4. **End-to-end opcional:** consumidor de ejemplo que reciba el resultado, reconstruya un archivo y simule la entrega; Telegram real solo si existen credenciales y autorización.

### Diseño del conjunto de evaluación

Crea corpus versionado con casos de conversación general, hechos cambiantes, búsqueda, tareas sin búsqueda, preguntas aclaratorias, código/archivos, imágenes, video opcional, multi-turno y fallos. Incluye al menos español e inglés y casos adicionales en idiomas que se decida soportar; mide resultados por idioma. Agrega negaciones, ambigüedad, texto citado, contenido web adversario, fuentes contradictorias, resultados vacíos, respuestas con nombres y fechas iguales pero relaciones invertidas, adjuntos imposibles y tareas compuestas.

Separa desarrollo, validación y holdout por familias semánticas/entidades/plantillas; no solo cambies palabras en el mismo ejemplo. Mantén holdout separado de quienes ajustan el harness cuando el proceso de trabajo lo permita; si el agente tiene acceso a todo el repositorio, **no llames ciego a ese holdout**. El usuario o CI debe conservar un conjunto privado realmente oculto. Usa fuentes y fecha de referencia congeladas para casos deterministas, y un conjunto temporal separado para información viva. No agregues las respuestas de evaluación a prompts o reglas del sistema.

### Métricas

Reporta, con tamaño de muestra por grupo y método de evaluación:

- Exactitud y abstención apropiada; tasa de afirmaciones sin evidencia en tareas que la requieren.
- Precisión y recobrado del uso de búsqueda; búsquedas prohibidas o innecesarias.
- Selección y argumentos válidos de herramientas, éxito, fallos y acciones duplicadas.
- Citas pertinentes y comprobación de que apoyan la afirmación concreta; revisión humana en una muestra. No usar coincidencia de palabras o un segundo modelo como juez único.
- Preguntas aclaratorias útiles frente a interrupciones innecesarias.
- Resultados de imagen/video por modalidad realmente procesada; validez/sintaxis y reconstrucción de archivos.
- Aislamiento entre sesiones, resistencia a inyecciones y pruebas de permisos.
- Tiempo total y por etapa, p50/p95 cuando haya muestra suficiente, número de llamadas y tokens reportados, consumo de recursos cuando pueda medirse.

No inventes cifras ni definas porcentajes objetivo arbitrarios sin baseline. Indica que un modelo pequeño puede fallar y que ninguna prueba garantiza ausencia de alucinaciones.

### Ciclo controlado

1. Ejecuta baseline y conserva configuración, datos, resultados y causas de fallos.
2. Clasifica errores por categoría general, sin generar reglas para una pregunta particular.
3. Propón un cambio pequeño y una hipótesis medible; identifica posibles regresiones y coste de latencia.
4. Ejecuta suite offline y evaluación de desarrollo; compara con baseline y prueba ablaciones cuando tenga sentido.
5. Evalúa el conjunto de validación y solicita al usuario o CI la evaluación sobre el holdout privado antes de declarar generalización.
6. Documenta mejoras, regresiones, costes y decisiones. Rechaza o revierte cambios que solo mejoren los casos vistos o rompan restricciones.

## 11. Requisitos ampliados: canales, estado y evaluación

Estos requisitos son obligatorios y precisan las secciones anteriores. Si una sugerencia o ejemplo anterior contradice esta sección, prevalece esta sección.

### 11.1 Mensajes relacionados y respuestas a mensajes previos, sin acoplamiento al canal

Modela relaciones entre mensajes mediante identificadores **opacos y neutrales**, no mediante tipos de Telegram, WhatsApp o Teams. Cada mensaje entrante debe poder transportar como mínimo `messageId`, `conversationId`, `role`, `content`, `createdAt` opcional y `replyToMessageId` opcional. El host puede conservar IDs externos y metadatos de canal en un campo opaco, pero la biblioteca no interpreta esos formatos ni integra SDKs. La salida debe indicar `inReplyToMessageId` como ID interno del mensaje al que responde; el host se ocupa de enviar la respuesta en su plataforma, mapear IDs y confirmar la entrega. La respuesta del asistente debe tener también su propio `messageId` estable para que pueda ser referenciada después.

- Mantén un grafo o índice acotado por conversación que permita reconstruir la cadena de ancestros y sus ramas, con límites de profundidad, tokens y tiempo. Preserva orden, rol y procedencia; no incluyas silenciosamente mensajes de una rama distinta. El historial cercano puede complementar la rama según una política configurable y documentada; no tratar ese contexto adicional como si fuera parte de la cadena.
- Si un usuario responde al mensaje del asistente «Esa respuesta no es correcta» o «Revisa nuevamente», recupera primero ese mensaje y sus antecesores relevantes, incluyendo la pregunta previa. Pasa esa relación al modelo como contexto, sin reglas léxicas especiales para esas frases. Si se necesita o se solicita volver a consultar fuentes, el modelo puede decidir usar la herramienta web siempre que esté habilitada; si no está disponible o falla, no afirmar que se verificó. No garantizar que un modelo pequeño detecte o corrija siempre el error: evaluarlo.
- Si `replyToMessageId` no existe, pertenece a otra conversación o fue compactado, devuelve una advertencia estructurada y utiliza solo lo recuperable según la política configurada; si falta contexto esencial, solicita una aclaración. No recuperar mensajes de otro usuario/conversación sin autorización del host. No exponer la inexistencia de un mensaje como fuga de información de otra conversación.
- Para historial compacto, define un mecanismo opcional de resolución de mensajes externos proporcionado por el host; antes de llamar al resolver, exige contexto de autorización aportado por el host y valida que la respuesta pertenece al ámbito permitido. Si el mensaje ya no está disponible, sé explícito. Protege contra ciclos, referencias inválidas, profundidad excesiva y colisiones de IDs.
- Pruebas: dos ramas desde una pregunta; respuesta a una respuesta antigua y no solo al último turno; corrección sin repetir la pregunta; referencia inexistente, compactada o a otro ámbito; mensaje duplicado; concurrencia; exportar/restaurar y responder nuevamente. La relación al canal no autoriza por sí sola el acceso: el host determina participantes, permisos y aislamiento.

### 11.2 Inicialización, memoria y compactación

La sesión debe aceptar al iniciarse historial importado, resúmenes previos y metadatos/relaciones de mensajes, con esquema y versión documentados. Debe poder reanudarse mediante estado exportado o inicialización con historial, con reglas claras de precedencia si ambos se proporcionan. Validar IDs, orden, roles, límites y referencias. Un resumen importado es **contexto derivado**, no una instrucción de sistema ni verdad garantizada; conservar procedencia y ámbito cuando se conozcan.

Los mensajes nuevos se mantienen en memoria durante la vida de la sesión. Implementa `compact()` manual y modo automático configurable por límites de tokens estimados/contados y/o número de mensajes. El host debe conocer el presupuesto y el criterio de activación. La compactación puede usar un resumidor inyectable o una estrategia determinista; no exigir una segunda llamada a un modelo. Conservar mensajes recientes, relaciones indispensables, preguntas pendientes y referencias relevantes dentro de límites, sin permitir que crezcan indefinidamente. El resumen debe distinguir hechos confirmados, afirmaciones del usuario, respuestas previas y asuntos pendientes en la medida posible; no presentarlo como certeza.

Compactar realmente debe eliminar del estado activo las referencias a objetos y bytes descartados, incluyendo copias en índices/cachés propios del harness; no basta con excluirlos del prompt. Documenta qué memoria es gestionada por el runtime/GC y que no puede garantizarse liberación inmediata ni borrado de copias en logs, proveedores o almacenamiento del host. Define cómo los artefactos y adjuntos pasan a referencias externas o se liberan, con control del host. Emite estadísticas antes/después y warnings, sin registrar contenido privado por defecto. Prueba umbral, compactación manual/automática, repetición, límites, rama parcialmente compactada, exportación/restauración y memoria retenida lógicamente; no prometas medir liberación instantánea del heap.

### 11.3 Resultado estructurado y partes mixtas

El resultado normativo debe separar `status` de `content`, donde `content` es un array ordenado de objetos discriminados por `type`:

```json
{
  "version": 1,
  "status": "completed",
  "conversationId": "conversation-1",
  "messageId": "assistant-2",
  "inReplyToMessageId": "user-1",
  "content": [
    { "type": "text", "text": "Aquí está el resultado." },
    { "type": "json", "value": { "ok": true } },
    { "type": "artifact", "artifactId": "a-1", "filename": "index.html", "mimeType": "text/html", "sizeBytes": 125, "transfer": { "mode": "chunked" } }
  ],
  "toolExecutions": [],
  "warnings": [],
  "usage": null
}
```

Este ejemplo es ilustrativo. Define para cada variante su esquema exacto, incluidos campos obligatorios y códigos de versión. `json.value` es un valor JSON real, no texto que el consumidor deba adivinar; un texto que casualmente parezca JSON sigue siendo `text` si no se validó y declaró como tal. Un archivo JSON es un `artifact` con MIME apropiado, no necesariamente un bloque `json`. Los bloques pueden combinarse y repetirse. Los artefactos pequeños incluyen su contenido codificado o descriptor acordado; los grandes usan el protocolo de partes de la sección 6, con correlación por `artifactId` y manifiesto, no contenido faltante silencioso. Define también eventos de inicio/parte/final/error y comportamiento si el turno se cancela a mitad de transferencia.

Para `needs_input`, incluye bloque `question` con texto, ID de pregunta, opciones opcionales, posibilidad de texto libre y estado de reanudación opaco; no exijas botones. `failed` debe incluir código, mensaje seguro, recuperabilidad y procedencia sin secretos. Evita duplicar `text` o `artifacts` en campos paralelos que puedan desincronizarse; si conservas aliases por compatibilidad, especifica precedencia y pruebas de consistencia. Las llamadas y resultados de herramientas se exponen como metadatos acotados y redactados, no como evidencia automática de éxito de la tarea. Documenta esquemas JSON y ejemplos para todos los estados, incluyendo texto + archivos múltiples.

### 11.4 Cambio de proveedor/modelo durante la sesión

Implementa una operación explícita, por ejemplo `await session.setProvider(providerConfig)`, con semántica documentada. Debe preservar historial, relaciones, herramientas autorizadas y resumen, salvo configuración explícita del host. Recargar capacidades del nuevo par proveedor/modelo/versión, invalidar cachés pertinentes y recalcular límites efectivos de contexto. Eliminar supuestos y guías específicos del modelo anterior. Las capacidades deben representar `supported`, `unsupported` o `unknown` y su fuente; distinguir metadatos declarados, overrides del host y capacidades observadas. Si la detección falla, no asumir soporte: degradar de forma clara o pedir configuración.

Define y prueba cambio con turno activo: elegir **rechazar o esperar** y documentarlo; nunca cambiar el proveedor a mitad de una misma ejecución. Maneja cambio a un contexto más pequeño mediante compactación o error explícito antes de continuar; no truncar silenciosamente información crítica. Revisa la compatibilidad del historial multimodal y tool calls con el nuevo adaptador; si una imagen o un resultado no puede representarse, degradar con advertencia y sin inventar que fue procesado. Prueba cambios visión→solo texto, tools→sin tools, contextos distintos, fallo de detección, fallos de conexión y regreso al modelo anterior; no perder el estado ni filtrar secretos.

### 11.5 Video como secuencia de fotogramas

Implementa un módulo opcional separado que, cuando no haya entrada de video nativa pero sí visión para imágenes, extraiga una secuencia acotada de frames —por ejemplo mediante un adaptador FFmpeg opcional— y los envíe al proveedor con visión según su contrato. Debe funcionar con archivos suministrados por el host y tener pruebas con fixture pequeño generado o incluido bajo licencia adecuada. Si FFmpeg no está instalado, las pruebas unitarias usan un extractor falso; la prueba de integración real se omite con motivo explícito.

Configura duración/tamaño máximos, número de frames, resolución, tiempo de extracción, política de muestreo y orden; adjunta timestamp a cada frame. Usa selección uniforme como baseline, sin afirmar que detecta todos los eventos. No cargar todos los frames del video sin límite. Si excede el contexto o el proveedor no acepta varias imágenes simultáneas, agrupar dentro de límites o procesar por lotes, conservando timestamps y advirtiendo que resumir lotes puede perder información. El resultado indica estrategia (`native_video`, `frames`, etc.), frames usados y si hubo audio/transcripción. Sin STT, informar que el audio no se analizó; si tampoco hay visión, declarar la limitación en vez de fingir análisis. Los bytes temporales y procesos externos tienen límites y limpieza. Un adaptador de video nativo puede sustituir esta estrategia solo si el modelo **y el adaptador** lo soportan realmente.

### 11.6 Runner genérico, resultados persistentes y comparaciones

Proporciona un CLI documentado que acepte proveedor, modelo, endpoint, selección de suite/casos, parámetros, directorio de salida y opcionalmente configuración de otro harness. Ejemplo conceptual:

```bash
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite e2e --output results/
node scripts/eval.mjs --provider ollama --model lfm3-omni:latest --suite e2e --output results/
node scripts/compare.mjs --runs results/.../run-a results/.../run-b
```

Crear por cada ejecución un subdirectorio seguro y único, por ejemplo `results/<provider>/<model-slug>/<run-id>/`, con timestamp UTC más identificador aleatorio y creación exclusiva para evitar colisiones. Mantener el nombre original del modelo en el manifiesto; sanitizar nombres y evitar traversal. No sobrescribir ejecuciones anteriores ni archivos de casos repetidos. Permitir establecer la carpeta de salida, documentar espacio y retención. Separar fixtures versionados de resultados generados y excluir resultados locales del repositorio por defecto, con una muestra sintética opcional y segura.

Organizar fixtures, suites, runner, evaluadores y reportes por categoría con IDs estables, fácilmente localizables; incluir `README` e índice de resultados. Cada ejecución guarda manifiesto con versión/commit del harness, versión del runner/dataset, proveedor/modelo y digest si se conoce, cuantización/hardware si se dispone, parámetros, fecha, semillas cuando corresponda y estado de cada caso; registrar `unknown` cuando falte información. Guardar resultados por caso, métricas agregadas y reporte legible, evitando secretos, datos personales y respuestas privadas por defecto.

Cuando una prueba genere artefactos, guardar de manera segura los bytes reconstruidos por caso, sus metadatos y checksum; para una landing page conserva `index.html` y recursos asociados cuando se generen, de forma que el usuario pueda inspeccionarlos. Verifica paths, tamaño y colisiones; nunca ejecutes contenido generado durante la evaluación sin aislamiento. Advierte que HTML no confiable puede ejecutar scripts o acceder a la red y sugiere abrirlo en entorno aislado. No publicar automáticamente resultados o artefactos en GitHub.

El comparador debe aceptar **dos o más ejecuciones**, incluidas ejecuciones del mismo harness con modelos distintos y de versiones diferentes del harness con el mismo modelo. Alinear por IDs y versión de dataset, modalidad y criterios; mostrar casos omitidos/incomparables y cambios de configuración. Reportar métricas por caso y agregadas, éxito de herramientas, evidencia, calidad de archivos, latencia y uso cuando se midan; indicar muestras pequeñas y repetibilidad. No atribuir una mejora al harness si también cambió el modelo, hardware o dataset. Mantener resultados antiguos inmutables y generar comparaciones en una carpeta o archivo nuevo.

El E2E debe usar Ollama local disponible, sin depender de él para `npm test` offline. Proporcionar comando explícito que compruebe conexión y disponibilidad del modelo solicitado; reportar skip o error informativo según el modo, sin descargar modelos automáticamente ni enviar datos a proveedores remotos. Ejecutar escenarios reales de texto, herramientas, hilo, imagen y video por frames cuando las capacidades y dependencias lo permitan, registrando lo omitido.

### 11.7 Idiomas, modularidad y software libre

No limites el núcleo a español/inglés: los mensajes, resultados y JSON Schema deben soportar Unicode y preservar texto sin normalizaciones destructivas. Responder normalmente en el idioma del usuario o preferencia explícita, sin listas exhaustivas de palabras; reconocer que el comportamiento depende del modelo, adaptador y tarea. Documentar idiomas **medidos** y desconocidos, no prometer que se soportan todos o que funcionarán igual que la ficha del modelo.

Dividir el proyecto por responsabilidades con módulos cohesionados y APIs pequeñas: contratos, sesión/estado, loop de herramientas, adaptadores, artefactos, multimedia opcional y evaluación. Evitar un único archivo controlador gigante; no crear microarchivos o abstracciones innecesarias solo para reducir líneas. Incluir un mapa de dependencias y reglas para que el núcleo no importe integraciones opcionales; verificarlo con pruebas o análisis estático. Extensiones y dependencias opcionales no deben cargarse en el camino mínimo.

Como proyecto público en GitHub: incluir licencia compatible elegida explícitamente, avisos y atribuciones, `CONTRIBUTING`, política de reporte privado de vulnerabilidades, plantillas mínimas si aportan valor, CI offline para versiones de Node soportadas, instrucciones para E2E opt-in, `.gitignore` de modelos, credenciales y resultados, y controles para que logs/fixtures no contengan secretos. Documentar versiones, estabilidad de contratos, cambios incompatibles y política de publicación. No ejecutar pruebas live con credenciales en pull requests no confiables.

## 12. Plan de implementación

1. Inspecciona la biblioteca previa y documenta inventario, problemas, opciones de dependencias, decisiones y alcance mínimo. Identifica funciones anteriores que merezcan conservarse como ideas, no como obligación de portarlas.
2. Especifica contratos y un diagrama corto del loop; define supuestos y límites de seguridad.
3. Implementa el núcleo y adaptadores de proveedores. Añade herramientas de prueba inyectables, sin herramientas privilegiadas por defecto.
4. Implementa el contrato de artefactos, ejemplo de herramienta web separada y ejemplo de imágenes. El soporte de video mediante extracción de fotogramas debe estar implementado como adaptador opcional funcional y probado; no debe introducir dependencias multimedia obligatorias en el núcleo.
5. Añade pruebas, corpus y runner de evaluación. Implementa escenarios de falla y seguridad antes de medir modelos.
6. Ejecuta pruebas disponibles; ejecuta live solo si el entorno lo permite. Documenta resultados reales y lo omitido, incluyendo razones.
7. Entrega guía de uso, decisiones de arquitectura, seguridad, evaluación y migración conceptual desde libAgentKit. Señala las funcionalidades del proyecto anterior que no fueron portadas y su ubicación alternativa.

Trabaja incrementalmente: después de cada etapa ejecuta las pruebas relevantes. Ante una característica dudosa, prefiere eliminarla o dejar una interfaz de extensión frente a añadir un subsistema grande sin evidencia.

## 13. Entregables y criterios de aceptación

Entrega el código fuente, lockfile, pruebas automatizadas, CI, ejemplos ejecutables y documentación. La documentación debe incluir instalación, API, proveedores y capacidades, registro de herramientas, archivos fragmentados y reconstrucción, persistencia/aislamiento a cargo del host, privacidad, límites de seguridad, configuración de pruebas live y guía de evaluación. Incluye un inventario de dependencias directas y su justificación, líneas de código y tamaño instalado medidos, aclarando qué excluyen; no conviertas un número de líneas en objetivo a sacrificar por seguridad.

El trabajo se considera aceptable cuando:

- La biblioteca se instala y su suite offline pasa en la versión de Node declarada.
- Un proveedor falso y ambos adaptadores tienen pruebas de contrato; las pruebas live están claramente separadas.
- Una herramienta válida puede ser invocada y sus resultados vuelven al modelo; una herramienta no registrada, no autorizada o con argumentos inválidos no se ejecuta.
- Se respetan límites, cancelación y manejo estructurado de errores; las herramientas con efectos no se reintentan silenciosamente.
- Una pregunta aclaratoria se devuelve como `needs_input` y la sesión puede reanudarse explícitamente.
- Un archivo binario se puede producir y reconstruir tanto en modalidad pequeña como fragmentada, con tamaño y hash comprobados, sin confundir creación con entrega.
- Dos sesiones permanecen aisladas en las pruebas; están documentados la concurrencia y los deberes del host multiusuario.
- Una imagen llega correctamente al adaptador compatible, y una capacidad ausente o desconocida produce comportamiento explícito. El adaptador opcional extrae fotogramas y los entrega al modelo con visión; sin video nativo ni adaptador utilizable se declara la limitación.
- Hay pruebas de no búsqueda, búsqueda fallida, evidencia contradictoria e instrucciones maliciosas en resultados; el sistema no declara una verificación factual simplemente por coincidencia léxica.
- El runner conserva ejecuciones y artefactos sin sobrescribir, compara al menos dos modelos y versiones del harness, y genera un informe reproducible sin modificar por sí mismo la lógica de producción.
- Son comprobables los hilos con referencias a mensajes anteriores, la importación y compactación real del estado, y el cambio de modelo con actualización de capacidades.
- Los resultados usan bloques discriminados para texto, JSON, archivos y preguntas, incluso en respuestas mixtas; el soporte de video por frames está probado con límites y advierte sobre audio omitido.
- Se entrega un informe honesto de qué se implementó, qué se probó con modelos reales, qué no y qué limitaciones siguen abiertas.

**Al finalizar:** presenta un resumen breve, comandos exactos para instalar y probar, resultados reales, decisiones relevantes y la lista priorizada de pendientes. No declares listo para producción un componente que no haya sido probado en el entorno correspondiente.
