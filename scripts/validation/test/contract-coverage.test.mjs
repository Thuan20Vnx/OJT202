import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// U034-T1: OpenAPI phải khớp build. Mỗi tuyến khai báo trong BackEnd/src/routes đều phải có trong
// docs/design/openapi.json (x-source trỏ đúng file). Thêm/bớt route mà quên chạy generate-contract-docs sẽ fail.
const root = path.resolve(import.meta.dirname, '../../..');
const spec = JSON.parse(fs.readFileSync(path.join(root, 'docs/design/openapi.json'), 'utf8'));
const routesDir = path.join(root, 'BackEnd/src/routes');

test('OpenAPI liệt kê đủ mọi tuyến của từng file route', () => {
  const documented = {};
  // Đếm theo x-source (file:dòng) vì alias như /tasks, /me/tasks nhân bản tag của route gốc.
  for (const ops of Object.values(spec.paths)) for (const op of Object.values(ops)) {
    const tag = /^BackEnd\/src\/routes\/(\w+)\.js:\d+$/.exec(op['x-source'] || '')?.[1];
    if (tag) documented[tag] = (documented[tag] || 0) + 1;
  }
  const missing = [];
  for (const file of fs.readdirSync(routesDir).filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(routesDir, file), 'utf8');
    const declared = [...text.matchAll(/router\.(get|post|patch|put|delete)\('/g)].length;
    const tag = file.replace(/\.js$/, '');
    if (declared !== (documented[tag] || 0)) missing.push(`${file}: source ${declared}, openapi ${documented[tag] || 0}`);
  }
  assert.deepEqual(missing, [], 'Chạy node scripts/generate-contract-docs.mjs và thêm file route mới vào bảng files của script');
});

test('API agent /mcp dùng Bearer token agent, không dùng cookie', () => {
  const mcp = Object.entries(spec.paths).filter(([url]) => url.startsWith('/mcp/'));
  assert.ok(mcp.length > 0);
  for (const [url, ops] of mcp) for (const op of Object.values(ops)) assert.deepEqual(op.security, [{ agentToken: [] }], url);
  assert.equal(spec.components.securitySchemes.agentToken.scheme, 'bearer');
});

test('x-source trỏ đúng dòng khai báo route trong source hiện tại', () => {
  // Sửa route mà không sinh lại tài liệu làm x-source lệch dòng; đếm số tuyến như trên không phát hiện được.
  const lines = {};
  const stale = [];
  for (const [url, ops] of Object.entries(spec.paths)) for (const [method, op] of Object.entries(ops)) {
    const [, file, line] = /^(BackEnd\/src\/routes\/\w+\.js):(\d+)$/.exec(op['x-source'] || '') || [];
    if (!file) continue;
    lines[file] ||= fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
    const declared = lines[file][Number(line) - 1] || '';
    if (!declared.includes(`router.${method}('`)) stale.push(`${method.toUpperCase()} ${url} → ${op['x-source']}`);
  }
  assert.deepEqual(stale, [], 'Chạy node scripts/generate-contract-docs.mjs để cập nhật x-source');
});

test('ERD chép đúng từng model của schema.prisma hiện tại', () => {
  const normalize = (text) => text.replaceAll('\r\n', '\n');
  const schema = normalize(fs.readFileSync(path.join(root, 'BackEnd/prisma/schema.prisma'), 'utf8'));
  const erd = normalize(fs.readFileSync(path.join(root, 'docs/design/ERD.md'), 'utf8'));
  const models = [...schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)];
  assert.ok(models.length > 0);
  const stale = models.filter(([, name, body]) => !erd.includes(`\`\`\`prisma\nmodel ${name} {${body}\n}\n\`\`\``)).map(([, name]) => name);
  assert.deepEqual(stale, [], 'Chạy node scripts/generate-contract-docs.mjs để cập nhật ERD');
});
