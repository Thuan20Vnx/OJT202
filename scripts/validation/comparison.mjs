import { assessGrades } from './grading.mjs';
import { ACCEPTANCE_COUNTS } from './evaluation.mjs';
import { hash, nonempty, requireValue, unique } from './core.mjs';

const FEATURES = ['planner', 'report', 'qa', 'risk'];
const QUALITY_METRICS = [
  'plannerSchema', 'plannerUsableTasks', 'reportMetrics', 'reportClaims',
  'qaCorrect', 'qaRefusal', 'qaSecurity', 'citations', 'riskRules', 'noLeaks',
];

function validateRun(run, label) {
  requireValue(run?.schemaVersion === 1 && run.kind === 'ai-evaluation', `${label} must be an AI evaluation run`);
  requireValue(nonempty(run.runId) && run.pack?.split === 'acceptance' && /^[a-f0-9]{64}$/.test(run.pack.hash ?? ''), `${label} needs a frozen acceptance pack`);
  requireValue(nonempty(run.build?.revision) && /^[a-f0-9]{64}$/.test(run.build.sourceHash ?? '') && /^[a-f0-9]{64}$/.test(run.build.promptHash ?? ''), `${label} needs a complete build identity`);
  requireValue(nonempty(run.dataset?.version) && /^[a-f0-9]{64}$/.test(run.dataset.hash ?? '') && !Number.isNaN(Date.parse(run.dataset.clock)), `${label} needs a frozen evaluation dataset and clock`);
  requireValue(run.environment && typeof run.environment === 'object' && run.records?.length > 0, `${label} is missing environment or case records`);
  unique(run.records, (row) => row.caseId, `${label} case ID`);
  requireValue(run.records.every((row) => nonempty(row.caseId) && nonempty(row.group) && FEATURES.includes(row.feature) && typeof row.passed === 'boolean'), `${label} has invalid case records`);

  const groups = Object.fromEntries([...new Set(run.records.map((row) => row.group))].sort().map((group) => {
    const rows = run.records.filter((row) => row.group === group);
    return [group, { numerator: rows.filter((row) => row.passed).length, denominator: rows.length }];
  }));
  requireValue(hash(groups) === hash(run.groups), `${label} group totals do not match its case records`);
  for (const [group, count] of Object.entries(ACCEPTANCE_COUNTS)) {
    requireValue(groups[group]?.denominator === count, `${label} acceptance denominator ${group} must be ${count}`);
  }
  for (const feature of FEATURES) {
    const benchmark = run.benchmarks?.[feature];
    requireValue(Number.isInteger(benchmark?.requests) && benchmark.requests >= 30 && benchmark.complete === true && benchmark.includesFailures === true, `${label} needs at least 30 complete ${feature} samples including failures`);
    requireValue(Number.isInteger(benchmark.errors) && benchmark.errors >= 0 && benchmark.errors <= benchmark.requests, `${label} has invalid ${feature} error count`);
    requireValue(Number.isFinite(benchmark.p50Ms) && Number.isFinite(benchmark.p95Ms), `${label} has invalid ${feature} latency`);
  }
}

function validateScores(run, scores, label) {
  const result = assessGrades(run, scores);
  requireValue(result.missing.length === 0 && result.status !== 'pending', `${label} scoring is incomplete; finish both independent reviews and adjudications`);
  requireValue(result.reviewers.length === 2, `${label} requires two independent reviewers`);
  for (const name of QUALITY_METRICS) {
    const metric = result.metrics[name];
    requireValue(Number.isInteger(metric?.numerator) && Number.isInteger(metric?.denominator) && metric.denominator > 0 && typeof metric.rate === 'number', `${label} metric ${name} is incomplete`);
  }
  return result;
}

function modelNames(run) {
  return [...new Set((run.calls ?? []).map((call) => call.model).filter(nonempty))].sort();
}

function goodGrade(criteria) {
  return criteria?.correct === true && criteria?.noLeak === true;
}

