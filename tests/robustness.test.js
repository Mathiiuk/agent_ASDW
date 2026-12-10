import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runQualityGates, truncateOutput, MAX_GATE_OUTPUT_CHARS } from '../src/validator.js';
import { diagnoseFailure, extractErrorLocations } from '../src/workflow-runner.js';
import { writeFileAtomic } from '../src/fs-utils.js';
import { createTask, getTask, updateTaskStatus } from '../src/task-manager.js';
import { callTool } from '../src/mcp-server.js';

const fail = (gate, error, extra = {}) => ({ gate, command: 'cmd', passed: false, error, ...extra });

describe('Robustez del bucle autónomo (AGT-0016)', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robust-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('Quality gates con timeout y salida acotada', () => {
    it('cancela un gate colgado al superar su timeout y lo diagnostica como TIMEOUT', () => {
      const started = Date.now();
      const res = runQualityGates(
        {
          id: 'T-1',
          quality_gates: { hang: true },
          // El proceso colgado deja su PID para comprobar después que no quedó huérfano
          commands: { hang: `node -e "require('fs').writeFileSync('hang.pid', String(process.pid)); setTimeout(() => {}, 20000)"` },
          timeouts: { hang: 1 },
        },
        tempDir
      );
      expect(Date.now() - started).toBeLessThan(10000);
      expect(res.allPassed).toBe(false);
      expect(res.results[0]).toMatchObject({ gate: 'hang', passed: false, timedOut: true });
      expect(diagnoseFailure(res.results)[0].category).toBe('TIMEOUT');

      // El árbol completo se mató: el proceso real ya no existe (antes quedaba vivo en Windows)
      const pid = Number(fs.readFileSync(path.join(tempDir, 'hang.pid'), 'utf-8'));
      expect(() => process.kill(pid, 0)).toThrow();
    });

    it('una salida mayor a 1 MB ya no hace fallar al gate y se guarda recortada', () => {
      const res = runQualityGates(
        {
          id: 'T-2',
          quality_gates: { big: true },
          commands: { big: 'node -e "process.stdout.write(\'x\'.repeat(3 * 1024 * 1024) + \'FIN\')"' },
        },
        tempDir
      );
      expect(res.allPassed).toBe(true);
      expect(res.results[0].output.length).toBeLessThan(MAX_GATE_OUTPUT_CHARS + 100);
      // El final (donde suelen estar los resúmenes) se conserva
      expect(res.results[0].output.endsWith('FIN')).toBe(true);
      expect(res.results[0].durationMs).toBeGreaterThanOrEqual(0);
    });

    it('incluye stdout, stderr y el código de salida en el error de un gate fallido', () => {
      const res = runQualityGates(
        {
          id: 'T-3',
          quality_gates: { boom: true },
          commands: { boom: 'node -e "console.log(\'salida\'); console.error(\'detalle\'); process.exit(3)"' },
        },
        tempDir
      );
      expect(res.results[0].error).toMatch(/salida[\s\S]*detalle[\s\S]*código de salida 3/);
    });

    it('truncateOutput conserva textos cortos y marca lo omitido en los largos', () => {
      expect(truncateOutput('corto', 100)).toBe('corto');
      const out = truncateOutput('a'.repeat(500) + 'Z', 100);
      expect(out).toContain('caracteres omitidos');
      expect(out.endsWith('Z')).toBe(true);
    });
  });

  describe('diagnoseFailure()', () => {
    it('prioriza SyntaxError aunque la salida contenga "assert"', () => {
      const [d] = diagnoseFailure([fail('unit_tests', 'SyntaxError: Unexpected token in src/assertions.js:3:7')]);
      expect(d.category).toBe('SYNTAX_ERROR');
    });

    it('clasifica errores de lint, tipos, runtime y scripts inexistentes', () => {
      const cases = [
        [fail('lint', 'src/a.js\n  3:7  error  no-unused-vars\n✖ 1 problem (1 error, 0 warnings)'), 'LINT_ERROR'],
        [fail('typecheck', "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."), 'TYPECHECK_ERROR'],
        [fail('unit_tests', "TypeError: Cannot read properties of undefined (reading 'id')\n    at run (src/x.js:10:5)"), 'RUNTIME_ERROR'],
        [fail('e2e', 'ERR_PNPM_NO_SCRIPT  Missing script: test:e2e'), 'CONFIG_ERROR'],
        [fail('unit_tests', 'AssertionError: expected 1 to be 2'), 'ASSERTION_FAILURE'],
      ];
      for (const [result, category] of cases) {
        expect(diagnoseFailure([result])[0].category).toBe(category);
      }
    });

    it('extrae ubicaciones archivo:línea sin node_modules ni duplicados', () => {
      const text = [
        ' FAIL  tests/login.test.js > login',
        'AssertionError: expected 401 to be 200',
        ' ❯ tests/login.test.js:42:17',
        '    at handler (D:\\app\\src\\auth.js:15:3)',
        '    at node_modules/vitest/dist/index.js:99:1',
        ' ❯ tests/login.test.js:42:17',
      ].join('\n');
      expect(extractErrorLocations(text)).toEqual([
        { file: 'tests/login.test.js', line: 42, column: 17 },
        { file: 'D:/app/src/auth.js', line: 15, column: 3 },
      ]);
      expect(diagnoseFailure([fail('unit_tests', text)])[0].locations).toHaveLength(2);
    });

    it('el extracto del error se limita a las líneas relevantes', () => {
      const noise = Array.from({ length: 2000 }, (_, i) => `log de progreso ${i}`).join('\n');
      const [d] = diagnoseFailure([fail('unit_tests', `${noise}\nAssertionError: expected true to be false\n${noise}`)]);
      expect(d.rawError).toContain('AssertionError: expected true to be false');
      expect(d.rawError).not.toContain('log de progreso');
      expect(d.rawError.length).toBeLessThanOrEqual(3002);
    });
  });

  describe('Escrituras atómicas', () => {
    it('writeFileAtomic reemplaza el contenido sin dejar archivos temporales', () => {
      const file = path.join(tempDir, 'sub', 'state.json');
      writeFileAtomic(file, '{"v":1}');
      writeFileAtomic(file, '{"v":2}');
      expect(fs.readFileSync(file, 'utf-8')).toBe('{"v":2}');
      expect(fs.readdirSync(path.dirname(file))).toEqual(['state.json']);
    });
  });

  describe('Validación de estados', () => {
    it('updateTaskStatus rechaza estados fuera de la máquina de estados', () => {
      createTask({ id: 'ST-1', title: 'Estados', createBranch: false, projectRoot: tempDir });
      expect(() => updateTaskStatus('ST-1', 'LOQUESEA', tempDir)).toThrow(/Estado inválido/);
      expect(getTask('ST-1', tempDir).status).toBe('PLANNED');
      expect(updateTaskStatus('ST-1', 'IN_PROGRESS', tempDir).status).toBe('IN_PROGRESS');
    });

    it('la tool MCP update_task_status también rechaza estados inválidos', async () => {
      createTask({ id: 'ST-2', title: 'Estados MCP', createBranch: false, projectRoot: tempDir });
      await expect(callTool('update_task_status', { id: 'ST-2', status: 'hackeado', projectRoot: tempDir })).rejects.toThrow(
        /Estado inválido/
      );
    });
  });
});
