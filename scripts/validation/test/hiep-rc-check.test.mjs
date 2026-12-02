import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RC_FILES, HANDOVER_FILES, verifyFiles } from '../hiep-sprint4-rc-check.mjs';

test('U033/U036: đầy đủ tệp Release Candidate và hồ sơ bàn giao với SHA-256 hợp lệ', async () => {
  const rc = await verifyFiles(RC_FILES);
  assert.equal(rc.length, 8);
  assert.ok(rc.every((item) => item.exists && /^[a-f0-9]{64}$/.test(item.sha256) && item.size > 0));

  const handover = await verifyFiles(HANDOVER_FILES);
  assert.equal(handover.length, 10);
  assert.ok(handover.every((item) => item.exists && /^[a-f0-9]{64}$/.test(item.sha256) && item.size > 0));
});

test('U036: verifyFiles thất bại an toàn (fail-closed) khi thiếu tệp', async () => {
  const missing = await verifyFiles(['__nonexistent_rc_artifact__.txt']);
  assert.deepEqual(missing, [{ path: '__nonexistent_rc_artifact__.txt', exists: false, size: 0, sha256: null }]);
});
