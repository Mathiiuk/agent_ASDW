import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './fs-utils.js';
import { listTasks } from './task-manager.js';

/**
 * Rutas estándar para los archivos del sistema de memoria Graphify
 */
export const MEMORY_PATHS = {
  dir: path.join('.agents', 'memory'),
  graph: path.join('.agents', 'memory', 'graph.json'),
  context: path.join('.agents', 'memory', 'context.md'),
  lessons: path.join('.agents', 'memory', 'lessons.json'),
};

/**
 * Asegura que el directorio de memoria exista dentro de .agents/
 * 
 * @param {string} projectRoot - Directorio raíz del proyecto
 */
export function ensureMemoryDir(projectRoot = process.cwd()) {
  const memDir = path.join(projectRoot, MEMORY_PATHS.dir);
  if (!fs.existsSync(memDir)) {
    fs.mkdirSync(memDir, { recursive: true });
  }
}

/**
 * Extrae los módulos importados en un archivo JavaScript mediante expresiones regulares.
 * 
 * @param {string} content - Contenido del archivo de código fuente
 * @returns {string[]} - Lista de rutas relativas o nombres de paquetes importados
 */
function extractImports(content) {
  const imports = [];
  // Regex para capturar imports estáticos (import ... from '...') y módulos CommonJS (require('...'))
  const importRegex = /(?:import\s+(?:[\w\s{},*]+from\s+)?['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\))/g;
  let match;

  while ((match = importRegex.exec(content)) !== null) {
    imports.push(match[1] || match[2]);
  }

  return imports;
}

/**
 * Resuelve un import relativo al ID (ruta relativa al proyecto) del archivo que importa.
 * Prueba la ruta exacta, con extensión y como carpeta con index.
 *
 * @param {string} specifier - Texto del import (ej: './git.js', '../src/db')
 * @param {string} fromId - ID del archivo que importa (ej: 'src/task-manager.js')
 * @param {Set<string>} knownIds - IDs de los archivos escaneados
 * @returns {string|null} - ID del archivo importado, o null si es un paquete externo o no se encontró
 */
function resolveImport(specifier, fromId, knownIds) {
  if (!specifier.startsWith('.')) {
    return null;
  }
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromId), specifier));
  const candidates = [base];
  for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json']) {
    candidates.push(`${base}${ext}`, `${base}/index${ext}`);
  }
  return candidates.find((c) => knownIds.has(c)) || null;
}

/**
 * Escanea recursivamente un directorio para recopilar archivos de código fuente.
 * 
 * @param {string} dir - Directorio a escanear
 * @param {string[]} extensions - Extensiones permitidas (ej: ['.js', '.ts', '.jsx', '.tsx'])
 * @returns {string[]} - Lista de rutas absolutas de archivos encontrados
 */
function scanFiles(dir, extensions = ['.js', '.ts', '.jsx', '.tsx', '.json', '.feature']) {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'build' || entry.name === '.next' || entry.name === 'coverage') {
      continue;
    }

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...scanFiles(fullPath, extensions));
    } else if (extensions.includes(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }

  return results;
}

/**
 * Construye el Grafo de Conocimiento (Knowledge Graph) del proyecto.
 * Mapea módulos, dependencias, pruebas, tareas y genera un resumen condensado para ahorro de tokens.
 * 
 * @param {string} projectRoot - Directorio raíz del proyecto
 * @returns {object} - Grafo de conocimiento con nodos, aristas y métricas
 */
