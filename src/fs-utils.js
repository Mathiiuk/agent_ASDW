import fs from 'node:fs';
import path from 'node:path';

/**
 * Códigos de error transitorios de Windows al renombrar (antivirus, indexador o un editor con el archivo abierto)
 */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Pausa síncrona breve, usada solo entre reintentos de renombrado.
 *
 * @param {number} ms - Milisegundos de espera
 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Escribe un archivo de forma atómica: primero en un temporal del mismo directorio y luego lo renombra.
 * Si el proceso se corta a mitad de la escritura, el archivo original queda intacto en lugar de
 * quedar truncado o con YAML/JSON corrupto.
 *
 * @param {string} filePath - Ruta destino
 * @param {string} data - Contenido a escribir
 * @param {BufferEncoding} [encoding='utf-8'] - Codificación
 */
export function writeFileAtomic(filePath, data, encoding = 'utf-8') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // El temporal vive junto al destino para que el rename no cruce de disco
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data, encoding);

  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (error) {
      if (attempt < 5 && RETRYABLE_RENAME_CODES.has(error.code)) {
        sleepSync(20 * attempt);
        continue;
      }
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }
}
