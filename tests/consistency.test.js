import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { detectPackageManager, getDefaultGateCommand } from '../src/validator.js';
import { AGENT_VERSION } from '../src/version.js';
import { buildKnowledgeGraph, recordLesson, queryMemory } from '../src/memory.js';
import { generateRelease } from '../src/release-manager.js';
import { generateExecutionReport } from '../src/workflow-runner.js';

describe('Consistencia y calidad (AGT-0017)', () => {
  let tempDir;
  const write = (rel, content) => {
    const file = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf-8');
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consistency-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('Gestor de paquetes en los gates por defecto', () => {
    it('detecta el gestor por lockfile y por el campo packageManager', () => {
      expect(detectPackageManager(tempDir)).toBeNull();
      write('pnpm-lock.yaml', '');
      expect(detectPackageManager(tempDir)).toBe('pnpm');
      write('package.json', JSON.stringify({ packageManager: 'yarn@4.1.0' }));
      expect(detectPackageManager(tempDir)).toBe('yarn');
    });

    it('usa pnpm en un proyecto pnpm y npm cuando no hay indicios', () => {
      expect(getDefaultGateCommand('unit_tests', tempDir)).toBe('npm test');
      write('pnpm-lock.yaml', '');
      expect(getDefaultGateCommand('unit_tests', tempDir)).toBe('pnpm test');
      expect(getDefaultGateCommand('build', tempDir)).toBe('pnpm run build');
      expect(getDefaultGateCommand('typecheck', tempDir)).toBe('pnpm exec tsc --noEmit');
    });

    it('usa la opción de carpeta de cada gestor cuando existe frontend/', () => {
      write('frontend/package.json', '{}');
      write('frontend/pnpm-lock.yaml', '');
      expect(getDefaultGateCommand('lint', tempDir)).toBe('pnpm --dir frontend run lint');
      fs.rmSync(path.join(tempDir, 'frontend', 'pnpm-lock.yaml'));
      write('yarn.lock', '');
      expect(getDefaultGateCommand('lint', tempDir)).toBe('yarn --cwd frontend run lint');
    });
  });

  it('la versión del agente se lee de package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf-8'));
    expect(AGENT_VERSION).toBe(pkg.version);
  });

  describe('Grafo de memoria', () => {
    it('resuelve imports relativos al ID real del archivo y marca los externos', () => {
      write('src/auth.js', "import { db } from './db.js';\nimport yaml from 'js-yaml';\nimport { u } from './utils';\n");
      write('src/db.js', 'export const db = {};\n');
      write('src/utils/index.js', 'export const u = 1;\n');
      write('tests/auth.test.js', "import { login } from '../src/auth.js';\n");

      const graph = buildKnowledgeGraph(tempDir);
      const from = (id) => graph.edges.filter((e) => e.from === id);
      expect(from('src/auth.js')).toEqual([
        { from: 'src/auth.js', to: 'src/db.js', relation: 'depends_on' },
        { from: 'src/auth.js', to: 'js-yaml', relation: 'depends_on', external: true },
        { from: 'src/auth.js', to: 'src/utils/index.js', relation: 'depends_on' },
      ]);
      expect(from('tests/auth.test.js')[0].to).toBe('src/auth.js');

      // Consultar "db" ahora devuelve también quién depende de db.js
      const res = queryMemory('db', tempDir);
      expect(res.relatedEdges.some((e) => e.from === 'src/auth.js' && e.to === 'src/db.js')).toBe(true);
    });
  });

  it('las lecciones reciben IDs correlativos y únicos', () => {
    write('.agents/memory/lessons.json', JSON.stringify([{ id: 'LES-2001', category: 'X', lesson: 'previa', solution: '' }]));
    const ids = [1, 2, 3].map((n) => recordLesson({ lesson: `lección ${n}`, projectRoot: tempDir }).id);
    expect(ids).toEqual(['LES-2002', 'LES-2003', 'LES-2004']);
  });

  describe('Release', () => {
    const doneTask = (id) => {
      write(`.agents/workflow/tasks/${id}.yml`, `id: ${id}\ntitle: Tarea ${id}\ntype: feat\nstatus: DONE\n`);
    };

    it('inserta la release en un CHANGELOG con fines de línea CRLF, respetándolos', () => {
      doneTask('REL-1');
      write('CHANGELOG.md', '# Changelog\r\n\r\n## [v1.0.0] - 2026-01-01\r\n\r\n- previo\r\n');
      generateRelease('v1.1.0', tempDir);

      const changelog = fs.readFileSync(path.join(tempDir, 'CHANGELOG.md'), 'utf-8');
      expect(changelog.indexOf('## [v1.1.0]')).toBeGreaterThan(0);
      expect(changelog.indexOf('## [v1.1.0]')).toBeLessThan(changelog.indexOf('## [v1.0.0]'));
      expect(changelog.match(/# Changelog/g)).toHaveLength(1);
      // Ningún salto de línea quedó solo con LF
      expect(changelog.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it('funciona con un CHANGELOG que solo tiene el título (sin salto de línea final)', () => {
      doneTask('REL-2');
      write('CHANGELOG.md', '# Changelog');
      generateRelease('v2.0.0', tempDir);
      const changelog = fs.readFileSync(path.join(tempDir, 'CHANGELOG.md'), 'utf-8');
      expect(changelog.startsWith('# Changelog\n\n## [v2.0.0]')).toBe(true);
    });
  });

  it('el reporte de un check fallido no habla de "límite de intentos"', () => {
    const reportPath = generateExecutionReport(
      'REP-1',
      { success: false, iterations: 1, results: [], diagnostics: [] },
      tempDir
    );
    const content = fs.readFileSync(reportPath, 'utf-8');
    expect(content).not.toContain('límite de intentos');
    expect(content).toContain('tras 1 iteración(es)');
  });
});