export function buildKnowledgeGraph(projectRoot = process.cwd()) {
  ensureMemoryDir(projectRoot);

  const nodes = [];
  const edges = [];

  // 1. ESCANEAMOS ARCHIVOS FUENTE EN src/, bin/, tests/, backend/, frontend/, automation/
  const scanDirs = ['src', 'bin', 'tests', 'backend', path.join('frontend', 'src'), 'automation'];
  const allFiles = [];

  for (const sub of scanDirs) {
    const fullSub = path.join(projectRoot, sub);
    if (fs.existsSync(fullSub)) {
      allFiles.push(...scanFiles(fullSub));
    }
  }

  // 2. CONSTRUIMOS NODOS Y RELACIONES DE CÓDIGO
  // IDs de todos los archivos escaneados, para resolver imports relativos al nodo real
  const knownIds = new Set(allFiles.map((f) => path.relative(projectRoot, f).replace(/\\/g, '/')));
  for (const filePath of allFiles) {
    const relativePath = path.relative(projectRoot, filePath).replace(/\\/g, '/');
    const content = fs.readFileSync(filePath, 'utf-8');
    const imports = extractImports(content);
    const isTest = relativePath.startsWith('tests/');
    const isCli = relativePath.startsWith('bin/');

    const node = {
      id: relativePath,
      label: path.basename(filePath),
      type: isTest ? 'test' : isCli ? 'cli' : 'module',
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
      lineCount: content.split('\n').length,
      imports,
    };

    nodes.push(node);

    for (const imp of imports) {
      // "./git.js" desde src/task-manager.js se guarda como "src/git.js" (el ID del nodo),
      // así las consultas encuentran quién depende de cada archivo
      const resolved = resolveImport(imp, relativePath, knownIds);
      edges.push({
        from: relativePath,
        to: resolved || imp,
        relation: 'depends_on',
        ...(resolved ? {} : { external: true }),
      });
    }
  }

  // 3. INCORPORAMOS TAREAS DEL WORKFLOW AL GRAFO
  const tasks = listTasks(projectRoot);
  for (const task of tasks) {
    const taskNodeId = `task:${task.id}`;
    nodes.push({
      id: taskNodeId,
      label: `${task.id}: ${task.title || task.summary || 'Sin título'}`,
      type: 'task',
      status: task.status,
      taskType: task.type,
    });

    edges.push({
      from: taskNodeId,
      to: `.agents/workflow/tasks/${task.id}.yml`,
      relation: 'manifested_by',
    });
  }

  // 4. LEEMOS LECCIONES PREVIAS (SI EXISTEN)
  const lessonsPath = path.join(projectRoot, MEMORY_PATHS.lessons);
  let lessons = [];
  if (fs.existsSync(lessonsPath)) {
    try {
      lessons = JSON.parse(fs.readFileSync(lessonsPath, 'utf-8'));
    } catch {
      lessons = [];
    }
  }

  const graphData = {
    updatedAt: new Date().toISOString(),
    project: path.basename(projectRoot),
    metrics: {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      totalTasks: tasks.length,
      totalLessons: lessons.length,
    },
    nodes,
    edges,
    lessons,
  };

  const graphFile = path.join(projectRoot, MEMORY_PATHS.graph);
  writeFileAtomic(graphFile, JSON.stringify(graphData, null, 2), 'utf-8');

  // 5. GENERAMOS CONTEXTO CONDENSADO EN MARKDOWN (.agents/memory/context.md)
  generateCompactContext(graphData, projectRoot);

  return graphData;
}

/**
 * Genera un archivo Markdown de alta densidad y bajo consumo de tokens con la arquitectura del proyecto.
 * 
 * @param {object} graphData - Datos serializados del grafo
 * @param {string} projectRoot - Directorio raíz del proyecto
 */
function generateCompactContext(graphData, projectRoot = process.cwd()) {
  const contextFile = path.join(projectRoot, MEMORY_PATHS.context);

  let md = `# 🧠 Contexto y Memoria del Proyecto: ${graphData.project}\n\n`;
  md += `> **Última sincronización:** ${graphData.updatedAt} | **Nodos:** ${graphData.metrics.totalNodes} | **Tareas:** ${graphData.metrics.totalTasks}\n\n`;

  md += `## 📦 Mapa de Módulos y Dependencias\n\n`;
  const modules = graphData.nodes.filter((n) => n.type === 'module' || n.type === 'cli');
  // (el objetivo del archivo es resumir en pocos tokens, no listar cada archivo).
  const MAX_MODULES_IN_TABLE = 25;
  const modulesToList = [...modules].sort((a, b) => b.lineCount - a.lineCount).slice(0, MAX_MODULES_IN_TABLE);
  md += `| Módulo | Líneas | Dependencias Principales |\n`;
  md += `|---|---|---|\n`;
  for (const mod of modulesToList) {
    const deps = mod.imports.slice(0, 3).join(', ') || 'ninguna';
    md += `| \`${mod.id}\` | ${mod.lineCount} | ${deps} |\n`;
  }
  if (modules.length > modulesToList.length) {
    md += `\n_(+${modules.length - modulesToList.length} módulos adicionales; consultar con \`memory:query\`)_\n`;
  }

  md += `\n## 📋 Tareas Registradas\n\n`;
  const tasks = graphData.nodes.filter((n) => n.type === 'task');
  for (const t of tasks) {
    md += `- **${t.label}** \`[${t.status}]\`\n`;
  }

  if (graphData.lessons.length > 0) {
    md += `\n## 💡 Lecciones Aprendidas y Anti-Patrones a Evitar\n\n`;
    for (const l of graphData.lessons) {
      md += `- **[${l.category}]** ${l.lesson} *(Solución: ${l.solution})*\n`;
    }
  }

  writeFileAtomic(contextFile, md, 'utf-8');
}

