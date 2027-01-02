const { createHash } = require('node:crypto');
const { chmodSync, rmSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const {
  SANDBOX_EXEC_FILE,
  SANDBOX_EXEC_DIGEST,
} = require('../../packages/core-platform/src/execution-host/daemon-payload.ts');

function writeSandboxExecDigest(binDir) {
  const sha256 = createHash('sha256')
    .update(readFileSync(join(binDir, SANDBOX_EXEC_FILE)))
    .digest('hex');
  const record = join(binDir, SANDBOX_EXEC_DIGEST);
  rmSync(record, { force: true });
  writeFileSync(record, `${JSON.stringify({ sha256 })}\n`, {
    flag: 'wx',
    mode: 0o644,
  });
  chmodSync(record, 0o644);
}

module.exports = { writeSandboxExecDigest };