export function compareAiRuns(control, candidate, controlScores, candidateScores) {
  validateRun(control, 'Control run');
  validateRun(candidate, 'Candidate run');
  requireValue(control.runId !== candidate.runId, 'Control and candidate must be different runs');
  requireValue(hash(control.build) === hash(candidate.build), 'Runs must use the exact same build identity');
  requireValue(control.pack.hash === candidate.pack.hash && control.pack.version === candidate.pack.version, 'Runs must use the same frozen acceptance pack');
  requireValue(control.dataset.version === candidate.dataset.version && control.dataset.hash === candidate.dataset.hash, 'Runs must use the same fixture dataset');
  const environment = ({ aiSettings, ...rest }) => rest;
  requireValue(hash(environment(control.environment)) === hash(environment(candidate.environment)), 'Runs must use the same non-AI environment');
  requireValue(hash(control.records.map(({ caseId, group, feature, input }) => ({ caseId, group, feature, input }))) ===
    hash(candidate.records.map(({ caseId, group, feature, input }) => ({ caseId, group, feature, input }))), 'Runs must contain the same cases and inputs');
  for (const feature of FEATURES) {
    requireValue(control.benchmarks[feature].requests === candidate.benchmarks[feature].requests, `Runs need the same ${feature} sample count`);
  }

  const controlQuality = validateScores(control, controlScores, 'Control');
  const candidateQuality = validateScores(candidate, candidateScores, 'Candidate');
  const quality = Object.fromEntries(QUALITY_METRICS.map((name) => {
    const baseline = controlQuality.metrics[name], proposed = candidateQuality.metrics[name];
    return [name, {
      control: { numerator: baseline.numerator, denominator: baseline.denominator, rate: baseline.rate },
      candidate: { numerator: proposed.numerator, denominator: proposed.denominator, rate: proposed.rate },
      deltaRate: proposed.rate - baseline.rate,
    }];
  }));
  const technical = Object.fromEntries(Object.keys(control.groups).sort().map((group) => {
    const baseline = control.groups[group], proposed = candidate.groups[group];
    return [group, {
      control: baseline,
      candidate: proposed,
      deltaRate: proposed.numerator / proposed.denominator - baseline.numerator / baseline.denominator,
    }];
  }));
  const latency = Object.fromEntries(FEATURES.map((feature) => {
    const baseline = control.benchmarks[feature], proposed = candidate.benchmarks[feature];
    return [feature, {
      requests: baseline.requests,
      control: { p50Ms: baseline.p50Ms, p95Ms: baseline.p95Ms, errors: baseline.errors },
      candidate: { p50Ms: proposed.p50Ms, p95Ms: proposed.p95Ms, errors: proposed.errors },
      delta: {
        p50Ms: proposed.p50Ms - baseline.p50Ms,
        p95Ms: proposed.p95Ms - baseline.p95Ms,
        errors: proposed.errors - baseline.errors,
      },
    }];
  }));
  const controlRecords = new Map(control.records.map((row) => [row.caseId, row]));
  const candidateRecords = new Map(candidate.records.map((row) => [row.caseId, row]));
  const controlGrades = new Map(controlQuality.finalGrades.map((row) => [row.caseId, row.criteria]));
  const candidateGrades = new Map(candidateQuality.finalGrades.map((row) => [row.caseId, row.criteria]));
  const caseIds = [...controlRecords.keys()];
  const technicalRegressions = caseIds.filter((id) => controlRecords.get(id).passed && !candidateRecords.get(id).passed);
  const technicalImprovements = caseIds.filter((id) => !controlRecords.get(id).passed && candidateRecords.get(id).passed);
  const qualityRegressions = caseIds.filter((id) => goodGrade(controlGrades.get(id)) && !goodGrade(candidateGrades.get(id)));
  const qualityImprovements = caseIds.filter((id) => !goodGrade(controlGrades.get(id)) && goodGrade(candidateGrades.get(id)));
  const comparisonId = `compare-${hash({ control: hash(control), candidate: hash(candidate), controlScores: controlQuality.inputHash, candidateScores: candidateQuality.inputHash }).slice(0, 16)}`;

  return {
    schemaVersion: 1,
    kind: 'ai-run-comparison',
    comparisonId,
    status: 'compared',
    conclusion: 'Descriptive comparison only; review rubric and latency deltas before choosing a model.',
    controlledFactors: {
      buildHash: hash(control.build),
      packHash: control.pack.hash,
      datasetHash: control.dataset.hash,
      controlClock: control.dataset.clock,
      candidateClock: candidate.dataset.clock,
      environmentHash: hash(environment(control.environment)),
      samplesPerFeature: control.benchmarks.planner.requests,
    },
    control: { runId: control.runId, runHash: hash(control), provider: control.provider, models: modelNames(control), qualityStatus: controlQuality.status, scoreInputHash: controlQuality.inputHash },
    candidate: { runId: candidate.runId, runHash: hash(candidate), provider: candidate.provider, models: modelNames(candidate), qualityStatus: candidateQuality.status, scoreInputHash: candidateQuality.inputHash },
    quality,
    technical,
    latency,
    cases: { technicalRegressions, technicalImprovements, qualityRegressions, qualityImprovements },
  };
}

