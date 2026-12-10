import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Script intermedio que ejecuta cada gate y, si vence el timeout, mata el árbol de procesos completo
 */
const GATE_CHILD = fileURLToPath(new URL('./gate-child.js', import.meta.url));

/**
 * Marca que gate-child.js imprime en stderr cuando cancela un gate por timeout
 */
const TIMEOUT_MARKER = '__AGT_GATE_TIMEOUT__';

/**
 * Margen extra del timeout externo, por si el proceso intermedio no pudiera cerrar a tiempo
 */
const TIMEOUT_GRACE_MS = 15000;

/**
 * Tiempo máximo por defecto de cada quality gate (10 minutos).
 * Se puede ajustar por tarea en el manifiesto: `timeouts: { default: 300, unit_tests: 120 }` (segundos).
 */
export const DEFAULT_GATE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Salida máxima que se captura por gate. execSync cortaba en 1 MB y lo reportaba como fallo del gate.
 */
const GATE_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Máximo de caracteres de salida que se guardan por gate en los resultados (ahorro de tokens).
 */
export const MAX_GATE_OUTPUT_CHARS = 8000;

/**
 * Recorta un texto largo conservando el principio y, sobre todo, el final
 * (donde los test runners imprimen el resumen y los errores).
 *
 * @param {string} text - Texto original
 * @param {number} [maxChars=MAX_GATE_OUTPUT_CHARS] - Largo máximo del resultado
 * @returns {string} - Texto recortado con un marcador de lo omitido
 */
