import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

// JTL is often larger than the general input snapshot budget. Verify the raw
// artifact in chunks without copying it into a receipt or trusting its path.
export function jmeterSamplesFresh(record, { projectRoot, evidenceDiagnostics }) {
  if (record.tool !== 'run-jmeter' || !record.summary?.jtlSha256) return true;
  const { jtlPath, jtlSha256 } = record.summary;
  let fd;
  try {
    const file = realpathSync(jtlPath);
    const rel = relative(projectRoot, file);
    if (!file.endsWith('.jtl') || isAbsolute(rel) || rel.startsWith('..' + sep) || !statSync(file).isFile()) throw new Error();
    fd = openSync(file, 'r');
    if (!fstatSync(fd).isFile()) throw new Error();
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytes;
    while ((bytes = readSync(fd, buf, 0, buf.length, null))) hash.update(buf.subarray(0, bytes));
    if (hash.digest('hex') === jtlSha256) return true;
  } catch { /* Missing, unreadable or outside the project's evidence boundary. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  evidenceDiagnostics?.push({ code: 'jmeter-samples-changed', message: '项目内的 JTL 原始样本已变化或无法读取，请重新执行 run-jmeter。' });
  return false;
}

// Comparison needs all three percentiles. A historical SLA report can use
// P99 alone. Never fill in absent evidence with a zero error rate.
export function performanceEvidence(data, { compare = false } = {}) {
  const stats = data?.summary || data || {};
  if ([data, stats].some(s => s?.error || s?.timedOut || s?.outputTruncated || s?.invalidSamples)) return { error: '执行中断或存在无效采样' };
  let previous = 0;
  for (const key of ['p50', 'p90', 'p95', 'p99']) {
    const value = stats[key];
    if (value === undefined && key !== 'p99' && (!compare || key === 'p90')) continue;
    if (!Number.isFinite(value) || value < previous) return { error: `缺少 ${key} 或分位数无效` };
    previous = value;
  }
  const { samples, passed, failed, errorRate } = stats;
  if (!Number.isSafeInteger(samples) || samples <= 0) return { error: 'samples 必须是正整数' };
  if (!Number.isFinite(errorRate) || errorRate < 0 || errorRate > 100) return { error: '缺少有效的 errorRate 错误率' };
  if (passed === undefined && failed === undefined) return { errorRate };
  const failures = failed === undefined ? samples - passed : failed;
  if ([passed, failed].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > samples))
      || (passed !== undefined && passed + failures !== samples)) return { error: '通过和失败样本数与 samples 不一致' };
  const actual = failures / samples * 100;
  // JMeter summaries store two decimal places. Decide on counts before rounding.
  if (Math.abs(actual - errorRate) > 0.005000000001) return { error: '错误率与失败样本数不一致' };
  return { errorRate: actual };
}
