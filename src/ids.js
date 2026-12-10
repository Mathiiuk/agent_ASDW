/**
 * Formato permitido para IDs de tareas y planes (ej: AGT-0012, PLAN-001, AGT-0012-FIX-1).
 * Solo letras, números, punto, guion y guion bajo; debe empezar por letra o número.
 * Impide separadores de ruta ("/", "\"), ".." y metacaracteres de shell, porque los IDs
 * se usan para construir rutas de archivos y nombres de ramas de Git.
 */
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Verifica que un ID sea seguro para usarse en rutas y ramas; lanza un error si no lo es.
 *
 * @param {string} id - Identificador a validar
 * @param {string} [label='ID'] - Nombre del campo para el mensaje de error
 * @returns {string} - El mismo ID, si es válido
 */
export function assertSafeId(id, label = 'ID') {
  // Rechazamos tipos no string, formatos inválidos y secuencias ".." (escape de directorio)
  if (typeof id !== 'string' || !SAFE_ID_PATTERN.test(id) || id.includes('..')) {
    throw new Error(
      `${label} inválido: ${JSON.stringify(id)}. Usa solo letras, números, ".", "-" y "_" (ej: AGT-0012).`
    );
  }
  return id;
}
