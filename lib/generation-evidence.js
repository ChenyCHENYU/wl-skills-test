import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { observeSync } from './observed-execution.js';

const checks = {
  cases: 'test-cases-generated', playwright: 'test-script-generated', e2e: 'test-script-generated',
  jmeter: 'performance-script-generated', sit: 'sit-documents-generated',
};

export function assertDistinctOutputs(inputs, outputs, root = process.cwd()) {
  const seen = new Set();
  function key(file) {
    const absolute = path.resolve(root, file);
    const stat = existsSync(absolute) && statSync(absolute);
    return stat ? stat.dev + ':' + stat.ino : absolute;
  }
  for (const file of inputs) if (file) seen.add(key(file));
  for (const file of outputs) {
    const identity = key(file);
    if (seen.has(identity)) throw new Error('生成文件与输入或其他输出重名，请另选保存位置。');
    seen.add(identity);
  }
}

// A preview stays read-only. Only persisted, non-empty files can satisfy a generation plan.
export function recordGeneration(type, opts, inputs, generate) {
  const root = realpathSync(opts.root || process.cwd());
  const inputsAtStart = inputs.filter(Boolean).map(p => path.resolve(root, p));
  const sources = new Set(inputsAtStart);
  const tracked = opts.runId || opts['run-id'] || process.env.WL_TASK_RUN_ID;
  const guard = {
    _readFiles: sources,
    checkOutputFile(file) {
      assertDistinctOutputs(sources, [file], root);
      // lstat sees dangling links that existsSync would treat as a new file.
      const target = path.resolve(root, file);
      let parent = target;
      let stat = lstatSync(parent, { throwIfNoEntry: false });
      while (!stat) {
        if (parent === path.dirname(parent)) throw new Error('无法确认输出目录，请检查保存位置。');
        parent = path.dirname(parent);
        stat = lstatSync(parent, { throwIfNoEntry: false });
      }
      if (parent === target && (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1)) {
        throw new Error('生成目标是符号链接或硬链接，请另选保存位置。');
      }
      const outside = rel => path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep);
      if ((tracked || !outside(path.relative(root, target))) && outside(path.relative(root, realpathSync(parent)))) {
        throw new Error('请将关联任务产物保存在项目目录内。');
      }
    },
  };
  if (!tracked) return generate(guard).value;
  return observeSync('generate-' + type, opts, inputsAtStart, () => {
    const { value, files, count } = generate(guard);
    const outputs = files.map(file => path.resolve(root, file));
    assertDistinctOutputs(sources, outputs);
    const complete = outputs.length > 0 && count !== 0 && outputs.every(file => {
      const stat = lstatSync(file);
      return stat.isFile() && stat.size > 0;
    });
    return { ...value, checkedFiles: [...[...sources].filter(p => statSync(p).isFile()), ...outputs],
      generation: { check: checks[type], complete, files: outputs, executionStatus: 'not-executed' } };
  });
}
