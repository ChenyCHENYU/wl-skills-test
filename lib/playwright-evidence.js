import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const extensions = ['.ts', '.js', '.mjs', '.cjs', '.mts', '.cts', '.tsx', '.jsx'];
function local(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules');
}

// Bind the local configuration and static relative imports without executing project code.
export function playwrightInputs(root, snapshot) {
  const files = new Set(), queue = [];
  let bytes = 0;
  function add(file) {
    if (!local(root, file) || !existsSync(file)) return false;
    const resolved = realpathSync(file);
    if (!local(root, resolved) || !statSync(resolved).isFile()) return false;
    if (!files.has(resolved)) { files.add(resolved); queue.push(resolved); }
    return true;
  }
  for (const ext of extensions) add(path.join(root, 'playwright.config' + ext));
  for (const entry of snapshot.files) {
    if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(entry.path)) add(path.resolve(root, entry.path));
  }
  for (const file of queue) {
    if (!extensions.includes(path.extname(file))) continue;
    bytes += statSync(file).size;
    if (files.size > 1000 || bytes > 16 * 1024 * 1024) throw new Error('脚本依赖超过本轮取证上限，请指定更小的测试目录。');
    const ast = require('@babel/parser').parse(readFileSync(file, 'utf8'), {
      sourceType: 'unambiguous', plugins: ['typescript', 'jsx', 'decorators-legacy'],
    });
    const stack = [ast.program];
    while (stack.length) {
      const node = stack.pop();
      const spec = node.source?.value ?? (node.type === 'CallExpression' &&
        (node.callee?.type === 'Import' || node.callee?.name === 'require') && node.arguments[0]?.value);
      if (typeof spec === 'string' && /^\.\.?\//.test(spec)) {
        const base = path.resolve(path.dirname(file), spec);
        const stem = base.replace(/\.[cm]?jsx?$/, '');
        [base, ...extensions.map(e => stem + e), ...extensions.map(e => path.join(base, 'index' + e))].some(add);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) { for (const child of value) if (child?.type) stack.push(child); }
        else if (value?.type) stack.push(value);
      }
    }
  }
  const inputs = new Set(snapshot.files.map(row => path.resolve(root, row.path)));
  return [...files].filter(file => !inputs.has(file));
}

// Reporter paths are relative to config.rootDir, not necessarily the project working directory.
export function playwrightCoverage(report, root, testDir) {
  const project = realpathSync(root);
  const base = path.resolve(project, report.config?.rootDir || '.');
  const target = realpathSync(path.resolve(project, testDir));
  const checked = new Set();
  let actual = 0;
  const totals = { expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
  function visit(suites) {
    for (const suite of suites || []) {
      for (const spec of suite.specs || []) {
        for (const test of spec.tests || []) {
          if (!Object.hasOwn(totals, test.status)) throw new Error('Playwright 测试状态未知。');
          totals[test.status]++;
          if (test.status === 'skipped') continue;
          const last = test.results?.at(-1);
          if (!last || !['passed','failed','timedOut','interrupted'].includes(last.status)
            || (test.status === 'expected' && last.status !== (test.expectedStatus || 'passed'))) {
            throw new Error('Playwright 测试结论与实际运行记录不符。');
          }
          const file = path.resolve(base, spec.file || suite.file || '');
          if (!local(project, file) || !existsSync(file) || !local(project, realpathSync(file)) || !statSync(file).isFile()) {
            throw new Error('Playwright 测试文件不存在或超出项目范围。');
          }
          if (local(target, realpathSync(file))) { checked.add(realpathSync(file)); actual++; }
        }
      }
      visit(suite.suites);
    }
  }
  visit(report.suites);
  if (!actual || Object.entries(totals).some(([key,n]) => n !== report.stats[key]) || report.errors?.length) {
    throw new Error('Playwright 缺少目标脚本的实际运行明细，或明细与统计不一致。');
  }
  return [...checked];
}
