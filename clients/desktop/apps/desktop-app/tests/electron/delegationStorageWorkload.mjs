import path from 'node:path';
import { evaluateMainWithRetry } from '../performance/monitor.mjs';

export const TIMEOUT_SCALE = process.platform === 'win32' ? 3 : 1;
export const scaled = (ms) => ms * TIMEOUT_SCALE;

export const WORKLOAD = Object.freeze({
  workspaceId: 'demo-ts-pnpm-vite',
  worktreeId: 'demo-main',
  chatId: 'delegating-parent',
  stressTurns: 35,
  minTranscriptBytes: 45_000_000,
  maxTranscriptBytes: 60_000_000,
  maxConcurrent: 8,
});

export const turnMarker = (turn) => `STORAGE-TURN-${turn}`;
export const finalMarker = (slot) => `STORAGE-FINAL-${slot}`;

export function parentMessage(fixture, turn, slots) {
  return `[${fixture.parentMarker}] ${turnMarker(turn)} Delegate ${slots.length} independent background reviews.`;
}

export async function installTranscriptRewriteObserver(
  electronApp,
  transcriptPath,
) {
  return evaluateMainWithRetry(() =>
    electronApp.evaluate((_electron, requestedPath) => {
      globalThis.setImmediate?.(() => {});
      const { createRequire, syncBuiltinESMExports } =
        process.getBuiltinModule('node:module');
      const require = createRequire(`${process.cwd()}/package.json`);
      const fsPromises = require('node:fs/promises');
      const path = require('node:path');
      const target = path.resolve(requestedPath);
      const existing = globalThis.__CANOPY_E2E_TRANSCRIPT_REWRITE_OBSERVER__;
      if (existing && existing.transcriptPath === target && !existing.stopped) {
        return existing.read();
      }
      if (existing && existing.transcriptPath !== target && !existing.stopped) {
        throw new Error(
          'A transcript rewrite observer is already installed for another path',
        );
      }

      const directory = path.dirname(target);
      const chatId = path.basename(target, '.jsonl');
      const copyFileDestinations = new Set();
      const events = [];
      const otherRenames = Object.create(null);
      const original = {
        rename: fsPromises.rename,
        copyFile: fsPromises.copyFile,
      };
      let activeOperations = 0;
      let stopped = false;
      let finalRead;

      const normalizedPath = (value) => {
        if (typeof value === 'string') return path.resolve(value);
        if (value instanceof URL) return path.resolve(value.pathname);
        return null;
      };
      const isWithinTargetDirectory = (value) => {
        const resolved = normalizedPath(value);
        return Boolean(
          resolved &&
          (resolved === directory ||
            resolved.startsWith(`${directory}${path.sep}`)),
        );
      };
      const rewriteTemp = (value) => {
        const resolved = normalizedPath(value);
        if (!resolved || path.dirname(resolved) !== directory) return false;
        const basename = path.basename(resolved);
        return (
          basename.startsWith(`${chatId}.`) && basename.endsWith('.rewrite.tmp')
        );
      };
      const renameClass = (value) => {
        const resolved = normalizedPath(value);
        if (!resolved) return 'other-transcript-file';
        const basename = path.basename(resolved);
        if (resolved === target) return 'target-jsonl';
        if (basename === `${chatId}.index.json`) return 'target-index';
        if (basename === `${chatId}.turns.json`) return 'target-turns';
        if (basename === `${chatId}.active.json`) return 'target-active';
        if (resolved === path.join(directory, 'message-index', chatId)) {
          return 'target-message-index';
        }
        return 'other-transcript-file';
      };
      const addRename = (destination) => {
        if (!isWithinTargetDirectory(destination)) return;
        const key = renameClass(destination);
        otherRenames[key] = (otherRenames[key] ?? 0) + 1;
      };
      const read = () =>
        finalRead ?? {
          transcriptPath: target,
          targetReplacements: events.length,
          replacementBytes: events.reduce(
            (total, event) => total + (event.bytes ?? 0),
            0,
          ),
          events: events.map((event) => ({ ...event })),
          otherRenames: { ...otherRenames },
          activeOperations,
        };
      const runTracked = async (tracked, work) => {
        if (tracked) activeOperations += 1;
        try {
          return await work();
        } finally {
          if (tracked) activeOperations -= 1;
        }
      };

      fsPromises.rename = async (from, to, ...args) => {
        const source = normalizedPath(from);
        const destination = normalizedPath(to);
        const tracked =
          isWithinTargetDirectory(from) || isWithinTargetDirectory(to);
        return runTracked(tracked, async () => {
          let bytes = null;
          const replacesTarget = destination === target;
          if (replacesTarget) {
            try {
              bytes = (await fsPromises.stat(from)).size;
            } catch {
              bytes = null;
            }
          }
          const result = await original.rename(from, to, ...args);
          addRename(to);
          if (replacesTarget) {
            events.push({
              seq: events.length + 1,
              at: Date.now(),
              kind: copyFileDestinations.has(source) ? 'prefix-clone' : 'full',
              bytes,
              from: path.basename(source ?? String(from)),
            });
            copyFileDestinations.delete(source);
          }
          return result;
        });
      };
      fsPromises.copyFile = async (source, destination, ...args) => {
        const tracked =
          isWithinTargetDirectory(source) ||
          isWithinTargetDirectory(destination);
        return runTracked(tracked, async () => {
          const result = await original.copyFile(source, destination, ...args);
          if (rewriteTemp(destination)) {
            copyFileDestinations.add(normalizedPath(destination));
          }
          return result;
        });
      };
      syncBuiltinESMExports();

      const observer = {
        transcriptPath: target,
        read,
        stop() {
          if (!stopped) {
            Object.assign(fsPromises, original);
            syncBuiltinESMExports();
            stopped = true;
            finalRead = read();
          }
          return {
            ...finalRead,
            events: finalRead.events.map((event) => ({ ...event })),
          };
        },
        get stopped() {
          return stopped;
        },
      };
      globalThis.__CANOPY_E2E_TRANSCRIPT_REWRITE_OBSERVER__ = observer;
      return observer.read();
    }, transcriptPath),
  );
}

