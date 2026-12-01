#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');
const backendDir = path.resolve(repoRoot, 'BackEnd');

console.log('================================================================================');
console.log('  TASKFLOW - BỘ CÔNG CỤ TỰ ĐỘNG KIỂM CHUẨN QA & DEVOPS (HIỆP - NHÓM 24)       ');
console.log('================================================================================');
console.log(`[QA Runner] Repository root : ${repoRoot}`);
console.log(`[QA Runner] Backend target  : ${backendDir}`);
console.log(`[QA Runner] Phạm vi kiểm thử: U012, U016, U020, U024, U030, U033`);
console.log('--------------------------------------------------------------------------------');

const args = [
  '--test',
  '--test-concurrency=1',
  '--test-name-pattern=Hiệp',
  'test/api.test.js',
];

console.log(`[QA Runner] Khởi chạy lệnh: node ${args.join(' ')}\n`);

const child = spawn(process.execPath, args, {
  cwd: backendDir,
  stdio: 'inherit',
  env: { ...process.env, FORCE_COLOR: '1' },
});

child.on('close', (code) => {
  console.log('\n--------------------------------------------------------------------------------');
  if (code === 0) {
    console.log('✅ [QA SUCCESS] Tất cả các bộ kiểm thử của Hiệp (U012, U016, U020, U024, U030, U033) đều ĐẠT (PASS)!');
    console.log('   - U012: Kiểm thử hợp đồng API, bảo mật Auth Cookies & CSRF');
    console.log('   - U016: Thông báo & nhắc việc quá hạn (Tránh lỗi 23505 Postgres bằng Trigger)');
    console.log('   - U020: Nhật ký hoạt động & xuất CSV (Kiểm soát quyền Workspace/Project & RFC 4180)');
    console.log('   - U024: Kiểm chứng tích hợp AI Planner, AI Meeting, RAG có dẫn chứng & chịu lỗi 503');
    console.log('   - U030: Bảo mật phân quyền, chống IDOR cross-workspace, CSRF & thu hồi phiên');
    console.log('   - U033: Kiểm chứng Release Candidate healthcheck (/health, /health/ready) & config');
  } else {
    console.error(`❌ [QA FAILED] Bộ kiểm thử kết thúc với mã lỗi: ${code}`);
  }
  console.log('================================================================================\n');
  process.exit(code);
});
