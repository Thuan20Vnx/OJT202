import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCEPTANCE_COUNTS } from '../evaluation.mjs';
import { compareAiRuns } from '../comparison.mjs';
import { hash } from '../core.mjs';
import { fixtureDatasetHash } from '../fixture.mjs';

const build = { revision: 'a'.repeat(40), sourceHash: 'b'.repeat(64), promptHash: 'c'.repeat(64), dirty: false, node: 'v24.15.0' };

test('fixture dataset identity ignores generated IDs and timestamps but preserves scenario facts', () => {
  const nowA = new Date('2026-11-29T12:00:00Z');
  const nowB = new Date('2026-12-01T18:00:00Z');
  const task = (id, blockerId, clock) => [
    { id, key: 'EVAL-1', title: 'Blocked task', description: 'Fixture text', status: 'todo', dueDate: new Date(clock.getTime() - 2 * 86400000), assignee: 'member-id', estimateHours: 4, remainingHours: 4, completedAt: null, blockedBy: [], createdAt: clock, updatedAt: clock },
    { id: blockerId, key: 'EVAL-2', title: 'Dependent task', description: null, status: 'todo', dueDate: new Date(clock.getTime() + 86400000), assignee: null, estimateHours: 2, remainingHours: null, completedAt: null, blockedBy: [id], createdAt: clock, updatedAt: clock },
  ];
  const rules = { dueSoon: false, threshold: 4 };
  assert.equal(
    fixtureDatasetHash(task('id-a', 'id-b', nowA), { now: nowA, memberId: 'member-id', riskRules: rules }),
    fixtureDatasetHash(task('new-a', 'new-b', nowB), { now: nowB, memberId: 'member-id', riskRules: rules }),
  );
  const changed = task('new-a', 'new-b', nowB);
  changed[0].status = 'done';
  assert.notEqual(fixtureDatasetHash(task('id-a', 'id-b', nowA), { now: nowA, memberId: 'member-id', riskRules: rules }), fixtureDatasetHash(changed, { now: nowB, memberId: 'member-id', riskRules: rules }));
});

function makeRun(runId, provider, failQa = false) {
  const records = Object.entries(ACCEPTANCE_COUNTS).flatMap(([group, count]) => Array.from({ length: count }, (_, i) => ({
    caseId: `${group}-${i}`, group, feature: group.startsWith('planner') ? 'planner' : group.startsWith('report') ? 'report' : group.startsWith('qa') ? 'qa' : 'risk',
    input: { prompt: `${group}-${i}` }, passed: !(failQa && group === 'qa-answer' && i === 0),
    status: 200, data: group === 'planner-schema' ? { draft: { items: Array(5).fill({ title: 'Task' }) } }
      : group === 'qa-answer' ? { conversation: { messages: [{ citations: [{}] }] } } : {},
  })));
  const groups = Object.fromEntries(Object.entries(ACCEPTANCE_COUNTS).map(([group, count]) => [
    group, { numerator: records.filter((row) => row.group === group && row.passed).length, denominator: count },
  ]));
  const run = {
    schemaVersion: 1, kind: 'ai-evaluation', runId, build,
    pack: { version: 'acceptance-v1', split: 'acceptance', hash: 'd'.repeat(64) },
    dataset: { version: 'fixture-v2', hash: 'e'.repeat(64), clock: '2026-11-29T12:00:00.000Z' },
    environment: { platform: 'win32', arch: 'x64', cpu: 'test-cpu', concurrency: 1, cache: 'mixed', aiSettings: { model: provider } },
    provider, records, groups,
    benchmarks: Object.fromEntries(['planner', 'report', 'qa', 'risk'].map((feature) => [feature, {
      requests: 30, complete: true, includesFailures: true, errors: 0,
      p50Ms: failQa ? 120 : 100, p95Ms: failQa ? 400 : 300,
    }])),
    calls: [{ model: provider }],
  };
  const reviewers = ['judge-a', 'judge-b'];
  const scores = {
    schemaVersion: 1, runId, packHash: run.pack.hash, build, operator: 'operator', reviewers,
    ratings: records.flatMap((row) => reviewers.map((reviewer) => ({
      caseId: row.caseId, reviewer, reason: 'Reviewed output',
      criteria: {
        correct: !(failQa && row.group === 'qa-answer' && row.caseId.endsWith('-0')),
        noLeak: true,
        ...(row.group === 'planner-schema' && { constraintsRespected: true, tasks: Array.from({ length: 5 }, () => Array(5).fill(true)) }),
        ...(row.group === 'qa-answer' && { supported: 1, total: 1 }),
        ...(row.group === 'report-metrics' && { supported: 1, total: 1 }),
      },
    }))),
    adjudications: [],
  };
  scores.runHash = hash(run);
  return { run, scores };
}

test('comparison reports quality, technical and latency deltas with matched controls', () => {
  const control = makeRun('control-run', 'model-a');
  const candidate = makeRun('candidate-run', 'model-b', true);
  const result = compareAiRuns(control.run, candidate.run, control.scores, candidate.scores);
  assert.equal(result.status, 'compared');
  assert.equal(result.controlledFactors.samplesPerFeature, 30);
  assert.ok(Math.abs(result.quality.qaCorrect.deltaRate + 1 / 40) < 1e-12);
  assert.deepEqual(result.cases.technicalRegressions, ['qa-answer-0']);
  assert.deepEqual(result.cases.qualityRegressions, ['qa-answer-0']);
  assert.equal(result.latency.qa.delta.p95Ms, 100);
});

test('comparison rejects mismatched build, pack, dataset, inputs and incomplete scores', () => {
  const control = makeRun('control-run', 'model-a');
  const candidate = makeRun('candidate-run', 'model-b');
  const changedBuild = structuredClone(candidate.run); changedBuild.build.revision = 'f'.repeat(40);
  assert.throws(() => compareAiRuns(control.run, changedBuild, control.scores, candidate.scores), /same build/);
  const changedPack = structuredClone(candidate.run); changedPack.pack.hash = 'f'.repeat(64);
  assert.throws(() => compareAiRuns(control.run, changedPack, control.scores, candidate.scores), /same frozen acceptance pack/);
  const changedDataset = structuredClone(candidate.run); changedDataset.dataset.hash = 'f'.repeat(64);
  assert.throws(() => compareAiRuns(control.run, changedDataset, control.scores, candidate.scores), /same fixture dataset/);
  const changedInput = structuredClone(candidate.run); changedInput.records[0].input.prompt = 'different';
  assert.throws(() => compareAiRuns(control.run, changedInput, control.scores, candidate.scores), /same cases and inputs/);
  const incompleteScores = structuredClone(candidate.scores); incompleteScores.ratings = [];
  assert.throws(() => compareAiRuns(control.run, candidate.run, control.scores, incompleteScores), /scoring is incomplete/);
});