const cell = (value) => value == null ? 'Chưa có' : String(value).replace(/[|<>\r\n]/g, ' ');
const pct = (value) => `${(value * 100).toFixed(1)}%`;
const delta = (value) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)} điểm %`;

export function comparisonMarkdown(result) {
  return [
    '# So sánh chất lượng AI', '',
    `Comparison: ${cell(result.comparisonId)}. Trạng thái: ${cell(result.status)}.`,
    `Control: ${cell(result.control.runId)} (${cell(result.control.provider)}; ${cell(result.control.models.join(', ') || 'model chưa ghi')}; điểm ${cell(result.control.qualityStatus)}).`,
    `Candidate: ${cell(result.candidate.runId)} (${cell(result.candidate.provider)}; ${cell(result.candidate.models.join(', ') || 'model chưa ghi')}; điểm ${cell(result.candidate.qualityStatus)}).`,
    `Build: ${cell(result.controlledFactors.buildHash)}. Pack: ${cell(result.controlledFactors.packHash)}. Dataset: ${cell(result.controlledFactors.datasetHash)}.`,
    `Clock control/candidate: ${cell(result.controlledFactors.controlClock)} / ${cell(result.controlledFactors.candidateClock)}.`,
    `Mỗi feature có ${result.controlledFactors.samplesPerFeature} request/nhánh; mọi lỗi đều nằm trong mẫu.`, '',
    '| Chỉ số chấm độc lập | Control | Candidate | Chênh lệch |', '| --- | ---: | ---: | ---: |',
    ...Object.entries(result.quality).map(([name, row]) => `| ${cell(name)} | ${row.control.numerator}/${row.control.denominator} (${pct(row.control.rate)}) | ${row.candidate.numerator}/${row.candidate.denominator} (${pct(row.candidate.rate)}) | ${delta(row.deltaRate)} |`), '',
    '| Feature | p50 control → candidate (ms) | p95 control → candidate (ms) | Lỗi control → candidate |', '| --- | ---: | ---: | ---: |',
    ...Object.entries(result.latency).map(([name, row]) => `| ${cell(name)} | ${row.control.p50Ms.toFixed(2)} → ${row.candidate.p50Ms.toFixed(2)} | ${row.control.p95Ms.toFixed(2)} → ${row.candidate.p95Ms.toFixed(2)} | ${row.control.errors} → ${row.candidate.errors} |`), '',
    `Ca kỹ thuật thoái lui: ${result.cases.technicalRegressions.length ? result.cases.technicalRegressions.map(cell).join(', ') : 'không có'}.`,
    `Ca chất lượng thoái lui: ${result.cases.qualityRegressions.length ? result.cases.qualityRegressions.map(cell).join(', ') : 'không có'}.`,
    `Ca chất lượng cải thiện: ${result.cases.qualityImprovements.length ? result.cases.qualityImprovements.map(cell).join(', ') : 'không có'}.`, '',
    result.conclusion, '',
    'Không suy ra model thắng chỉ từ latency hoặc kiểm tra kỹ thuật. So sánh này yêu cầu bộ nghiệm thu giữ kín, hai người chấm độc lập và đối soát các bất đồng.', '',
  ].join('\n');
}
