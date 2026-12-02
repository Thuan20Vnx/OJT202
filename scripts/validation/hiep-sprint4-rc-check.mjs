#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, buildIdentity, hash, writeJson } from './core.mjs';

export const RC_FILES = [
  'Dockerfile',
  'AIService/Dockerfile',
  'docker-compose.yml',
  '.env.docker.example',
  '.dockerignore',
  'render.yaml',
  'vercel.json',
  'docs/RELEASE_RUNBOOK.md',
];

export const HANDOVER_FILES = [
  'docs/design/openapi.json',
  'docs/design/ERD.md',
  'docs/design/source-manifest.json',
  'docs/design/INSTALL.md',
  'docs/validation/SPRINT4_RUNBOOK.md',
  'docs/HIEP_SPRINT3_2026-10-30.md',
  'docs/HIEP_QA_DEVOPS_REPORT.md',
  'scripts/validation/security-matrix.mjs',
  'scripts/validation/release.mjs',
  'scripts/validation/production-smoke.mjs',
];

export async function verifyFiles(files) {
  const results = [];
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    try {
      const bytes = await fs.readFile(abs);
      results.push({ path: rel, exists: true, size: bytes.length, sha256: hash(bytes) });
    } catch {
      results.push({ path: rel, exists: false, size: 0, sha256: null });
    }
  }
  return results;
}

async function main() {
  const skipTests = process.argv.includes('--skip-tests');
  const build = await buildIdentity();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

  console.log('================================================================================');
  console.log('  TASKFLOW SPRINT 4 - KIỂM CHUẨN U030 / U033 / U036 (NGUYỄN KHOA HIỆP)         ');
  console.log('================================================================================');
  console.log(`[Build] Revision   : ${build.revision}`);
  console.log(`[Build] SourceHash : ${build.sourceHash}`);
  console.log(`[Build] Dirty tree : ${build.dirty}`);
  console.log('--------------------------------------------------------------------------------');

  // 1. U033: Kiểm tra bộ cấu hình Release Candidate (Docker / Render / Vercel / Runbook)
  const rcArtifacts = await verifyFiles(RC_FILES);
  const rcMissing = rcArtifacts.filter((item) => !item.exists).map((item) => item.path);
  console.log(`[U033] Release Candidate Artifacts: ${rcArtifacts.length - rcMissing.length}/${rcArtifacts.length} tệp hợp lệ`);
  if (rcMissing.length) console.error(`[U033] Thiếu tệp RC: ${rcMissing.join(', ')}`);

  // 2. U036: Kiểm tra bộ tài liệu và công cụ bàn giao nghiệm thu cuối
  const handoverArtifacts = await verifyFiles(HANDOVER_FILES);
  const handoverMissing = handoverArtifacts.filter((item) => !item.exists).map((item) => item.path);
  console.log(`[U036] Handover & Evidence Files  : ${handoverArtifacts.length - handoverMissing.length}/${handoverArtifacts.length} tệp hợp lệ`);
  if (handoverMissing.length) console.error(`[U036] Thiếu tệp bàn giao: ${handoverMissing.join(', ')}`);

  // 3. U030 + U033: Chạy kiểm thử tự động bảo mật & RC healthcheck
  let testPassed = true;
  let testExitCode = 0;
  if (!skipTests) {
    console.log('--------------------------------------------------------------------------------');
    console.log('[U030 & U033] Đang chạy kiểm thử tự động: Hiệp – U030 & Hiệp – U033...');
    const res = spawnSync(
      process.execPath,
      ['--test', '--test-concurrency=1', '--test-name-pattern=Hiệp – U030|Hiệp – U033', 'test/api.test.js'],
      { cwd: path.join(ROOT, 'BackEnd'), stdio: 'inherit', env: { ...process.env, FORCE_COLOR: '1' } }
    );
    testExitCode = res.status ?? 1;
    testPassed = testExitCode === 0;
  }

  const passed = rcMissing.length === 0 && handoverMissing.length === 0 && testPassed;
  const report = {
    schemaVersion: 1,
    kind: 'sprint4-hiep-rc-acceptance',
    generatedAt: new Date().toISOString(),
    owner: 'Nguyễn Khoa Hiệp',
    stories: ['U030', 'U033', 'U036'],
    build,
    u033Artifacts: rcArtifacts,
    u036Artifacts: handoverArtifacts,
    automatedTests: skipTests ? { skipped: true } : { pattern: 'Hiệp – U030|Hiệp – U033', exitCode: testExitCode, passed: testPassed },
    localVerified: passed,
    pendingExternalGates: [
      'U033: HTTPS production smoke trên URL thật (chưa có domain production)',
      'U032/U036: Kết quả nghiệm thu UAT với 6 người dùng thật và phiếu đánh giá giảng viên',
      'U036: Tag final trên commit sạch sau khi hợp nhất toàn nhóm',
    ],
  };

  const outFile = path.join(ROOT, '.data/sprint4-hiep', `rc-acceptance-${timestamp}.json`);
  await writeJson(outFile, report);

  console.log('--------------------------------------------------------------------------------');
  console.log(`[Output] Đã lưu báo cáo kiểm chuẩn tại: ${path.relative(ROOT, outFile)}`);
  if (passed) {
    console.log('✅ [SPRINT 4 READY] Kiểm chuẩn cục bộ U030, U033, U036 ĐẠT 100%!');
  } else {
    console.error('❌ [SPRINT 4 FAILED] Phát hiện thiếu tệp hoặc ca kiểm thử thất bại.');
    process.exitCode = 1;
  }
  console.log('================================================================================\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
