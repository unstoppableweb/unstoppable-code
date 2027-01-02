import { appendFileSync, openSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export async function reportOwnedSetupFailure(
  context,
  error,
  { capture, close, record } = {},
) {
  for (const [phase, action] of [
    ['setup-capture', () => capture?.({ ...context, error })],
    ['setup-cleanup', () => close?.(context.electronApp, context.userDataDir)],
  ]) {
    try {
      await action();
    } catch (failure) {
      try {
        record?.(phase, {
          outcome: 'rejected',
          message: String(failure?.message ?? failure).slice(0, 2048),
        });
      } catch {}
    }
  }
  throw error;
}

export function captureFixtureCatalog(userDataDir, workspaceIds) {
  const files = [path.join(userDataDir, 'workspaces', 'index.json')];
  const boundedWorkspaceIds = [];
  for (
    let index = 0;
    index < workspaceIds.length && index < 16 && boundedWorkspaceIds.length < 8;
    index++
  ) {
    const id = workspaceIds[index];
    if (typeof id === 'string' && id.length <= 128 && /^[a-z0-9-]+$/i.test(id))
      boundedWorkspaceIds.push(id);
  }
  for (const id of boundedWorkspaceIds)
    for (const name of ['workspace.json', 'worktrees.json'])
      files.push(path.join(userDataDir, 'workspaces', id, name));
  const identity = (value) =>
    Object.fromEntries(
      ['id', 'kind', 'type', 'workspaceId', 'worktreeId'].flatMap((key) =>
        typeof value?.[key] === 'string'
          ? [[key, value[key].slice(0, 128)]]
          : [],
      ),
    );
  return {
    userDataDir,
    indexPath: files[0],
    files: files.map((file) => {
      let fd, byteEvidence;
      try {
        try {
          fd = openSync(file, 'r');
        } catch (error) {
          return {
            path: file,
            status: error?.code === 'ENOENT' ? 'absent' : 'read-error',
            identityTotalCount: 0,
            identityAvailableCount: 0,
            identityOmittedCount: 0,
          };
        }
        const buffer = Buffer.alloc(65537);
        let count;
        try {
          count = readSync(fd, buffer, 0, buffer.length, 0);
        } catch {
          return {
            path: file,
            status: 'read-error',
            identityTotalCount: 0,
            identityAvailableCount: 0,
            identityOmittedCount: 0,
          };
        }
        const body = buffer.subarray(0, count);
        byteEvidence = {
          sizeBytes: count,
          sha256: createHash('sha256').update(body).digest('hex'),
        };
        if (count > 65536)
          return {
            path: file,
            status: 'oversize',
            ...byteEvidence,
            identityTotalCount: 0,
            identityAvailableCount: 0,
            identityOmittedCount: 0,
            truncated: true,
          };
        let value;
        try {
          value = JSON.parse(body.toString('utf8'));
        } catch {
          return {
            path: file,
            status: 'parse-error',
            ...byteEvidence,
            identityTotalCount: 0,
            identityAvailableCount: 0,
            identityOmittedCount: 0,
          };
        }
        const invalidShape = () => ({
          path: file,
          status: 'invalid-shape',
          ...byteEvidence,
          identityTotalCount: 0,
          identityAvailableCount: 0,
          identityOmittedCount: 0,
        });
        if (!value || typeof value !== 'object' || Array.isArray(value))
          return invalidShape();
        let rows;
        if (Object.hasOwn(value, 'workspaces')) rows = value.workspaces;
        else if (Object.hasOwn(value, 'worktrees')) rows = value.worktrees;
        else rows = [value];
        if (!rows || typeof rows !== 'object') return invalidShape();
        let entries, identities;
        try {
          entries = Array.isArray(rows) ? rows : Object.values(rows);
          identities = entries.slice(0, 32).map(identity);
        } catch {
          return invalidShape();
        }
        return {
          path: file,
          status: 'success',
          ...byteEvidence,
          version:
            typeof value.version === 'number' ? value.version : undefined,
          identities,
          identityTotalCount: entries.length,
          identityAvailableCount: identities.length,
          identityOmittedCount: Math.max(0, entries.length - identities.length),
          truncated: entries.length > 32,
        };
      } catch {
        return {
          path: file,
          status: byteEvidence ? 'invalid-shape' : 'read-error',
          ...byteEvidence,
          identityTotalCount: 0,
          identityAvailableCount: 0,
          identityOmittedCount: 0,
        };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }),
  };
}

export function createBoundaryRecorder(file) {
  if (!file) return undefined;
  const start = process.hrtime.bigint();
  let count = 0,
    bytes = 0,
    stopped = false;
  const prepare = (stage, details = {}) => {
    if (stopped) return undefined;
    try {
      const line =
        JSON.stringify({
          stage,
          monotonicNs: process.hrtime.bigint().toString(),
          elapsedMs: Number(process.hrtime.bigint() - start) / 1e6,
          ...details,
        }) + '\n';
      return { line, bytes: Buffer.byteLength(line) };
    } catch {
      stopped = true;
      return undefined;
    }
  };
  const appendPrepared = (prepared) => {
    if (stopped || !prepared) return;
    try {
      let { line } = prepared;
      let lineBytes = prepared.bytes;
      if (count >= 255 || lineBytes > 16384 || bytes + lineBytes > 127 * 1024) {
        line =
          JSON.stringify({ stage: 'observer-truncated', records: count }) +
          '\n';
        lineBytes = Buffer.byteLength(line);
        stopped = true;
      }
      appendFileSync(file, line);
      bytes += lineBytes;
      count++;
    } catch {
      stopped = true;
    }
  };
  const record = (stage, details = {}) => {
    if (stopped) return;
    try {
      const prepared = prepare(stage, details);
      if (prepared) appendPrepared(prepared);
    } catch {
      stopped = true;
    }
  };
  record.prepare = prepare;
  record.appendPrepared = appendPrepared;
  record.observe = (stage, operation) =>
    observeBoundary(stage, operation, record);
  return record;
}

export function observeBoundary(stage, operation, record) {
  if (!record) return operation();
  const note = (details) => {
    try {
      record?.(stage, details);
    } catch {}
  };
  note({ outcome: 'entered' });
  try {
    const result = operation();
    if (result instanceof Promise)
      void result.then(
        () => note({ outcome: 'fulfilled' }),
        (error) =>
          note({
            outcome: 'rejected',
            message: boundaryErrorMessage(error),
            code: boundaryErrorCode(error),
          }),
      );
    else note({ outcome: 'fulfilled' });
    return result;
  } catch (error) {
    note({
      outcome: 'rejected',
      message: boundaryErrorMessage(error),
      code: boundaryErrorCode(error),
    });
    throw error;
  }
}

function boundaryErrorMessage(error) {
  try {
    return String(error?.message ?? error).slice(0, 2_048);
  } catch {
    return 'Unreadable diagnostic error';
  }
}

function boundaryErrorCode(error) {
  try {
    const code = error?.code;
    return code === undefined ? undefined : String(code).slice(0, 128);
  } catch {
    return undefined;
  }
}
