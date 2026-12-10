import fs from 'node:fs';

/**
 * Versión del agente leída de su package.json, para que la CLI y el servidor MCP
 * no queden desactualizados respecto de la release (antes estaba escrita a mano en ambos).
 */
export const AGENT_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
).version;
