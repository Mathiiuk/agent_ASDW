import fs from 'node:fs';
import path from 'node:path';
import { getTask, updateTaskStatus } from './task-manager.js';
import { runQualityGates } from './validator.js';
import { assertSafeId } from './ids.js';

/**
 * Analiza los resultados fallidos de los Quality Gates para extraer un diagnóstico estructurado.
 * 
 * @param {Array<object>} results - Colección de resultados de los Quality Gates ejecutados
 * @returns {Array<object>} - Diagnóstico estructurado con tipo de error, comando y sugerencia
 */
/**
 * Reglas de clasificación en orden de prioridad: gana la primera que coincide.
 * Las causas más específicas (timeout, configuración, sintaxis, imports) van antes que
 * las aserciones, porque la salida de un error de sintaxis puede contener la palabra "assert".
 */
const DIAGNOSIS_RULES = [
  {
    category: 'TIMEOUT',
    test: (text, failure) => failure.timedOut || /ETIMEDOUT|superó el timeout/i.test(text),
    suggestion:
      'El gate superó su tiempo máximo. Buscar tests colgados (promesas sin resolver, servidores o timers abiertos) o ajustar "timeouts" en el manifiesto.',
  },
  {
    category: 'CONFIG_ERROR',
    test: (text) =>
      /Gate .* activado pero no tiene comando|ERR_PNPM_NO_SCRIPT|Missing script|command not found|no se reconoce como (un )?comando/i.test(text),
    suggestion: 'Configurar el comando correspondiente en la sección "commands" del manifiesto YAML o en los scripts de package.json.',
  },
  {
    category: 'SYNTAX_ERROR',
    test: (text) => /SyntaxError/.test(text),
    suggestion: 'Error de sintaxis en el archivo. Corregir formato, llaves o palabras clave.',
  },
  {
    category: 'IMPORT_ERROR',
    test: (text) => /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Failed to resolve import|does not provide an export named/i.test(text),
    suggestion: 'Falta un módulo o archivo importado. Verificar la ruta del import o instalar el paquete con pnpm.',
  },
  {
    category: 'TYPECHECK_ERROR',
    test: (text, failure) => /error TS\d+/.test(text) || failure.gate === 'typecheck',
    suggestion: 'Error de tipos de TypeScript. Corregir los tipos en las ubicaciones indicadas sin usar "any" ni desactivar el chequeo.',
  },
  {
    category: 'LINT_ERROR',
    test: (text, failure) => failure.gate === 'lint' || /\d+ problems? \(\d+ errors?|eslint/i.test(text),
    suggestion: 'El linter reportó problemas. Corregir cada regla indicada en las ubicaciones listadas.',
  },
  {
    category: 'ASSERTION_FAILURE',
    test: (text) => /AssertionError|\bassert(ion)?\b|\bexpected\b[\s\S]{0,200}\b(to|but)\b/i.test(text),
    suggestion: 'Una aserción de prueba falló. Ajustar la lógica del código fuente para cumplir el caso de prueba.',
  },
  {
    category: 'RUNTIME_ERROR',
    test: (text) => /\b(TypeError|ReferenceError|RangeError)\b/.test(text),
    suggestion: 'Error en tiempo de ejecución (valor indefinido, variable inexistente o rango inválido). Revisar el stack trace en las ubicaciones indicadas.',
  },
];

/**
 * Extrae ubicaciones "archivo:línea:columna" de la salida de error (sin node_modules ni internos de Node).
 *
 * @param {string} text - Salida de error
 * @param {number} [max=5] - Máximo de ubicaciones a devolver
 * @returns {Array<{ file: string, line: number, column?: number }>} - Ubicaciones únicas en orden de aparición
 */
export function extractErrorLocations(text, max = 5) {
  const regex = /((?:[A-Za-z]:)?[\w@.\/\\-]+\.(?:[cm]?[jt]sx?|feature|vue|svelte|json)):(\d+)(?::(\d+))?/g;
  const seen = new Set();
  const locations = [];
  let match;
  while ((match = regex.exec(text || '')) !== null && locations.length < max) {
    const file = match[1].replace(/\\/g, '/');
    if (file.includes('node_modules/') || file.startsWith('node:')) continue;
    const key = `${file}:${match[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ file, line: Number(match[2]), ...(match[3] ? { column: Number(match[3]) } : {}) });
  }
  return locations;
}

/**
 * Devuelve las líneas relevantes de la salida de error (errores, aserciones, ubicaciones);
 * si no hay ninguna, las últimas líneas. Mantiene el diagnóstico corto para ahorrar tokens.
 *
 * @param {string} text - Salida de error
 * @param {number} [maxLines=30] - Máximo de líneas
 * @param {number} [maxChars=3000] - Máximo de caracteres
 * @returns {string} - Extracto de la salida
 */
export function extractErrorExcerpt(text, maxLines = 30, maxChars = 3000) {
  const lines = (text || '').split(/\r?\n/).filter((l) => l.trim());
  const relevant = lines.filter((l) =>
    /error|fail|✗|×|expected|received|assert|cannot|timeout|:\d+:\d+|\bat\s/i.test(l) && !/node_modules[\\/]/.test(l)
  );
  const picked = (relevant.length > 0 ? relevant.slice(0, maxLines) : lines.slice(-maxLines)).join('\n');
  return picked.length > maxChars ? `${picked.slice(0, maxChars)}\n…` : picked;
}

/**
 * Analiza los resultados fallidos de los Quality Gates para extraer un diagnóstico estructurado.
 *
 * @param {Array<object>} results - Colección de resultados de los Quality Gates ejecutados
 * @returns {Array<object>} - Diagnóstico por gate: categoría, sugerencia, ubicaciones y extracto del error
 */
export function diagnoseFailure(results) {
  const failedGates = results.filter((r) => !r.passed);

  return failedGates.map((failure) => {
    const errorText = failure.error || failure.output || '';
    // Primera regla que coincide; si ninguna aplica, el error queda como desconocido
    const rule = DIAGNOSIS_RULES.find((r) => r.test(errorText, failure));

    return {
      gate: failure.gate,
      command: failure.command,
      category: rule ? rule.category : 'UNKNOWN_ERROR',
      locations: extractErrorLocations(errorText),
      rawError: extractErrorExcerpt(errorText),
      suggestion: rule ? rule.suggestion : 'Revisar la salida de la terminal y los logs detallados.',
    };
  });
}

/**
 * Genera automáticamente el archivo de reporte de ejecución en docs/workflow/executions/<ID>.md
 * 
 * @param {string} id - Identificador de la tarea
 * @param {object} summary - Resumen de la ejecución (iteraciones, estado, resultados)
 * @param {string} projectRoot - Directorio raíz del proyecto
 * @returns {string} - Ruta absoluta del archivo de reporte generado
 */
export function generateExecutionReport(id, summary, projectRoot = process.cwd()) {
  assertSafeId(id, 'ID de tarea');
  const executionsDir = path.join(projectRoot, '.agents', 'workflow', 'executions');
  if (!fs.existsSync(executionsDir)) {
    fs.mkdirSync(executionsDir, { recursive: true });
  }

  const reportPath = path.join(executionsDir, `${id}.md`);
  const timestamp = new Date().toISOString();

  let markdown = `# Reporte de Ejecución Automatizada - ${id}\n\n`;
  markdown += `## 1. Resumen General\n`;
  markdown += `- **ID de Tarea:** ${id}\n`;
  markdown += `- **Estado Final:** ${summary.success ? 'READY_FOR_PR (SUCCESS)' : 'FIXING (REQUIRES_ATTENTION)'}\n`;
  markdown += `- **Fecha y Hora (UTC):** ${timestamp}\n`;
  markdown += `- **Total de Iteraciones (Self-Healing Loop):** ${summary.iterations}\n\n`;

  markdown += `## 2. Resultados de Quality Gates\n`;
  for (const item of summary.results) {
    const statusIcon = item.passed ? '✔ PASS' : '✖ FAIL';
    markdown += `- **${item.gate}**: \`${statusIcon}\` (Comando: \`${item.command}\`)\n`;
    if (!item.passed && item.error) {
      markdown += `  - *Detalle del error:* \`${item.error.split('\n')[0]}\`\n`;
    }
  }

  markdown += `\n## 3. Diagnóstico y Trazabilidad\n`;
  if (summary.success) {
    markdown += `Todos los Quality Gates pasaron satisfactoriamente en ${summary.iterations} iteración(es).\n`;
  } else {
    // Mensaje neutro: el reporte también se genera tras un solo check fallido del modo por fases
    markdown += `Los Quality Gates no quedaron en verde tras ${summary.iterations} iteración(es). Diagnóstico generado:\n\n`;
    summary.diagnostics.forEach((diag) => {
      markdown += `- **Gate ${diag.gate}** [${diag.category}]: ${diag.suggestion}\n`;
      // Ubicaciones detectadas en la salida: el punto de partida de la corrección
      if (diag.locations?.length) {
        markdown += `  - *Ubicaciones:* ${diag.locations.map((l) => `\`${l.file}:${l.line}\``).join(', ')}\n`;
      }
    });
  }

  fs.writeFileSync(reportPath, markdown, 'utf-8');
  return reportPath;
}

/**
 * Ejecuta el bucle autónomo de verificación y auto-reparación de una tarea.
 * 
 * @param {object} options - Parámetros de ejecución
 * @param {string} options.id - Identificador de la tarea (ej: AGT-0003)
 * @param {number} [options.maxRetries=3] - Máximo número de intentos de re-evaluación
 * @param {Function} [options.fixHandler] - Función asíncrona opcional que aplica correcciones automáticas
 * @param {string} [options.projectRoot=process.cwd()] - Directorio raíz del proyecto
 * @returns {Promise<{ success: boolean, iterations: number, results: Array<object>, diagnostics: Array<object>, reportPath: string }>} - Resumen del bucle
 */
export async function runTaskLoop({
  id,
  maxRetries = 3,
  fixHandler = null,
  projectRoot = process.cwd(),
}) {
  const task = getTask(id, projectRoot);
  let iteration = 0;
  let allPassed = false;
  let lastResults = [];
  let diagnostics = [];

  updateTaskStatus(id, 'IN_PROGRESS', projectRoot);

  while (iteration < maxRetries && !allPassed) {
    iteration++;

    // Transición a VERIFYING para evaluar los quality gates
    updateTaskStatus(id, 'VERIFYING', projectRoot);
    const gateExecution = runQualityGates(task, projectRoot);
    lastResults = gateExecution.results;
    allPassed = gateExecution.allPassed;

    if (allPassed) {
      // Si todos los gates pasaron, la tarea queda lista para Pull Request
      updateTaskStatus(id, 'READY_FOR_PR', projectRoot);
      break;
    }

    // Si falló algún gate, diagnosticamos la causa
    diagnostics = diagnoseFailure(lastResults);
    updateTaskStatus(id, 'FIXING', projectRoot);

    // Si se especificó un controlador de auto-reparación y quedan intentos disponibles
    if (fixHandler && typeof fixHandler === 'function' && iteration < maxRetries) {
      await fixHandler(diagnostics, { iteration, maxRetries, projectRoot });
    }
  }

  const reportPath = generateExecutionReport(
    id,
    {
      success: allPassed,
      iterations: iteration,
      results: lastResults,
      diagnostics,
    },
    projectRoot
  );

  return {
    success: allPassed,
    iterations: iteration,
    results: lastResults,
    diagnostics,
    reportPath,
  };
}