export function truncateOutput(text, maxChars = MAX_GATE_OUTPUT_CHARS) {
  if (typeof text !== 'string' || text.length <= maxChars) {
    return text || '';
  }
  // 25% para el inicio y 75% para el final
  const head = Math.floor(maxChars * 0.25);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n… [${omitted} caracteres omitidos] …\n${text.slice(-tail)}`;
}

/**
 * Calcula el timeout (ms) de un gate a partir del manifiesto de la tarea.
 *
 * @param {string} gateName - Nombre del gate
 * @param {object} taskManifest - Manifiesto de la tarea
 * @returns {number} - Timeout en milisegundos
 */
function resolveGateTimeout(gateName, taskManifest) {
  const timeouts = taskManifest.timeouts || {};
  const seconds = Number(timeouts[gateName] ?? timeouts.default);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_GATE_TIMEOUT_MS;
}

/**
 * Estados válidos que puede tener una tarea según la máquina de estados del workflow
 */
export const VALID_STATUSES = [
  'BACKLOG',
  'ANALYSIS',
  'PLANNED',
  'WAITING_APPROVAL',
  'READY',
  'IN_PROGRESS',
  'VERIFYING',
  'FIXING',
  'READY_FOR_PR',
  'PR_OPEN',
  'APPROVED',
  'MERGED',
  'DEPLOYING',
  'MONITORING',
  'DONE',
  'INCIDENT',
  'ROLLBACK',
];

/**
 * Tipos de tareas admitidos en las convenciones del repositorio
 */
export const VALID_TYPES = [
  'feat',
  'feature',
  'fix',
  'hotfix',
  'refactor',
  'redesign',
  'security',
  'test',
  'docs',
  'chore',
];

/**
 * Valida que un manifiesto de tarea cumpla con la estructura y campos obligatorios.
 * 
 * @param {object} manifest - Objeto con los datos del manifiesto YAML
 * @returns {{ valid: boolean, errors: string[] }} - Resultado de la validación
 */
export function validateManifest(manifest) {
  const errors = [];

  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, errors: ['El manifiesto es nulo o no es un objeto válido.'] };
  }

  // Validación de campo 'id'
  if (!manifest.id || typeof manifest.id !== 'string') {
    errors.push('El campo obligatorio "id" falta o no es un string.');
  }

  // Validación de campo 'title' (o 'summary')
  const title = manifest.title || manifest.summary;
  if (!title || typeof title !== 'string') {
    errors.push('El campo obligatorio "title" (o "summary") falta o no es un string.');
  }

  // Validación de campo 'type'
  if (!manifest.type || !VALID_TYPES.includes(manifest.type.toLowerCase())) {
    errors.push(`El campo "type" es inválido. Debe ser uno de: ${VALID_TYPES.join(', ')}.`);
  }

  // Validación de campo 'status'
  if (!manifest.status || !VALID_STATUSES.includes(manifest.status.toUpperCase())) {
    errors.push(`El campo "status" es inválido. Debe ser uno de: ${VALID_STATUSES.join(', ')}.`);
  }

  // Validación de quality_gates
  if (!manifest.quality_gates || typeof manifest.quality_gates !== 'object') {
    errors.push('El campo "quality_gates" debe ser un objeto con los gates requeridos.');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Lockfiles que identifican a cada gestor de paquetes, en orden de prioridad
 */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

/**
 * Opción de cada gestor para ejecutar sobre otra carpeta, y su forma de correr binarios locales
 */
const PM_SYNTAX = {
  npm: { dirFlag: '--prefix', exec: 'npx' },
  pnpm: { dirFlag: '--dir', exec: 'pnpm exec' },
  yarn: { dirFlag: '--cwd', exec: 'yarn' },
  bun: { dirFlag: '--cwd', exec: 'bunx' },
};

/**
 * Detecta el gestor de paquetes de una carpeta: campo "packageManager" de package.json o lockfile.
 * Antes los gates por defecto usaban siempre npm, aunque el proyecto usara pnpm.
 *
 * @param {string} dir - Carpeta a inspeccionar
 * @returns {'npm'|'pnpm'|'yarn'|'bun'|null} - Gestor detectado, o null si no hay indicios
 */
export function detectPackageManager(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
    // Ej: "packageManager": "pnpm@11.2.2"
    const declared = String(pkg.packageManager || '').split('@')[0];
    if (PM_SYNTAX[declared]) {
      return declared;
    }
  } catch {
    // Sin package.json legible: seguimos con los lockfiles
  }
  const match = LOCKFILES.find(([file]) => fs.existsSync(path.join(dir, file)));
  return match ? match[1] : null;
}

/**
 * Obtiene el comando por defecto para un quality gate si no está especificado en el manifiesto,
 * usando el gestor de paquetes del proyecto (npm si no se detecta ninguno).
 *
 * @param {string} gateName - Nombre del gate
 * @param {string} projectRoot - Directorio raíz del proyecto
 * @returns {string|null} - Comando, o null si el gate no tiene comando por defecto
 */
export function getDefaultGateCommand(gateName, projectRoot) {
  const hasFrontend = fs.existsSync(path.join(projectRoot, 'frontend', 'package.json'));
  // En monorepos con frontend/ el lockfile puede estar en frontend/ o en la raíz
  const pm =
    (hasFrontend && detectPackageManager(path.join(projectRoot, 'frontend'))) || detectPackageManager(projectRoot) || 'npm';
  const syntax = PM_SYNTAX[pm];
  const prefix = hasFrontend ? `${pm} ${syntax.dirFlag} frontend` : pm;

  switch (gateName) {
    case 'build':
      return `${prefix} run build`;
    case 'lint':
      return `${prefix} run lint`;
    case 'typecheck':
      return hasFrontend ? 'node frontend/node_modules/typescript/bin/tsc -b frontend' : `${syntax.exec} tsc --noEmit`;
    case 'security':
      return `${prefix} audit`;
    case 'unit_tests':
      return `${prefix} test`;
    case 'integration_tests':
      return `${prefix} run test:integration`;
    case 'e2e':
      return `${prefix} run test:e2e`;
    default:
      return null;
  }
}

/**
 * Ejecuta los Quality Gates configurados en el manifiesto de una tarea.
 * 
 * @param {object} taskManifest - Manifiesto de la tarea a verificar
 * @param {string} projectRoot - Directorio de trabajo
 * @returns {{ allPassed: boolean, results: Array<{ gate: string, command: string, passed: boolean, durationMs?: number, timedOut?: boolean, output: string, error?: string }> }} - Resultados (salidas recortadas a MAX_GATE_OUTPUT_CHARS)
 */
export function runQualityGates(taskManifest, projectRoot = process.cwd()) {
  const gates = taskManifest.quality_gates || {};
  const commands = taskManifest.commands || {};
  const results = [];
  let allPassed = true;

  for (const [gateName, isEnabled] of Object.entries(gates)) {
    if (isEnabled) {
      const command = commands[gateName] || getDefaultGateCommand(gateName, projectRoot);

      if (!command) {
        // Si el gate está activo pero no hay comando asignado, se marca como advertencia/fallo
        results.push({
          gate: gateName,
          command: 'N/A',
          passed: false,
          output: '',
          error: `Gate "${gateName}" activado pero no tiene comando configurado ni default.`,
        });
        allPassed = false;
        continue;
      }

      const timeoutMs = resolveGateTimeout(gateName, taskManifest);
      const startedAt = Date.now();
      // El gate corre a través de gate-child.js, que aplica el timeout matando todo el árbol de procesos:
      // un test colgado ya no congela al agente ni queda corriendo huérfano
      const proc = spawnSync(process.execPath, [GATE_CHILD, String(timeoutMs), TIMEOUT_MARKER, command], {
        cwd: projectRoot,
        encoding: 'utf-8',
        // Respaldo por si el proceso intermedio no terminara
        timeout: timeoutMs + TIMEOUT_GRACE_MS,
        maxBuffer: GATE_MAX_BUFFER,
        windowsHide: true,
      });
      const durationMs = Date.now() - startedAt;
      const stdout = (proc.stdout || '').trim();
      const rawStderr = proc.stderr || '';
      const timedOut = proc.error?.code === 'ETIMEDOUT' || rawStderr.includes(TIMEOUT_MARKER);
      const stderr = rawStderr.replace(TIMEOUT_MARKER, '').trim();

      if (!proc.error && proc.status === 0) {
        results.push({ gate: gateName, command, passed: true, durationMs, output: truncateOutput(stdout) });
        continue;
      }

      // Armamos un mensaje de error que explique la causa (timeout, código de salida o fallo al lanzar)
      let reason;
      if (timedOut) {
        reason = `Gate "${gateName}" cancelado: superó el timeout de ${Math.round(timeoutMs / 1000)} s (ETIMEDOUT).`;
      } else if (proc.error) {
        reason = `No se pudo ejecutar el comando: ${proc.error.message}`;
      } else {
        reason = `Command failed: ${command} (código de salida ${proc.status})`;
      }
      results.push({
        gate: gateName,
        command,
        passed: false,
        durationMs,
        timedOut,
        output: '',
        error: truncateOutput([stdout, stderr, reason].filter(Boolean).join('\n')),
      });
      allPassed = false;
    }
  }

  return {
    allPassed,
    results,
  };
}
