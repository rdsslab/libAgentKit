# `media/frames` — video por fotogramas (v2 §11.5)

Adaptador opcional de producción para modelos SIN entrada de video nativa
pero CON visión de imágenes: extrae una secuencia **acotada** de fotogramas
con FFmpeg y los entrega como adjuntos de imagen que el núcleo ya entiende.

## Contratos honestos

- `strategy: "frames"` — nunca se afirma análisis de video nativo.
- Cada fotograma lleva su **timestamp**; el muestreo uniforme es el baseline
  y **no** garantiza detectar todos los eventos del video.
- **El audio NO se analiza** (no hay STT aquí): el texto de contexto que el
  host inyecta lo declara explícitamente.
- Acotado: `maxFrames` (6), ventana `maxDurationSec` (60 s), ancho 512,
  tope de bytes, timeouts y limpieza de temporales en `finally`.

## Uso

```js
import { createVideoFrameExtractor, prepareVideoAttachments } from "@rdsslab/agentkit/tools/media/frames/index.js";

const extractor = createVideoFrameExtractor({ maxFrames: 4, width: 512 });
const extracted = await extractor.extractFrames({ data: videoBytes, mimeType: "video/mp4" });
const { attachments, contextText } = prepareVideoAttachments(extracted, { label: "clip.mp4" });

// El host envía el turno con las imágenes + el texto de contexto:
await session.send({ text: `Resume el video.\n\n${contextText}`, attachments });
```

## Degradación

- **FFmpeg ausente**: inyecta tu propia `implementation` (tests usan una
  fake; la integración real se omite con motivo explícito — ver
  `tests/tools.frames.test.js`).
- **Modelo sin visión**: los adjuntos se omiten con warning
  `CAPABILITY_UNSUPPORTED` (D-07 del núcleo) — nunca se finge análisis.
- Un adaptador de video nativo puede sustituir esta estrategia solo si el
  modelo **y** el adaptador lo soportan realmente.

## Medido

En esta máquina (i3-1115G4, CPU): clip bicolor 2 s → 2 fotogramas; ambos
modelos de referencia identificaron azul→amarillo (`live.video.frames.es`,
corpus core.v1). Duraciones de turno en `results/`.
