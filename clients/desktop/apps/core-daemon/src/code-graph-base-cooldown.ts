import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CODE_GRAPH_EXTRACTOR_VERSION,
  CODE_GRAPH_SCHEMA_VERSION,
} from '@canopy/code-graph/types/code-graph';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';

const FIRST_COOLDOWN_MS = 15 * 60 * 1_000;
const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
const DISRUPTION_POLL_MS = 5_000;
const DISRUPTION_GAP_MS = 30_000;
const CLOCK_STEP_MS = 1_000;

export type CodeGraphBaseFailureReason = 'failed' | 'timed_out';

interface CodeGraphBaseAttempt {
  variantDir: string;
  gitHead: string;
  timeoutMs: number;
}

interface CooldownRecord {
  gitHead: string;
  schemaVersion: number;
  extractorVersion: number;
  reason: CodeGraphBaseFailureReason;
  timeoutMs: number;
  failures: number;
  failedAt: number;
}

interface HeldCooldown {
  record: CooldownRecord;
  failedAtMonotonic: number | null;
}

const cooldowns = new Map<string, HeldCooldown>();

function cooldownPath(variantDir: string): string {
  return path.join(variantDir, 'build-cooldown.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseCooldown(value: unknown): CooldownRecord | null {
  if (
    !isRecord(value) ||
    typeof value.gitHead !== 'string' ||
    typeof value.schemaVersion !== 'number' ||
    typeof value.extractorVersion !== 'number' ||
    (value.reason !== 'failed' && value.reason !== 'timed_out') ||
    typeof value.timeoutMs !== 'number' ||
    typeof value.failures !== 'number' ||
    value.failures < 1 ||
    typeof value.failedAt !== 'number'
  )
    return null;
  return {
    gitHead: value.gitHead,
    schemaVersion: value.schemaVersion,
    extractorVersion: value.extractorVersion,
    reason: value.reason,
    timeoutMs: value.timeoutMs,
    failures: value.failures,
    failedAt: value.failedAt,
  };
}

async function readCooldown(variantDir: string): Promise<HeldCooldown | null> {
  let held = cooldowns.get(variantDir) ?? null;
  if (held === null) {
    try {
      const record = parseCooldown(
        JSON.parse(await readFile(cooldownPath(variantDir), 'utf8')),
      );
      held = record && { record, failedAtMonotonic: null };
    } catch {
      return null;
    }
  }
  return held !== null &&
    held.record.schemaVersion === CODE_GRAPH_SCHEMA_VERSION &&
    held.record.extractorVersion === CODE_GRAPH_EXTRACTOR_VERSION
    ? held
    : null;
}

export async function codeGraphBaseCooldownReason(
  attempt: CodeGraphBaseAttempt,
): Promise<CodeGraphBaseFailureReason | null> {
  const held = await readCooldown(attempt.variantDir);
  if (held === null) return null;
  const { record, failedAtMonotonic } = held;
  if (record.gitHead !== attempt.gitHead) return null;
  if (record.reason === 'timed_out' && attempt.timeoutMs > record.timeoutMs)
    return null;
  const wallMs = Date.now() - record.failedAt;
  if (wallMs < 0) return null;
  const elapsedMs =
    failedAtMonotonic === null
      ? wallMs
      : Math.max(wallMs, performance.now() - failedAtMonotonic);
  const cooldownMs = Math.min(
    MAX_COOLDOWN_MS,
    FIRST_COOLDOWN_MS * 2 ** (record.failures - 1),
  );
  return elapsedMs < cooldownMs ? record.reason : null;
}

export async function recordCodeGraphBaseFailure(
  attempt: CodeGraphBaseAttempt,
  reason: CodeGraphBaseFailureReason,
): Promise<void> {
  const previous = await readCooldown(attempt.variantDir);
  const record: CooldownRecord = {
    gitHead: attempt.gitHead,
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
    extractorVersion: CODE_GRAPH_EXTRACTOR_VERSION,
    reason,
    timeoutMs: attempt.timeoutMs,
    failures: (previous?.record.failures ?? 0) + 1,
    failedAt: Date.now(),
  };
  cooldowns.set(attempt.variantDir, {
    record,
    failedAtMonotonic: performance.now(),
  });
  const target = cooldownPath(attempt.variantDir);
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, JSON.stringify(record));
    await renameWithRetry(staged, target);
  } catch {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

export async function clearCodeGraphBaseCooldown(
  variantDir: string,
): Promise<void> {
  cooldowns.delete(variantDir);
  await rm(cooldownPath(variantDir), { force: true }).catch(() => undefined);
}

export function forgetCodeGraphBaseCooldowns(shadowDir?: string): void {
  for (const variantDir of Array.from(cooldowns.keys()))
    if (
      shadowDir === undefined ||
      variantDir.startsWith(`${shadowDir}${path.sep}`)
    )
      cooldowns.delete(variantDir);
}

export function watchForSleepOrClockChange(): {
  seen(this: void): boolean;
  stop(this: void): void;
} {
  let wall = Date.now();
  let monotonic = performance.now();
  let disrupted = false;
  const observe = (): void => {
    const nextWall = Date.now();
    const nextMonotonic = performance.now();
    const wallStep = nextWall - wall;
    const monotonicStep = nextMonotonic - monotonic;
    wall = nextWall;
    monotonic = nextMonotonic;
    if (
      Math.abs(wallStep - monotonicStep) > CLOCK_STEP_MS ||
      monotonicStep > DISRUPTION_GAP_MS
    )
      disrupted = true;
  };
  const timer = setInterval(observe, DISRUPTION_POLL_MS);
  timer.unref?.();
  return {
    seen: () => {
      observe();
      return disrupted;
    },
    stop: () => clearInterval(timer),
  };
}
