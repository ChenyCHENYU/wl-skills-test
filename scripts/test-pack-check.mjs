// Verify bytes shipped by npm, then exercise the packaged generator in an empty consumer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-test-pack-')));
try {
  const stage = process.argv[2];
  const packed = stage ? JSON.parse(fs.readFileSync(path.join(stage, 'candidate.json'), 'utf8')) :
    JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--offline',
    '--ignore-scripts', '--cache', path.join(tmp, 'cache'), '--json', '--pack-destination', tmp], { encoding: 'utf8' }))[0];
  const archive = stage ? path.join(stage, packed.artifact) : path.join(tmp, packed.filename);
  execFileSync('tar', ['-xzf', archive, '-C', tmp]);
  const pkg = path.join(tmp, 'package');
  // Use only the locked dependencies. No source modules or project fixtures.
  fs.symlinkSync(fs.realpathSync('node_modules'), path.join(pkg, 'node_modules'), 'junction');
  const { describeSitTemplates, generateSitDelivery } = await import(pathToFileURL(path.join(pkg, 'lib/sit-delivery.js')));
  const { sha256, unzipWorkbook } = await import(pathToFileURL(path.join(pkg, 'lib/sit-workbook.js')));
  const { templates } = describeSitTemplates();
  assert.deepEqual(templates.map(t => t.id).sort(), ['cases','issues','worklist','worklist-1','worklist-2','worklist-3']);
  for (const { file, sha256: digest } of templates) {
    const bytes = fs.readFileSync(path.join(pkg, 'lib/templates/sit', file));
    assert.equal(sha256(bytes), digest, file);
    assert.ok(unzipWorkbook(bytes).has('xl/workbook.xml'), file);
  }
  const name = '隔离验收示例';
  const input = { schemaVersion: 1, project: { name }, schedule: { sitStart: '2026-01-01', uatStart: '2026-02-01' },
    requirements: [{ id: 'R1', description: name, source: 'fixture' }],
    cases: [{ id: 'C1', name, kind: 'functional', priority: 'P1', module: '样例', preconditions: '就绪',
      steps: '打开', expected: '可见', requirementIds: ['R1'] }] };
  const outputDir = path.join(tmp, 'delivery');
  const result = generateSitDelivery(input, { outputDir, evidenceRoot: tmp });
  assert.equal(result.executionStatus, 'not-executed-by-generator');
  const parts = unzipWorkbook(fs.readFileSync(path.join(outputDir, 'SIT功能测试用例.xlsx')));
  assert.ok([...parts.values()].some(bytes => bytes.toString().includes(name)), '未读回示例用例');
  console.log(JSON.stringify({ templates: templates.length, workbookRoundTrip: true, bytes: packed.size ?? packed.bytes, integrity: packed.integrity }));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
