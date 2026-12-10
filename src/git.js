import { execFileSync } from 'node:child_process';
import { assertSafeId } from './ids.js';

/**
 * Convierte un texto con espacios, mayúsculas o caracteres especiales en un 'slug' limpio y seguro para ramas de Git.
 * Ejemplo: "Nueva autenticación con OAuth2!" -> "nueva-autenticacion-con-oauth2"
 * 
 * @param {string} text - Texto original a convertir en slug
 * @returns {string} - Texto sanitizado en minúsculas y separado por guiones
 */
export function slugify(text) {
  // Si no se proporciona texto, retornamos una cadena vacía
  if (!text || typeof text !== 'string') {
    return '';
  }

  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Genera el nombre estandarizado de una rama de Git a partir del tipo, ID y título de la tarea.
 * Formato resultante: <tipo>/<id>-<slug>
 * Ejemplo: feat/AGT-0001-cli-git-automation
 * 
 * @param {string} type - Tipo de tarea (feat, fix, refactor, docs, chore, etc.)
 * @param {string} id - Identificador de la tarea (ej: AGT-0001)
 * @param {string} title - Título descriptivo de la tarea
 * @returns {string} - Nombre formateado de la rama Git
 */
export function formatBranchName(type, id, title) {
  // El tipo se reduce a un slug [a-z0-9-]: nunca puede aportar metacaracteres ni "/" extra
  const branchType = slugify(type) || 'feat';
  const cleanId = (id || 'TASK').trim();
  // El ID se valida con el mismo formato seguro que se usa para las rutas de archivos
  assertSafeId(cleanId, 'ID de tarea');
  const slug = slugify(title);

  // Si hay slug, lo concatenamos al ID; de lo contrario solo usamos el ID
  const branchSuffix = slug ? `${cleanId}-${slug}` : cleanId;

  return `${branchType}/${branchSuffix}`;
}

/**
 * Ejecuta Git de forma síncrona SIN pasar por una shell: los argumentos viajan como lista,
 * así que ningún valor (nombre de rama, ID) puede inyectar comandos adicionales.
 *
 * @param {string[]} args - Argumentos de Git (ej: ['status', '--short'])
 * @param {string} cwd - Directorio donde se ejecuta el comando (por defecto el directorio actual)
 * @returns {string} - Salida estándar en texto limpio
 */
function runGit(args, cwd = process.cwd()) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'], // Ocultamos errores directos para manejarlos en JS
  }).trim();
}

/**
 * Verifica que un nombre de rama sea válido para Git y no pueda interpretarse como opción.
 *
 * @param {string} branchName - Nombre de rama a validar
 * @param {string} cwd - Directorio de trabajo
 */
function assertValidBranchName(branchName, cwd) {
  // Un nombre que empieza con "-" sería leído por Git como una opción (ej: --upload-pack)
  if (typeof branchName !== 'string' || !branchName || branchName.startsWith('-')) {
    throw new Error(`Nombre de rama inválido: ${JSON.stringify(branchName)}`);
  }
  try {
    // Git valida las reglas oficiales de nombres de referencias
    runGit(['check-ref-format', '--branch', branchName], cwd);
  } catch {
    throw new Error(`Nombre de rama inválido para Git: ${JSON.stringify(branchName)}`);
  }
}

/**
 * Verifica si el directorio actual es un repositorio de Git válido.
 * 
 * @param {string} cwd - Directorio a inspeccionar
 * @returns {boolean} - True si es un repo Git, False en caso contrario
 */
export function isGitRepo(cwd = process.cwd()) {
  try {
    const output = runGit(['rev-parse', '--is-inside-work-tree'], cwd);
    return output === 'true';
  } catch {
    // Si el comando falla, no es un repositorio Git
    return false;
  }
}

/**
 * Obtiene el nombre de la rama actual en el repositorio Git.
 * 
 * @param {string} cwd - Directorio de trabajo
 * @returns {string} - Nombre de la rama activa (ej: 'main' o 'feat/AGT-0001')
 */
export function getCurrentBranch(cwd = process.cwd()) {
  let branch = runGit(['branch', '--show-current'], cwd);
  
  // Fallback para entornos CI en "detached HEAD" (ej. GitHub Actions)
  if (!branch) {
    try {
      branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
      if (branch === 'HEAD') {
        // Sigue detached, usar variable de entorno de GitHub o short hash
        branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || runGit(['rev-parse', '--short', 'HEAD'], cwd);
      }
    } catch {
      branch = '';
    }
  }
  return branch;
}

/**
 * Comprueba si existen cambios no commiteados o sin guardar en el árbol de trabajo.
 * 
 * @param {string} cwd - Directorio de trabajo
 * @returns {boolean} - True si hay cambios pendientes, False si está limpio
 */
export function hasUncommittedChanges(cwd = process.cwd()) {
  const status = runGit(['status', '--short'], cwd);
  // Si la salida no está vacía, existen cambios sin confirmar
  return status.length > 0;
}

/**
 * Comprueba si una rama de Git existe localmente.
 * 
 * @param {string} branchName - Nombre de la rama a verificar
 * @param {string} cwd - Directorio de trabajo
 * @returns {boolean} - True si la rama existe localmente
 */
export function branchExists(branchName, cwd = process.cwd()) {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Conmuta a una rama de Git. Si no existe y 'createIfNotExists' es true, crea la rama y cambia a ella.
 * 
 * @param {string} branchName - Nombre de la rama destino
 * @param {object} options - Opciones de configuración
 * @param {boolean} options.createIfNotExists - Si es true, crea la rama si no existe
 * @param {string} options.cwd - Directorio de trabajo
 * @returns {{ success: boolean, branch: string, created: boolean }} - Resultado de la operación
 */
export function checkoutBranch(branchName, { createIfNotExists = true, cwd = process.cwd() } = {}) {
  // Rechazamos nombres que Git no acepta o que podrían leerse como opciones
  assertValidBranchName(branchName, cwd);
  const exists = branchExists(branchName, cwd);

  // Si ya estamos en esa misma rama, no hacemos nada adicional
  const current = getCurrentBranch(cwd);
  if (current === branchName) {
    return { success: true, branch: branchName, created: false };
  }

  if (exists) {
    // Si la rama ya existe, simplemente conmutamos a ella
    runGit(['checkout', branchName, '--'], cwd);
    return { success: true, branch: branchName, created: false };
  }

  if (createIfNotExists) {
    // Si no existe y se solicitó crearla, usamos checkout -b
    runGit(['checkout', '-b', branchName], cwd);
    return { success: true, branch: branchName, created: true };
  }

  throw new Error(`La rama '${branchName}' no existe y no se autorizó su creación.`);
}