/**
 * Registra un aprendizaje, corrección de bug o trampa en la memoria persistente del proyecto.
 * 
 * @param {object} options - Datos de la lección
 * @param {string} options.lesson - Descripción de la trampa o error encontrado
 * @param {string} [options.category='BUG_FIX'] - Categoría (BUG_FIX, BEST_PRACTICE, ARCHITECTURE, SECURITY)
 * @param {string} [options.solution=''] - Solución aplicada para no repetir el error
 * @param {string} [options.projectRoot=process.cwd()] - Directorio raíz del proyecto
 * @returns {object} - Registro creado
 */
export function recordLesson({
  lesson,
  category = 'BUG_FIX',
  solution = '',
  projectRoot = process.cwd(),
}) {
  ensureMemoryDir(projectRoot);
  const lessonsPath = path.join(projectRoot, MEMORY_PATHS.lessons);

  let lessons = [];
  if (fs.existsSync(lessonsPath)) {
    try {
      lessons = JSON.parse(fs.readFileSync(lessonsPath, 'utf-8'));
    } catch {
      lessons = [];
    }
  }

  // ID correlativo: el anterior (últimos 4 dígitos de Date.now()) podía repetirse entre lecciones
  const lastNumber = lessons.reduce((max, l) => {
    const match = /^LES-(\d+)$/.exec(l.id || '');
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);

  const newEntry = {
    id: `LES-${String(lastNumber + 1).padStart(4, '0')}`,
    timestamp: new Date().toISOString(),
    category,
    lesson,
    solution,
  };

  lessons.push(newEntry);
  writeFileAtomic(lessonsPath, JSON.stringify(lessons, null, 2), 'utf-8');

  // Re-sincronizamos el grafo y el contexto condensado
  buildKnowledgeGraph(projectRoot);

  return newEntry;
}

/**
 * Realiza una consulta semántica al grafo de memoria para obtener contexto relevante en pocos tokens.
 * El resultado se recorta a `limit` coincidencias por categoría: una keyword común en un
 * proyecto grande puede matchear decenas de nodos, y devolverlos todos sin límite iría
 * en contra del propósito de "ahorro de tokens" de este sistema.
 *
 * @param {string} keyword - Palabra clave a buscar (ej: "git", "turnos", "oauth")
 * @param {string} projectRoot - Directorio raíz del proyecto
 * @param {number} [limit=15] - Máximo de coincidencias a devolver por categoría (nodos/lecciones)
 * @returns {{ matchedNodes: object[], matchedLessons: object[], relatedEdges: object[], totalMatches: object, truncated: boolean }} - Resultados de la consulta
 */
export function queryMemory(keyword, projectRoot = process.cwd(), limit = 15) {
  const graphPath = path.join(projectRoot, MEMORY_PATHS.graph);

  // Si no existe el grafo, lo construimos al vuelo
  let graphData;
  if (!fs.existsSync(graphPath)) {
    graphData = buildKnowledgeGraph(projectRoot);
  } else {
    graphData = JSON.parse(fs.readFileSync(graphPath, 'utf-8'));
  }

  const lowerKey = (keyword || '').toLowerCase();

  const allMatchedNodes = graphData.nodes.filter(
    (n) => n.id.toLowerCase().includes(lowerKey) || (n.label && n.label.toLowerCase().includes(lowerKey))
  );

  const allMatchedLessons = graphData.lessons.filter(
    (l) => l.lesson.toLowerCase().includes(lowerKey) || l.category.toLowerCase().includes(lowerKey)
  );

  const matchedIds = new Set(allMatchedNodes.map((n) => n.id));
  const allRelatedEdges = graphData.edges.filter((e) => matchedIds.has(e.from) || matchedIds.has(e.to));

  // consulta puntual por palabra clave; sólo se necesitan para el grafo completo.
  const trimNode = (n) => ({ id: n.id, label: n.label, type: n.type, status: n.status, taskType: n.taskType });

  const matchedNodes = allMatchedNodes.slice(0, limit).map(trimNode);
  const matchedLessons = allMatchedLessons.slice(0, limit);
  const relatedEdges = allRelatedEdges.slice(0, limit * 2);

  return {
    query: keyword,
    matchedNodes,
    matchedLessons,
    relatedEdges,
    totalMatches: {
      nodes: allMatchedNodes.length,
      lessons: allMatchedLessons.length,
      edges: allRelatedEdges.length,
    },
    truncated:
      matchedNodes.length < allMatchedNodes.length ||
      matchedLessons.length < allMatchedLessons.length ||
      relatedEdges.length < allRelatedEdges.length,
  };
}
