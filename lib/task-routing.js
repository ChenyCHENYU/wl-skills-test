import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PKG_ROOT, PKG } from './cli/context.js';
import taskIntent from './task-intent.cjs';
import integrationSupport from './project-integration.cjs';

export const ROUTES_PATH = '.wl-skills-test/routes.v1.json';
// A hint names a capability, never a completed call. Manual decisions have
// no executor, and the generic code baseline does not imply a browser suite.
const checkTools = {
  'test-code-audit': 'wls_test_audit', 'api-assertions': 'wls_test_run_api', 'api-query-assertions': 'wls_test_run_api',
  'changed-behavior-tests': 'wls_test_run_playwright', 'test-cases-generated': 'wls_test_case_generate',
  'smoke-cases-selected': 'wls_test_smoke_select', 'performance-samples': 'wls_test_run_jmeter',
  'performance-baseline': 'wls_test_gate', 'quality-gate': 'wls_test_gate',
};
const routeSource = path.join(PKG_ROOT, 'files', ROUTES_PATH);
// Negated clauses may be absent from activeText. Retain write restrictions
// separately without turning a ban on all testing into permission to run.
const noWrite = /(?:不允许|禁止|不要|不可|不能|别|不)(?:再|对数据库|在库里)?(?:有|进行|执行|做|发起)?(?:任何)?(?:的)?(?:写入|写操作|写数据|新增|增删改|删除|修改数据|改数据|修改数据库|修改记录|修改$)|\b(?:without|do not|don't|never|no)\s+(?:any\s+)?(?:writes?|writing|modif(?:y|ying)|delet(?:e|ing)|chang(?:e|ing))\b/iu;
const queryOnlyIntent = /只读|(?:只|仅)(?:允许|执行|跑|做|能)?(?:查询|查列表|读接口)|\bread[- ]only\b/iu;
const sha256 = value => createHash('sha256').update(value).digest('hex');
export function readRoutes(root) {
  const source = root ? integrationSupport.resolveResourcePath(root, ROUTES_PATH, PKG_ROOT) : routeSource;
  const value = JSON.parse(fs.readFileSync(source, 'utf8'));
  if (value.schemaVersion !== 1 || value.package !== PKG.name || !Array.isArray(value.skills)) throw new Error('Unsupported test route manifest');
  for (const skill of value.skills) {
    if (skill.combinations !== undefined && (!Array.isArray(skill.combinations) || !skill.combinations.every(combination => combination
        && [combination.verbs, combination.objects].every(list => Array.isArray(list) && list.length && list.every(item => typeof item === 'string' && item.trim()))
        && (combination.exclude === undefined || Array.isArray(combination.exclude) && combination.exclude.every(item => typeof item === 'string' && item.trim()))))) throw new Error(`Invalid task combinations: ${skill.id}`);
  }
  return value;
}
function phraseMatch(text, phrase) {
  const haystack = text.toLowerCase().normalize('NFKC');
  const needle = phrase.toLowerCase().normalize('NFKC');
  let offset = -1;
  while ((offset = haystack.indexOf(needle, offset + 1)) >= 0) {
    if (/[\u3400-\u9fff]/u.test(needle)) return true;
    if (!/[a-z0-9_-]/i.test(haystack[offset - 1] || '') && !/[a-z0-9_-]/i.test(haystack[offset + needle.length] || '')) return true;
  }
  return false;
}
function negatedMatch(text, phrase) {
  const at = text.toLowerCase().indexOf(phrase.toLowerCase());
  return at >= 0 && /(?:不要|不用|无需|不做|不生成|不执行|别|without|do not|don't|skip)\s*(?:生成|执行|编写|做|write|run)?\s*$/iu.test(text.slice(Math.max(0, at - 20), at));
}
function matchingCombinations(text, combinations = []) {
  // Commas can continue one object ("a minimal, stable smoke suite"). Only
  // sentence or explicit workflow boundaries end the bounded relation.
  const clauses = text.split(/[。；;\n]|并且?|同时|然后|另外/u);
  return combinations.flatMap(({ verbs, objects, exclude = [] }) => clauses.flatMap(clause => {
    if (exclude.some(phrase => phraseMatch(clause, phrase))) return [];
    const verb = verbs.find(value => taskIntent.phraseMatches(clause, value));
    const object = objects.find(value => taskIntent.phraseMatches(clause, value));
    if (!verb || !object || Math.abs(clause.toLowerCase().indexOf(verb.toLowerCase()) - clause.toLowerCase().indexOf(object.toLowerCase())) > 40) return [];
    return [`${verb} + ${object}`];
  }));
}
function candidateFocus(text) {
  const parts = text.split(/([,，。；;\n]|并且?|同时|然后|另外)/u);
  const production = /生成|编写|构建|设计(?!方案|文档|说明|规范|标准|模型|结果|图|稿)|执行|运行/gu;
  return parts.map((part, index) => part.replace(/(?:根据|依据|基于|参考|按(?:照)?)([^,，。；;\n]{1,64})/gu, (whole, reference) => {
    const verbs = [...reference.matchAll(production)];
    if (verbs.length) {
      const at = verbs.at(-1).index;
      const prohibition = reference.slice(0, at).match(/(?:不要|不用|无需|禁止|不得|不可|不能|别|不再|不|do not|don't)\s*$/iu)?.[0] || '';
      return prohibition + reference.slice(at);
    }
    if (/^[,，]$/u.test(parts[index + 1] || '') && /^\s*(?:请|先|帮我)?\s*(?:生成|编写|构建|设计|执行|运行)/u.test(parts[index + 2] || '')) return '';
    return whole;
  })).join('');
}
function fileEvidence(root, relative, installed) {
  const full = installed ? integrationSupport.resolveResourcePath(root, relative, PKG_ROOT) : path.resolve(root, relative);
  if (!full) return { path: relative, status: 'missing' };
  try {
    const s = fs.lstatSync(full);
    if (!s.isFile() || s.isSymbolicLink()) return { path: relative, status: 'invalid' };
    const body = fs.readFileSync(full);
    const text = body.toString('utf8');
    if (relative.endsWith('/SKILL.md') && (!/^---\r?\n[\s\S]*?\bname:\s*[a-z0-9-]+[\s\S]*?---/m.test(text) || text.trim().length < 50)) return { path: relative, status: 'invalid', reason: 'Skill frontmatter/content invalid' };
    if (relative.startsWith('.github/standards/') && (!/^#\s+\S/m.test(text) || text.trim().length < 50)) return { path: relative, status: 'invalid', reason: 'Required standard content invalid' };
    return { path: full, resourceId: relative, status: 'available', sha256: sha256(body) };
  } catch { return { path: relative, status: 'missing' }; }
}

// Only recover a question about historical evidence, never a historical
// instruction. Quoted examples and an earlier task do not authorize a run.
function asksForResults(focus, taskEvidence, prohibited) {
  if (/性能测试|性能报告|压测|JMeter|JTL|performance tests?|load tests?|重跑|复跑|重新(?:执行|运行)|\bre-?run\b/iu.test(focus)) return false;
  if (/生成|编写|构建|补齐|\b(?:generate|write)\b/iu.test(focus)) return false;
  const history = taskEvidence.excluded.filter(c => c.kind === 'historical').map(c => c.text).join('，');
  const evidence = /(?:测试|回归|冒烟|Playwright|E2E).{0,15}(?:报告|结果|记录|失败原因|怎么样|通过|如何)|\b(?:tests?|regression|playwright|e2e)\b.{0,24}\b(?:reports?|results?|runs?|failures?)\b/iu;
  const read = /复盘|查看|查一?下|查询|解读|看看|看一?下|知道|了解|分析|核对|检查|校验|告诉我|怎么样|是否通过|失败原因|为什么|如何|\b(?:show|review|inspect|analy[sz]e|check|what|why)\b/iu;
  if (!focus) return evidence.test(history) && (read.test(history) || /[吗呢]$/u.test(history) || prohibited.some(c => /重跑|重新执行/u.test(c)));
  if (!read.test(focus)) return false;
  if (/(?:执行|运行|跑)(?!过|完|了|的|结果|报告|记录|失败).{0,8}(?:接口测试|接口回归|冒烟|Playwright|E2E)|\b(?:run|execute)\s+(?:the\s+)?(?:api\s+)?tests?\b/iu.test(focus)) return false;
  if (evidence.test(focus)) return true;
  if (/^(?:帮我|请)?(?:看看|为什么|怎么回事|原因是什么)$/u.test(focus)) return /测试失败/u.test(history) || evidence.test(history);
  if (!/(?:报告|记录|结果)/u.test(focus)) return false;
  return evidence.test(history) || (/(?:已有|现有|历史|上次|之前)(?:的)?报告/u.test(focus)
    && prohibited.some(c => /发(?:送|起)?请求|重跑|复跑|执行(?:接口)?测试/u.test(c)));
}

// A report can be the output of a static audit. Only a request to read
// existing results should compete with that audit for the workflow.
function assertionAudit(focus) {
  if (/(?:查看|复盘|分析|检查|核对|解读|审查)[^，。]{0,20}(?:执行结果|测试结果|报告|失败原因)/u.test(focus)) return false;
  return /(?:检查|审计|审查|核对)[^，。]{0,32}(?:Playwright|E2E|测试脚本|\.(?:spec|test)\.[cm]?[jt]sx?)[^，。]{0,18}断言/iu.test(focus);
}

function diagnosisRequested(focus, taskEvidence, prohibited) {
  if (asksForResults(focus, taskEvidence, prohibited)) return true;
  // A failed run is evidence to review. It does not request another run.
  return /排查|分析|复盘|诊断|失败原因|为什么|怎么回事|看看|查下|查看|\b(?:review|inspect|diagnose|investigate|analy[sz]e|why)\b/iu.test(focus)
    && /(?:接口|API|E2E|Playwright|冒烟)\s*(?:测试|回归|用例|报告)|测试(?:的)?失败|测试报告|\b(?:playwright|e2e|api regression|api tests?|test (?:failures?|report))\b/iu.test(focus)
    && /失败|报错|中断|\b(?:fail(?:ed|ing|ures?)?|errors?)\b/iu.test(focus)
    && !/生成|编写|构建|补齐|重跑|复跑|重新(?:执行|运行)|\b(?:generate|write|rerun)\b/iu.test(focus);
}

function runnerSignals(focus) {
  const unspecifiedExecution = /(?:执行|运行|跑).{0,8}自动化测试脚本/i.test(focus)
    && !/Playwright|E2E|浏览器|接口|API|JMeter|压测/i.test(focus);
  const unsupportedRunner = /\b(?:jest|vitest|pytest|junit[45]?)\b/i.test(focus)
    && /执行|运行|跑|验证|生成|编写|\brun\b/iu.test(focus) && !/测试用例|用例设计/.test(focus);
  const unitImplementation = /(?:编写|生成|补充|补|写).{0,25}(?:单测|单元测试)(?!用例)/u.test(focus);
  return { unspecifiedExecution, unsupportedRunner, unitImplementation };
}

function taskSignals(taskEvidence, context) {
  const text = taskEvidence.activeText;
  // “不重跑” contains the execution verb 跑. Strip the negated action
  // before scoring (including English sentences without a Chinese comma).
  const focus = candidateFocus(text).replace(/(?:不|勿|别|禁止|不要|无需)(?:再|重新)?(?:重跑|复跑)|\b(?:do not|don't|never|without)\s+re-?run(?:ning)?\b/giu, '');
  // A service running in SIT does not imply an Excel delivery requirement.
  const sit = /(?:^|[^a-z])SIT(?![a-z]|\s*环境(?!\s*交付))|转\s*UAT|两轮全量执行/i.test(text) || context.domain === 'sit';
  const files = Array.isArray(context.files) ? context.files.filter(p => typeof p === 'string') : [];
  const testFileContext = files.some(p => /(?:^|\/)(?:tests?|e2e)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p));
  const codeContext = files.some(p => /\.(?:vue|[cm]?[jt]sx?|java|sql|s?css)$/i.test(p));
  const prohibited = taskEvidence.excluded.filter(c => c.kind === 'prohibited').map(c => c.text);
  const queryOnly = [text, ...prohibited].some(clause => queryOnlyIntent.test(clause) || noWrite.test(clause));
  const auditAssertions = assertionAudit(focus);
  const diagnoseTest = !auditAssertions && diagnosisRequested(focus, taskEvidence, prohibited);
  const regressionCases = /(?:补(?:充|齐|一下|上)?|写|新增|设计|生成|编写).{0,26}回归(?:用例|测试(?!报告|环境|结果|计划|方案))|\b(?:add|write|generate|design)(?:\s+\w+){0,3}\s+regression (?:tests?|(?:test )?cases?)\b/iu.test(focus)
    && !/脚本|评审|审计|审查|不要|不用|不生成|不写|\b(?:script|review|without)\b/iu.test(focus);
  const reviewCases = /(?:评审|审查|检查|核对).{0,24}回归用例|\breview\b.{0,28}\bregression (?:test )?cases\b/iu.test(focus);
  const coverageReview = /(?:核对|检查|验证|审查|评估)(?:已有|现有|当前)?测试覆盖|(?:测试|接口回归).{0,12}(?:(?:有没有|是否)覆盖|有没有(?!恒真|无效|空|弱)[^，。；;\n]{2,14}的断言|覆盖情况|假通过|真的校验|真的验证)|接口.{0,8}有没有测到|\btests?\s+(?:actually\s+)?cover\b|\b(?:verify|review|check|audit|inspect)\s+(?:the\s+)?(?:existing\s+)?test coverage\b/iu.test(focus);
  const inspectScript = /验证测试覆盖|评估测试覆盖|审计|审查|检查|核对|查一?下|看看|看一?下|\b(?:audit|review|inspect|check|verify)\b/iu.test(focus)
    && (coverageReview || /测试脚本|Playwright|E2E|JMeter\s*脚本|\.jmx\b|\.(?:spec|test)\.[cm]?[jt]sx?\b/i.test(focus) || (testFileContext && /(?:审计|静态检查|静态审查).{0,12}测试代码/.test(focus)))
    && !diagnoseTest && (auditAssertions || !/生成|编写|构建|补齐|能否.*运行|运行结果|执行结果|失败原因|报告|压测结果/.test(focus));
  const runText = focus.replace(/可运行|可执行|运行时|执行记录|(?:运行|执行)(?:结果|报告|失败|日志|耗时)/g, '');
  const runVerbs = ['运行', '执行', '跑', 'run'];
  const executeSuite = diagnoseTest ? [] : matchingCombinations(runText, [{ verbs: [...runVerbs, 'execute', 'rerun'],
    objects: ['接口测试', 'API 测试', 'API测试', '接口回归', 'API 回归', 'API回归', 'API regression', 'API tests', 'API test', 'API suite', 'Playwright', 'E2E', '端到端测试', '浏览器测试'] }]);
  const analyzeLoad = /(?:分析|解读|查看|复盘|看看|检查|评估).{0,30}(?:压测报告|压测结果|性能测试报告|性能测试结果|JTL)|\b(?:review|inspect|analy[sz]e|check|show)\b.{0,36}\b(?:performance tests?|load tests?|JMeter)\b.{0,20}\b(?:reports?|results?)\b/iu.test(focus);
  const runLoad = matchingCombinations(runText, [{ verbs: runVerbs,
    objects: ['JMeter', 'JMX', '压测', '性能测试'], exclude: ['方案', '计划', '步骤', '报告', '压测结果', '性能测试结果', 'report', 'results'] }]);
  const compareLoad = /基线|劣化/u.test(focus) && /性能|压测|JMeter|JTL|P(?:50|95|99)\b/iu.test(focus)
    && /对比|比较|核对|检查|劣化/u.test(focus);
  const runner = runnerSignals(focus);
  const testSignal = /测试|用例|冒烟|压测|缺陷指数|DI\s*分析|上线判定|\b(?:tests?|testing|jmeter|playwright|e2e|jtl|quality\s+gate)\b/iu.test(text) || testFileContext || context.domain === 'testing';
  const codeSignal = codeContext || /修复|重构|代码|组件|页面|接口|\b(?:fix|refactor|code|component|api)\b/iu.test(text);
  const outside = ['design', 'style', 'documentation'].includes(context.domain) && !testSignal && !codeContext;
  return { text, focus, files, sit, queryOnly, prohibited, testFileContext, diagnoseTest,
    regressionCases, reviewCases, coverageReview, inspectScript, executeSuite, runLoad, compareLoad,
    analyzeLoad, ...runner, testSignal, codeSignal, outside };
}

function candidateScore(excluded, explicit, combinations, phrases, testFileContext) {
  if (excluded) return 0;
  if (explicit) return 100;
  const base = combinations ? 10 : phrases ? 6 + Math.min(4, phrases - 1) : 0;
  return base && testFileContext ? base + 1 : base;
}

function rankCandidates(manifest, skill, signals) {
  const { text, focus, sit, testFileContext, inspectScript, regressionCases, reviewCases, executeSuite,
    runLoad, analyzeLoad, compareLoad, diagnoseTest } = signals;
  const candidates = manifest.skills.filter(entry => !diagnoseTest || entry.id !== 'smoke-test-executor').map(entry => {
    const matchedPhrases = entry.phrases.filter(p => phraseMatch(focus, p) && !negatedMatch(focus, p));
    const matchedCombinations = matchingCombinations(focus, entry.combinations);
    if (entry.id === 'universal-test-rules' && inspectScript) matchedCombinations.push('审计 + 测试脚本');
    if (entry.id === 'test-case-generator' && regressionCases) matchedCombinations.push('补充 + 回归用例');
    if (entry.id === 'test-case-reviewer' && reviewCases) matchedCombinations.push('评审 + 回归用例');
    if (entry.id === 'smoke-test-executor') matchedCombinations.push(...executeSuite);
    if (entry.id === 'perf-report-analyzer') {
      matchedCombinations.push(...runLoad);
      if (analyzeLoad || compareLoad) matchedCombinations.push('分析 + 性能证据');
    }
    if (entry.id === 'test-quality-analyzer' && diagnoseTest) matchedCombinations.push('复盘 + 测试记录');
    const exclusions = (entry.exclude || []).filter(p => phraseMatch(text, p));
    const explicit = skill === entry.id || text === entry.id;
    const score = candidateScore(exclusions.length, explicit, matchedCombinations.length, matchedPhrases.length, testFileContext);
    return { id: entry.id, name: entry.name, description: entry.description, path: entry.path, score, matchedPhrases, matchedCombinations, exclusions, standards: entry.standards, constraints: entry.constraints.filter(rule => sit || !rule.startsWith("SIT")) };
  }).filter(c => c.score > 0 || c.exclusions.length).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // A more specific phrase owns its nested generic phrase (performance plan vs test plan).
  // Independent requested workflows still remain ambiguous.
  for (const candidate of candidates) {
    if (candidate.score < 100 && candidate.matchedPhrases.length && candidate.matchedPhrases.every(phrase => candidates.some(other => other.id !== candidate.id && other.matchedPhrases.some(p => p.length > phrase.length && p.toLowerCase().includes(phrase.toLowerCase()))))) candidate.score = Math.max(0, candidate.score - manifest.minimumLead);
  }
  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const eligible = candidates.filter(c => c.score >= manifest.minimumScore);
  const unresolvedScript = matchingCombinations(focus, [{ verbs: ['生成', '编写', '构建'], objects: ['脚本'] }]).length > 0
    && !eligible.some(candidate => ['test-script-generator', 'perf-script-generator'].includes(candidate.id));
  return { candidates, eligible, unresolvedScript };
}

function workflowIssue(taskEvidence, manifest, skill, signals) {
  const { text, diagnoseTest, unspecifiedExecution, unsupportedRunner, unitImplementation, outside } = signals;
  let status, reason;
  if (skill && !manifest.skills.some(s => s.id === skill)) {
    status = 'gap'; reason = `本包未提供显式技能 ${skill}`;
  } else if (diagnoseTest && skill && skill !== 'test-quality-analyzer') {
    status = 'needs-context'; reason = '请求是回看测试结果，指定技能与复盘不一致。请确认要查看的历史任务号。';
  } else if (!skill && unspecifiedExecution) {
    status = 'needs-context'; reason = '需要确认当前脚本使用的测试执行器。';
  } else if (!skill && (unsupportedRunner || unitImplementation)) {
    status = 'gap'; reason = '请使用项目已配置的单测框架编写或执行原生测试。用例矩阵与 Playwright 回执不能证明该框架已验证。';
  } else if (!diagnoseTest && !text && taskEvidence.excluded.some(item => item.kind === 'prohibited')) {
    status = 'not-applicable'; reason = '当前请求仅禁止动作，没有要求本包执行工作。';
  } else if (outside) { status = 'not-applicable'; reason = '当前任务领域不属于测试。'; }
  else return null;
  return { status, reason, selected: [] };
}

function selectWorkflow(taskEvidence, manifest, skill, signals, ranking) {
  const issue = workflowIssue(taskEvidence, manifest, skill, signals);
  if (issue) return issue;
  const { candidates, eligible, unresolvedScript } = ranking;
  let status, selected = [], reason;
  if (!skill && unresolvedScript && eligible.length) {
    status = 'ambiguous'; reason = '同时要求尚未明确类型的脚本生成与其他测试工作流；请明确脚本类型或分别执行。';
  } else if (eligible.length > 1 && eligible[0].score - eligible[1].score < manifest.minimumLead) {
    status = 'ambiguous'; reason = '多个测试工作流得分接近；需明确先执行哪个。';
  } else if (eligible.length) { status = 'matched'; selected = [eligible[0]]; reason = `匹配 ${eligible[0].id}，达到阈值与领先分差。`; }
  else return fallbackWorkflow(signals, candidates);
  return { status, reason, selected };
}

function fallbackWorkflow({ text, codeSignal, testSignal }, candidates) {
  const selected = [];
  let status, reason;
  if (candidates.some(c => c.exclusions.length) && !codeSignal) { status = 'not-applicable'; reason = '用户明确排除了匹配的测试工作流。'; }
  else if (candidates.some(c => c.exclusions.length) && codeSignal) { status = 'baseline'; reason = '专项测试工作流被排除；代码变更仍适用测试基线。'; }
  else if (codeSignal && /审计|审查|检查|评审|\b(?:audit|review|inspect|check)\b/iu.test(text)) { status = 'baseline'; reason = '审查现有代码适用测试基线；不推断需要生成测试用例。'; }
  else if (testSignal) { status = 'gap'; reason = '任务需要测试能力，但现有技能未达到明确匹配阈值。'; }
  else if (codeSignal) { status = 'baseline'; reason = '代码任务适用测试基线；没有选定专项测试工作流。'; }
  else if (/验证|检查|\b(?:review|check|verify)\b/iu.test(text)) { status = 'needs-context'; reason = '缺少任务领域或目标文件，无法判断测试约束是否适用。'; }
  else if (/天气|菜谱|旅行|旅游|写(?:一首|首)?诗|诗词|\b(?:weather|travel|recipe|poem)\b/iu.test(text)) { status = 'not-applicable'; reason = '任务有明确测试职责外证据。'; }
  else { status = 'needs-context'; reason = '任务目标尚不明确，缺少判定测试约束是否适用的证据。'; }
  return { status, reason, selected };
}

function verifyResources(root, installed, manifest, text, { status, reason, selected }) {
  const requiredPaths = [...new Set([
    ...(['matched', 'baseline'].includes(status) ? [ROUTES_PATH] : []),
    ...selected.map(s => s.path),
    ...selected.flatMap(s => s.standards.map(s => `.github/standards/${s}`)),
    ...(status === 'baseline' ? manifest.baselineStandards.map(s => `.github/standards/${s}`) : []),
  ])];
  const evidenceRoot = installed ? root : path.join(PKG_ROOT, 'files');
  const requiredFiles = requiredPaths.map(p => fileEvidence(evidenceRoot, p, installed));
  const missing = requiredFiles.filter(f => f.status !== 'available');
  const gaps = [];
  if (missing.length) {
    gaps.push({ kind: 'missing-required-file', reason: '缺少所选技能或必要规范', paths: missing.map(f => f.path), suggestion: '安装或恢复本包缺失文件，再重新路由；已有本地修改先合并。' });
    status = 'gap'; reason = '已选定工作流所需技能或规范文件缺失，不能宣称约束就绪。';
  }
  if (status === 'gap' && !gaps.length) gaps.push({ kind: 'capability-gap', reason, task: text, suggestion: '补充任务范围或本包技能触发描述；记录一个最小复现任务后再完善能力，不猜测工作流。' });
  return { status, reason, requiredPaths, requiredFiles, gaps };
}

function resolveAction(taskEvidence, status, selected, signals) {
  const { queryOnly, executeSuite, diagnoseTest, regressionCases, inspectScript, runLoad, compareLoad, prohibited } = signals;
  // A request to run an existing suite authorizes local checks only.
  if (status === 'matched' && (taskEvidence.action.mode === 'unspecified'
      || (queryOnly && executeSuite.length && taskEvidence.action.mode === 'apply' && selected[0].id === 'smoke-test-executor'))
      && selected.some(s => (executeSuite.length && s.id === 'smoke-test-executor')
        || (diagnoseTest && s.id === 'test-quality-analyzer')
        || (regressionCases && s.id === 'test-case-generator')
        || (inspectScript && s.id === 'universal-test-rules')
        || ((runLoad.length || compareLoad) && s.id === 'perf-report-analyzer'))
      && prohibited.every(clause => selected[0].id === 'smoke-test-executor'
        && (noWrite.test(clause) || /^(?:别|不要|不用|无需|不)(?:(?:跑|执行)?压测|生成用例|(?:跑|执行)\s*(?:API|接口|浏览器|Playwright))/iu.test(clause))
        && !/检查|调用工具|发(?:送|起)?请求|\b(?:check|tool|request)s?\b/iu.test(clause))) {
    const mode = regressionCases && selected[0].id === 'test-case-generator' ? 'apply' : 'inspect';
    taskEvidence.action = { ...taskEvidence.action, mode, checksAllowed: true };
  }
  if (status === 'matched' && inspectScript && selected[0]?.id === 'universal-test-rules'
      && taskEvidence.action.mode === 'inspect' && prohibited.length
      && prohibited.every(clause => /^(?:别|不要|不用|无需|不)(?:(?:跑|执行|运行)(?:浏览器|Playwright)|(?:改|修改)(?:测试)?脚本)$/iu.test(clause))) {
    taskEvidence.action = { ...taskEvidence.action, checksAllowed: true, executionBlocked: true };
  }
  const noRun = prohibited.some(clause =>
    /(?:执行|运行|重跑|复跑|跑)(?:任何)?(?:测试|用例|脚本|检查)?$|发(?:送|起)?(?:任何|新)?请求|\b(?:re-?run|execute|run|send (?:any )?requests?)\b/iu.test(clause));
  const reviewOnly = diagnoseTest || (selected[0]?.id === 'perf-report-analyzer' && !runLoad.length && !compareLoad);
  if (reviewOnly || noRun) {
    taskEvidence.action = { ...taskEvidence.action, executionBlocked: true,
      ...(reviewOnly ? { mode: taskEvidence.action.mode === 'unspecified' ? 'inspect' : taskEvidence.action.mode, checksAllowed: false } : {}) };
  }
}

function planChecks(status, selected, signals) {
  const { sit, text, diagnoseTest, runLoad, compareLoad, queryOnly, coverageReview } = signals;
  const generation = sit && !/脚本|自动化|Playwright|JMeter/i.test(text);
  const checks = {
    'test-onboarding': 'review:project-and-api-sources',
    'test-plan-generator': generation ? 'sit-documents-generated' : 'review:test-plan',
    'test-scenario-analyzer': 'review:scenario-coverage',
    'test-case-generator': generation ? 'sit-documents-generated' : 'test-cases-generated',
    'test-case-reviewer': 'review:test-case-coverage',
    'smoke-test-selector': 'smoke-cases-selected',
    'smoke-test-executor': /playwright|e2e|浏览器|端到端/i.test(text) ? 'changed-behavior-tests' : 'api-assertions',
    'test-script-generator': 'test-script-generated',
    'universal-test-rules': 'test-code-audit',
    'test-quality-analyzer': diagnoseTest ? 'review:failure-evidence' : sit ? 'sit-delivery-checks' : 'quality-gate',
    'perf-plan-generator': 'review:performance-plan',
    'perf-script-generator': 'performance-script-generated',
    'perf-report-analyzer': runLoad.length ? 'performance-samples' : compareLoad ? 'performance-baseline' : 'review:performance-report',
  };
  const requiredChecks = status === 'baseline' ? ['changed-behavior-tests'] : selected.map(s => checks[s.id] || s.id);
  if (requiredChecks.includes('changed-behavior-tests') && selected.some(s => s.id === 'smoke-test-executor')
    && /接口(?:测试|回归)|API\s*(?:测试|回归|regression\b|tests?\b)|(?:接口|\bAPI\b)\s*(?:和|及|与|、|and\b)\s*(?:Playwright|E2E|浏览器)/i.test(text)) requiredChecks.push('api-assertions');
  if (requiredChecks.includes('performance-samples') && compareLoad) requiredChecks.push('performance-baseline');
  if (queryOnly && requiredChecks.includes('api-assertions')) {
    requiredChecks[requiredChecks.indexOf('api-assertions')] = 'api-query-assertions';
    selected[0].constraints.push('本轮只验证查询。使用 run-api --read-only 或 wls_test_run_api({ readOnly: true })。不执行新增、更新、删除、写探针或清理。');
  }
  if (coverageReview && requiredChecks.includes('test-code-audit')) {
    requiredChecks.push('review:scenario-coverage');
    selected[0].constraints.push('逐场景核对触发条件、断言和失败样本。静态审计只检出弱断言，不能证明业务场景全部覆盖。');
  }
  return { requiredChecks, checks };
}

function clarification(status, reason, signals, eligible) {
  if (status === 'ambiguous') return `先执行 ${eligible.slice(0, 3).map(c => c.id).join(' / ')} 中哪个工作流？`;
  if (status !== 'needs-context') return null;
  if (signals.diagnoseTest) return reason;
  return signals.unspecifiedExecution ? '要执行 Playwright 页面测试、接口冒烟，还是 JMeter 压测？' : '请明确要检查的目标文件或任务领域。';
}

function addGuidance(selected, checks, { runLoad, compareLoad, diagnoseTest }) {
  for (const entry of selected) {
    if (entry.id === 'perf-report-analyzer') {
      if (runLoad.length) entry.constraints.push('确认目标环境、JMX 和并发预算后，用 run-jmeter 或 wls_test_run_jmeter 留存真实样本。');
      else entry.constraints.push('只分析现有样本，不启动压测。');
      if (compareLoad) entry.constraints.push('用 perf-compare --current <本次结果> --baseline <基线> --run-id <id> 或 wls_test_gate 比较，首次建基线不能代替对比。');
    }
    if (entry.id === 'test-quality-analyzer' && diagnoseTest) entry.constraints.push('仅查看历史 status 和原始报告，核对步骤、断言与清理结果。多个结果先确认历史 runId，缺少报告时请提供原始记录。本轮不重跑。');
    if (checks[entry.id]?.startsWith('review:')) entry.constraints.push('请人工核对交付物与需求来源，单次工具调用不能代替评审。');
    if (checks[entry.id]?.endsWith('generated')) entry.constraints.push('复用本次 runId 生成并保存产物。生成回执只确认文件，运行结果须另行验证。');
  }
}

/** Deterministic routing proposes work; it never executes checks or claims host loading. */
export function routeTask(task, { root = process.cwd(), context = {}, skill, manifest = readRoutes(root), installed = true } = {}) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('请提供任务描述。');
  root = path.resolve(root);
  const taskEvidence = taskIntent.analyzeTask(task);
  const signals = taskSignals(taskEvidence, context);
  const { files, text } = signals;
  const ranking = rankCandidates(manifest, skill, signals);
  const { candidates, eligible } = ranking;
  const choice = selectWorkflow(taskEvidence, manifest, skill, signals, ranking);
  const { selected } = choice;
  const { status, reason, requiredPaths, requiredFiles, gaps } = verifyResources(root, installed, manifest, text, choice);
  resolveAction(taskEvidence, status, selected, signals);
  const { requiredChecks, checks } = planChecks(status, selected, signals);
  addGuidance(selected, checks, signals);
  const suggestedTools = status === 'matched' && taskEvidence.action.checksAllowed
    ? [...new Set(requiredChecks.map(id => checkTools[id]).filter(tool => tool && !(taskEvidence.action.executionBlocked && tool.startsWith('wls_test_run_'))))] : [];
  return {
    schemaVersion: 1, package: PKG.name, packageVersion: PKG.version, domain: 'testing', status, suggestedTools,
    task: task.trim(), taskEvidence, action: taskEvidence.action, root, reason, reasons: [reason], requiredRules: status === 'baseline' ? ['根据改动验证真实行为', '测试数据隔离与清理'] : selected.flatMap(s => s.constraints), requiredChecks, baselineRules: status === 'baseline' ? ['根据改动验证真实行为', '测试数据隔离与清理'] : [], thresholds: { minimumScore: manifest.minimumScore, minimumLead: manifest.minimumLead },
    context: { domain: context.domain || 'auto', files }, candidates, selectedSkills: selected.map(s => s.id),
    skillDetails: selected.map(s => ({ id: s.id, name: s.name || s.id, description: s.description })),
    skillPaths: selected.map(s => integrationSupport.resolveResourcePath(root, s.path, PKG_ROOT)), requiredFiles: requiredFiles.map(item => item.path), resourceIds: requiredPaths, fileEvidence: requiredFiles,
    constraints: selected.length ? selected.flatMap(s => s.constraints) : status === 'baseline' ? ['按实际改动确定测试范围；没有执行的检查必须标明未验证。', 'API 事实、环境授权与数据清理不能从页面路由或技能匹配推断。'] : [],
    gaps, question: clarification(status, reason, signals, eligible),
    evidenceLevel: 'static-routing-and-file-hashes', hostContextLoaded: 'unknown', compliance: 'unverified',
  };
}
