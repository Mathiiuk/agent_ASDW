import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { assertSafeId } from '../src/ids.js';
import { formatBranchName, checkoutBranch } from '../src/git.js';
import { createTask, getTask, updateTaskStatus } from '../src/task-manager.js';
import { startPhasedDevelopment, getPhasePlan } from '../src/phase-runner.js';
import { generateBddScaffold } from '../src/scaffolder.js';
import { callTool } from '../src/mcp-server.js';

// IDs maliciosos: escape de directorio y metacaracteres de shell
const TRAVERSAL_IDS = ['../../evil', '..\\..\\evil', 'a/../../evil', '/etc/passwd', 'C:\\evil', '..'];
const SHELL_IDS = ['X;echo PWNED', 'X && calc', 'X|whoami', '$(whoami)', '`id`', '-rf'];

describe('Seguridad (AGT-0015)', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('assertSafeId()', () => {
    it('acepta los formatos de ID usados por el workflow', () => {
      for (const id of ['AGT-0012', 'PLAN-001', 'AGT-0012-FIX-1', 'PLAN-001-HOTFIX-2', 'TEST_QG', 'v1.2']) {
        expect(assertSafeId(id)).toBe(id);
      }
    });

    it('rechaza escapes de directorio, metacaracteres y valores no string', () => {
      for (const id of [...TRAVERSAL_IDS, ...SHELL_IDS, '', null, undefined, 42, 'a'.repeat(65)]) {
        expect(() => assertSafeId(id)).toThrow(/inválido/);
      }
    });
  });

  describe('Path traversal', () => {
    it('createTask no debe escribir fuera de .agents/workflow con un ID malicioso', () => {
      const project = path.join(tempDir, 'project');
      fs.mkdirSync(project);
      for (const id of TRAVERSAL_IDS) {
        expect(() => createTask({ id, title: 'x', createBranch: false, projectRoot: project })).toThrow(/inválido/);
      }
      // Nada se creó fuera del proyecto
      expect(fs.readdirSync(tempDir)).toEqual(['project']);
    });

    it('getTask, updateTaskStatus y el scaffold BDD rechazan IDs maliciosos', () => {
      for (const id of TRAVERSAL_IDS) {
        expect(() => getTask(id, tempDir)).toThrow(/inválido/);
        expect(() => updateTaskStatus(id, 'DONE', tempDir)).toThrow(/inválido/);
        expect(() => generateBddScaffold(id, tempDir)).toThrow(/inválido/);
      }
    });

    it('los planes por fases validan el ID del plan, de cada fase y el puntero ACTIVE', () => {
      const phases = [{ id: 'P-1', title: 'Uno' }];
      expect(() => startPhasedDevelopment({ id: '../evil', title: 't', phases, projectRoot: tempDir })).toThrow(/inválido/);
      expect(() =>
        startPhasedDevelopment({ id: 'PLAN-X', title: 't', phases: [{ id: '../evil', title: 'x' }], projectRoot: tempDir })
      ).toThrow(/inválido/);

      // Un puntero ACTIVE manipulado tampoco permite leer fuera de la carpeta de planes
      const activePath = path.join(tempDir, '.agents', 'workflow', 'phases', 'ACTIVE');
      fs.mkdirSync(path.dirname(activePath), { recursive: true });
      fs.writeFileSync(activePath, '../../../secret');
      expect(() => getPhasePlan(null, tempDir)).toThrow(/inválido/);
    });

    it('la tool MCP create_task rechaza un ID con escape de directorio', async () => {
      await expect(
        callTool('create_task', { id: '../../evil', title: 'x', createBranch: false, projectRoot: tempDir })
      ).rejects.toThrow(/inválido/);
      expect(fs.existsSync(path.join(tempDir, '..', 'evil.yml'))).toBe(false);
    });
  });

  describe('Inyección de comandos en Git', () => {
    it('formatBranchName reduce el tipo a un slug seguro', () => {
      expect(formatBranchName('feat;echo PWNED', 'AGT-1', 'y')).toBe('feat-echo-pwned/AGT-1-y');
      expect(formatBranchName('$(whoami)', 'AGT-1', '')).toBe('whoami/AGT-1');
      expect(formatBranchName('../../', 'AGT-1', '')).toBe('feat/AGT-1');
    });

    it('formatBranchName rechaza IDs con metacaracteres', () => {
      for (const id of SHELL_IDS) {
        expect(() => formatBranchName('feat', id, 'x')).toThrow(/inválido/);
      }
    });

    it('checkoutBranch no ejecuta comandos embebidos en el nombre de la rama', () => {
      // Repositorio Git aislado para no tocar el del proyecto
      const repo = path.join(tempDir, 'repo');
      fs.mkdirSync(repo);
      const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
      git('init', '-q', '-b', 'main');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');

      const marker = path.join(tempDir, 'PWNED');
      const payload = `feat/x;node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}','')"`;
      expect(() => checkoutBranch(payload, { cwd: repo })).toThrow(/inválido/);
      expect(() => checkoutBranch('--upload-pack=evil', { cwd: repo })).toThrow(/inválido/);
      expect(fs.existsSync(marker)).toBe(false);

      // Un nombre legítimo sigue funcionando
      expect(checkoutBranch('feat/AGT-1-ok', { cwd: repo })).toMatchObject({ success: true, created: true });
    });
  });
});
