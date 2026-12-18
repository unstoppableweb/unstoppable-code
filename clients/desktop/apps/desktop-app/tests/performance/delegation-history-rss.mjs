import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const READ_TIMEOUT_MS = 1_000;

export function assertDelegationHistoryRssPlatformSupported(
  platform = process.platform,
) {
  if (platform !== 'darwin' && platform !== 'linux')
    throw new Error(
      'Delegation history OS RSS sampling requires macOS or Linux',
    );
}

async function readProcessRss(pid, signal) {
  if (process.platform === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, {
      encoding: 'utf8',
      signal,
    });
    const readKib = (field) => {
      const match = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(status);
      return match ? Number(match[1]) : undefined;
    };
    return { rssKib: readKib('VmRSS'), peakKib: readKib('VmHWM') };
  }
  const { stdout } = await execFileAsync(
    '/bin/ps',
    ['-o', 'rss=', '-p', String(pid)],
    { signal, timeout: READ_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  return { rssKib: Number(stdout.trim()) };
}

/** Poll the supervised Electron PID without sending work to Electron main. */
export function startDelegationHistoryRssSampler(
  pid,
  {
    now = () => performance.now(),
    intervalMs = 100,
    readRss = readProcessRss,
  } = {},
) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(`Invalid Electron main PID for startup RSS: ${pid}`);
  assertDelegationHistoryRssPlatformSupported();
  const controller = new AbortController();
  const finalController = new AbortController();
  const samples = [];
  const samplerStartedAt = now();
  let lastError;
  let finalRead;
  async function sample(signal) {
    try {
      signal.throwIfAborted();
      const startedAtMs = now();
      const reading = await readRss(
        pid,
        AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
      );
      const atMs = now();
      if (signal.aborted) return;
      if (reading.rssKib > 0 && Number.isFinite(reading.rssKib)) {
        return { startedAtMs, atMs, ...reading };
      }
      lastError = 'OS returned no positive RSS';
    } catch (error) {
      if (!signal.aborted) lastError = String(error);
    }
    return undefined;
  }
  const loop = (async () => {
    while (!controller.signal.aborted) {
      const startedAt = now();
      const reading = await sample(controller.signal);
      if (reading) samples.push(reading);
      await delay(Math.max(0, intervalMs - (now() - startedAt)), undefined, {
        signal: controller.signal,
      }).catch((error) => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  })();
  // Cleanup can be the first observer if launch or shell setup fails.
  void loop.catch(() => {});
  return {
    async stop({ finalSample = false, signal } = {}) {
      controller.abort();
      if (!finalSample) finalController.abort();
      await loop;
      if (finalSample) {
        const finalSignal = signal
          ? AbortSignal.any([signal, finalController.signal])
          : finalController.signal;
        finalRead ??= sample(finalSignal);
      }
      return {
        pid,
        samplerStartedAt,
        finalSample: await finalRead,
        samples,
        lastError,
      };
    },
  };
}

export function summarizeDelegationHistoryRss(
  capture,
  { repairStartedAtMs, repairEndedAtMs, observedAt },
) {
  const { pid, samplerStartedAt, finalSample, samples, lastError } = capture;
  // A periodic read can span the producer's repair boundaries. Its full
  // interval must fit inside the window to establish in-repair coverage.
  const throughRepair = samples.filter(({ atMs }) => atMs <= repairEndedAtMs);
  if (
    samplerStartedAt > repairStartedAtMs ||
    !throughRepair.some(({ atMs }) => atMs <= repairStartedAtMs) ||
    !throughRepair.some(
      ({ startedAtMs }) =>
        Number.isFinite(startedAtMs) && startedAtMs >= repairStartedAtMs,
    )
  ) {
    const intervals = samples.map(({ startedAtMs, atMs }) => [
      startedAtMs,
      atMs,
    ]);
    throw new Error(
      `Electron main PID ${pid} RSS did not cover startup repair [${repairStartedAtMs}, ${repairEndedAtMs}] ms. ` +
        `Sampler started at ${samplerStartedAt} ms, periodic sample intervals [startedAtMs, atMs]: ${JSON.stringify(intervals)}, last read error: ${lastError ?? 'none'}`,
    );
  }
  if (
    !Number.isFinite(finalSample?.startedAtMs) ||
    !Number.isFinite(finalSample.atMs) ||
    finalSample.atMs < Math.max(repairEndedAtMs, observedAt) ||
    !Number.isFinite(finalSample.rssKib) ||
    finalSample.rssKib <= 0
  )
    throw new Error(
      `Final OS RSS sample missing or invalid for Electron main PID ${pid} after startup repair [${repairStartedAtMs}, ${repairEndedAtMs}] ms: ${lastError ?? 'read interrupted or invalid'}`,
    );
  let maxSampledKib = 0;
  let peakKib = finalSample.peakKib;
  for (const sample of throughRepair) {
    maxSampledKib = Math.max(maxSampledKib, sample.rssKib);
    if (Number.isFinite(sample.peakKib))
      peakKib = Math.max(peakKib ?? 0, sample.peakKib);
  }
  return {
    pid,
    samplerStartedAt,
    finalSample,
    samples: throughRepair,
    maxSampledKib,
    peakKib,
  };
}
