import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const sleepArray = new Int32Array(new SharedArrayBuffer(4));
const RELEASED = 'released';

function sleep(ms) {
  Atomics.wait(sleepArray, 0, 0, ms);
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function generations(lockPath) {
  return readdirSync(lockPath)
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
}

function readHolder(generationPath) {
  try {
    return JSON.parse(
      readFileSync(join(generationPath, 'holder.json'), 'utf8'),
    );
  } catch {
    return null;
  }
}

function judge(lockPath, n, { graceMs, staleMs }) {
  const generationPath = join(lockPath, String(n));
  if (existsSync(join(generationPath, RELEASED))) return { free: true };
  const holder = readHolder(generationPath);
  let startedAtMs = Date.parse(holder?.startedAt ?? '');
  if (Number.isNaN(startedAtMs)) {
    try {
      startedAtMs = statSync(generationPath).mtimeMs;
    } catch {
      return { free: false, holder: null, vanished: true };
    }
  }
  const ageMs = Date.now() - startedAtMs;
  const holderGone =
    ageMs >= graceMs && (!holder || !processIsAlive(holder.pid));
  const stale = staleMs !== undefined && ageMs >= staleMs;
  return { free: holderGone || stale, holder };
}

export function acquireDirectoryLock({
  lockPath,
  timeoutMs,
  graceMs,
  staleMs,
  retryMs = 100,
  timeoutMessage = `Timed out waiting for the lock at ${lockPath}`,
  onWait,
}) {
  mkdirSync(lockPath, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  while (Date.now() < deadline) {
    const existing = generations(lockPath);
    const newest = existing.at(-1);
    if (newest !== undefined) {
      const verdict = judge(lockPath, newest, { graceMs, staleMs });
      if (verdict.vanished) continue;
      if (!verdict.free) {
        if (!waited) {
          waited = true;
          onWait?.(verdict.holder);
        }
        sleep(retryMs);
        continue;
      }
    }
    const mine = (newest ?? 0) + 1;
    const generationPath = join(lockPath, String(mine));
    try {
      mkdirSync(generationPath, { mode: 0o700 });
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
    try {
      writeFileSync(
        join(generationPath, 'holder.json'),
        `${JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      );
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'EEXIST') continue;
      throw error;
    }
    const release = () => {
      try {
        writeFileSync(join(generationPath, RELEASED), '', { flag: 'wx' });
      } catch {}
    };
    if (generations(lockPath).some((n) => n > mine)) {
      release();
      continue;
    }
    for (const n of generations(lockPath)) {
      if (n < mine)
        rmSync(join(lockPath, String(n)), { recursive: true, force: true });
    }
    process.once('exit', release);
    return {
      waited,
      release() {
        process.removeListener('exit', release);
        release();
      },
    };
  }
  throw new Error(timeoutMessage);
}
