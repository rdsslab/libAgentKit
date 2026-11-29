/**
 * Clasificación determinista de hallazgos del E2E: fallo del MODELO frente a
 * una ACCIÓN del HARNESS. Es regla de puntuación, no del core: vive en tests/.
 *
 * No decide si una respuesta es "buena": solo explica por qué un check falló o
 * qué reparación se aplicó, usando las señales que el propio runner ya guarda.
 * Así el informe deja de depender de leerArtifacts a mano.
 */

const SENALES_CORTE = new Set([
  "llaves_sin_cerrar",
  "declaracion_incompleta",
  "cerco_sin_cerrar",
  "bucle_repeticion",
  "identificador_repetido",
  "ejemplos_recortados",
]);

const entrada = (prueba, sub, check, clasificacion, senal, detalle = "", tipo = "fallo") => ({
  prueba,
  sub,
  check,
  clasificacion,
  senal,
  detalle: String(detalle || "").slice(0, 240),
  tipo,
});

/** P02: herramientas anunciadas y ofrecidas, pero sin `tool_calls`. */
export function diagnosticarP02(p02 = {}) {
  const hallazgos = [];
  for (const sub of ["ip", "web"]) {
    const prueba = p02[sub];
    if (!prueba || prueba.exito) continue;
    const ofrecidas = prueba.toolsOfrecidos || [];
    if (!ofrecidas.length) {
      hallazgos.push(entrada(
        "P02", sub, "herramientas_ofrecidas", "harness", "sin_herramientas",
        "La respuesta no incluía herramientas disponibles.",
      ));
      continue;
    }
    hallazgos.push(entrada(
      "P02", sub, "tool_calls", "modelo", "sin_tool_calls",
      `Ofrecidas: ${ofrecidas.join(", ")}; herramientaLlamada=${Boolean(prueba.herramientaLlamada)}`,
    ));
  }
  return hallazgos;
}

/** P05: truncamiento, sintaxis y comportamiento, más las reparaciones aplicadas. */
export function diagnosticarP05(p05 = {}) {
  const hallazgos = [];
  for (const [lenguaje, salida] of Object.entries(p05.salidas || {})) {
    const calidad = salida.calidad || {};
    const senales = salida.senalesTruncamiento || [];
    const reparaciones = salida.reparaciones || [];

    for (const reparacion of reparaciones) {
      hallazgos.push(entrada(
        "P05", lenguaje, "reparacion", "harness", reparacion.split(":")[0],
        reparacion, "accion",
      ));
    }

    const sintaxisInvalida = calidad.sintaxis?.valida === false;
    if (sintaxisInvalida) {
      const Corte = senales.some((senal) => SENALES_CORTE.has(senal));
      hallazgos.push(entrada(
        "P05", lenguaje, "sintaxis", "modelo", Corte ? "truncamiento" : "sintaxis_invalida",
        Corte ? `Señales: ${senales.join(", ")}` : calidad.sintaxis.error,
      ));
      // Los casos funcionales son consecuencia del corte: no los duplicamos.
      continue;
    }

    for (const caso of calidad.funcional?.casos || []) {
      if (!caso.passed) {
        hallazgos.push(entrada("P05", lenguaje, caso.name, "modelo", "comportamiento", caso.detail));
      }
    }
  }
  return hallazgos;
}

/** P06: assets truncados, enlaces ausentes y selectores que no enganchan. */
export function diagnosticarP06(p06 = {}) {
  const hallazgos = [];
  const archivos = p06.archivosEvaluados || {};
  const jsPresente = Boolean(p06.codigo?.js);

  for (const clave of ["css", "js"]) {
    if (archivos[`${clave}Truncado`]) {
      hallazgos.push(entrada(
        "P06", "landing", `${clave}_truncado`, "modelo", `${clave}_truncado`,
        `El modelo se cortó antes de cerrar el asset ${clave}.`,
      ));
    }
  }
  if (archivos.jsIncrustado && archivos.jsTruncado) {
    hallazgos.push(entrada(
      "P06", "landing", "js_rescatado", "harness", "js_incrustado_truncado",
      "Se puntúa el <script> sin cierre en vez de descartarlo.", "accion",
    ));
  }
  if (archivos.cssIncrustado && archivos.cssTruncado) {
    hallazgos.push(entrada(
      "P06", "landing", "css_rescatado", "harness", "css_incrustado_truncado",
      "Se puntúa el <style> sin cierre en vez de descartarlo.", "accion",
    ));
  }

  for (const caso of p06.funcional?.casos || []) {
    if (caso.passed) continue;
    let senal = "check_fallido";
    if (caso.name === "enlaza_js" && jsPresente) senal = "sin_enlace_js";
    if (caso.name === "js_escucha_eventos" && jsPresente) senal = "sin_eventos";
    if (/referencia|coinciden/.test(caso.name)) senal = "selectores_ausentes";
    hallazgos.push(entrada("P06", "landing", caso.name, "modelo", senal, caso.detail));
  }
  return hallazgos;
}

/** Diagnóstico completo de una corrida ya agregada. */
export function buildDiagnostico(pruebas = {}) {
  return [
    ...(pruebas.p02 ? diagnosticarP02(pruebas.p02) : []),
    ...(pruebas.p05 ? diagnosticarP05(pruebas.p05) : []),
    ...(pruebas.p06 ? diagnosticarP06(pruebas.p06) : []),
  ];
}

export function resumirDiagnostico(hallazgos = []) {
  const fallos = hallazgos.filter((item) => item.tipo === "fallo");
  return {
    total: hallazgos.length,
    fallos: fallos.length,
    acciones: hallazgos.length - fallos.length,
    modelo: fallos.filter((item) => item.clasificacion === "modelo").length,
    harness: fallos.filter((item) => item.clasificacion === "harness").length,
  };
}

export default {
  diagnosticarP02,
  diagnosticarP05,
  diagnosticarP06,
  buildDiagnostico,
  resumirDiagnostico,
};