export async function readTranscriptRewriteObserver(electronApp) {
  return evaluateMainWithRetry(() =>
    electronApp.evaluate(() => {
      globalThis.setImmediate?.(() => {});
      const observer = globalThis.__CANOPY_E2E_TRANSCRIPT_REWRITE_OBSERVER__;
      if (!observer) {
        throw new Error('Transcript rewrite observer is not installed');
      }
      return observer.read();
    }),
  );
}

export async function stopTranscriptRewriteObserver(electronApp) {
  return evaluateMainWithRetry(() =>
    electronApp.evaluate(() => {
      globalThis.setImmediate?.(() => {});
      const observer = globalThis.__CANOPY_E2E_TRANSCRIPT_REWRITE_OBSERVER__;
      if (!observer) {
        throw new Error('Transcript rewrite observer is not installed');
      }
      return observer.stop();
    }),
  );
}

export async function resetWorkCounters(electronApp) {
  const result = await evaluateMainWithRetry(() =>
    electronApp.evaluate(() => {
      globalThis.setImmediate?.(() => {});
      const query = globalThis.__CANOPY_WORK_COUNTERS__;
      if (!query) {
        throw new Error(
          'Work counters are unavailable; this is not an E2E Electron build',
        );
      }
      return query.reset({
        estimateIpcBytes: true,
        estimateDelegationBytes: true,
      });
    }),
  );
  if (!result) {
    throw new Error(
      'Work counters are unavailable; this is not an E2E Electron build',
    );
  }
  return result;
}

export async function snapshotWorkCounters(electronApp) {
  const result = await evaluateMainWithRetry(() =>
    electronApp.evaluate(() => {
      globalThis.setImmediate?.(() => {});
      const query = globalThis.__CANOPY_WORK_COUNTERS__;
      if (!query) {
        throw new Error(
          'Work counters are unavailable; this is not an E2E Electron build',
        );
      }
      return query.snapshot();
    }),
  );
  if (!result) {
    throw new Error(
      'Work counters are unavailable; this is not an E2E Electron build',
    );
  }
  return result;
}

export async function withTimeout(label, ms, work) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
