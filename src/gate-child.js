// Proceso intermedio que ejecuta el comando de un quality gate con timeout.
// Existe porque spawnSync({ timeout }) solo mata a la shell: en Windows el proceso real
// (ej: un test colgado) quedaba huérfano y seguía corriendo. Aquí matamos el árbol completo.
//
// Uso (lo invoca src/validator.js): node gate-child.js <timeoutMs> <marcaDeTimeout> <comando>
import { spawn, spawnSync } from 'node:child_process';

const [timeoutArg, timeoutMarker, command] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg);

/**
 * Mata un proceso y todos sus descendientes.
 *
 * @param {number} pid - PID del proceso raíz
 */
function killTree(pid) {
  if (process.platform === 'win32') {
    // /T incluye los procesos hijos, /F fuerza el cierre
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      // PID negativo: todo el grupo de procesos (el hijo se lanzó con detached)
      process.kill(-pid, 'SIGKILL');
    } catch {
      // El grupo ya terminó
    }
  }
}

// La salida del comando va directo a nuestros stdout/stderr, que el validador captura
const child = spawn(command, {
  shell: true,
  stdio: 'inherit',
  windowsHide: true,
  // En POSIX el hijo encabeza su propio grupo de procesos para poder matarlo entero
  detached: process.platform !== 'win32',
});

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  killTree(child.pid);
}, timeoutMs);

child.on('error', (error) => {
  clearTimeout(timer);
  console.error(`No se pudo ejecutar el comando: ${error.message}`);
  process.exit(127);
});

child.on('exit', (code) => {
  clearTimeout(timer);
  if (timedOut) {
    // Marca para que el validador distinga un timeout de un fallo normal
    console.error(timeoutMarker);
    process.exit(124);
  }
  process.exit(code ?? 1);
});
