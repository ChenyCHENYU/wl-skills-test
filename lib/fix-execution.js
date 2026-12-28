import { confirmAndWrite } from './write-guard.js';
import { recheckFix } from './test-audit.js';
import { observeSync } from './observed-execution.js';

// Both entrypoints re-read what was saved. A fix is never a business test.
export function applyFix(opts, { files, pendingWrites, skippedEntries }, planHash) {
  const apply = () => {
    if (pendingWrites.length) {
      const write = confirmAndWrite(pendingWrites, planHash);
      if (!write.success) return { error: write.reason || '写入失败，请核对回滚记录', errorCode: 'fix-write-failed',
        written: write.written || 0, errors: write.errors, rollbackErrors: write.rollbackErrors };
    }
    const staticCheck = recheckFix(files, pendingWrites);
    const result = { fixed: pendingWrites.length, written: pendingWrites.length, total: files.length, staticCheck,
      validationStatus: 'unverified', hint: '未执行项目脚本，请在项目的测试环境运行受影响用例。' };
    if (!staticCheck.pass) return { ...result, error: '静态复验未通过，请检查 staticCheck.failures 中的文件和规则', errorCode: 'fix-recheck-failed' };
    if (skippedEntries.length) return { ...result, error: '存在跳过项，请审查后缩小修复范围复验', errorCode: 'fix-partial' };
    return result;
  };
  return opts.runId || opts['run-id'] || process.env.WL_TASK_RUN_ID
    ? observeSync('fix', opts, files, apply) : apply();
}
