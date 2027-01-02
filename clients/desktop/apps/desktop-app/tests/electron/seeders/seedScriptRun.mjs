import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedScriptRun(options) {
  const {
    userDataDir,
    workspaceId,
    worktreeId,
    script: scriptOverrides = {},
    invocation = 'manual-lifecycle',
    status = 'running',
    runId = 'seeded-script-run-1',
    startedAt = '2026-04-10T12:00:00.000Z',
    updatedAt,
    completedAt,
    exitCode,
    timedOut = false,
    durationMs = 0,
    outputLines,
    devServerUrl = 'http://localhost:3000/',
  } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedScriptRun requires userDataDir');
  }
  if (!workspaceId) {
    throw new Error('seedScriptRun requires workspaceId');
  }
  if (!worktreeId) {
    throw new Error('seedScriptRun requires worktreeId');
  }

  const scriptKey = scriptOverrides.scriptKey ?? 'launch:project';

  const script = {
    scriptKey,
    scriptName: 'launch',
    label: 'Dev Server',
    command: 'npm run dev',
    lifecycle: 'launch',
    target: 'project',
    devServerPattern: 'https?://[^\\s]+',
    ...scriptOverrides,
  };

  const isTerminal = status !== 'running';
  const resolvedExitCode =
    exitCode !== undefined
      ? exitCode
      : status === 'success'
        ? 0
        : status === 'failed'
          ? 1
          : null;
  const resolvedCompletedAt = isTerminal
    ? (completedAt ?? '2026-04-10T12:01:30.000Z')
    : completedAt;
  const resolvedUpdatedAt = updatedAt ?? resolvedCompletedAt ?? startedAt;

  const meta = {
    version: 1,
    runId,
    script,
    invocation,
    status,
    startedAt,
    updatedAt: resolvedUpdatedAt,
    ...(resolvedCompletedAt ? { completedAt: resolvedCompletedAt } : {}),
    exitCode: resolvedExitCode,
    timedOut,
    durationMs,
  };

  const lines = outputLines ?? [
    '> dev',
    '> npm run dev',
    '',
    'VITE ready in 312 ms',
    `  ➜  Local:   ${devServerUrl}`,
    '  ➜  press h + enter to show help',
  ];

  const dirPath = path.join(
    userDataDir,
    'workspaces',
    workspaceId,
    'script-runs',
    worktreeId,
  );
  const stem = buildScriptRunFileStem(scriptKey);
  const metaPath = path.join(dirPath, `${stem}.json`);
  const logPath = path.join(dirPath, `${stem}.log`);

  writeJson(metaPath, meta);

  mkdirSync(path.dirname(logPath), { recursive: true });
  writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');

  return { dirPath, metaPath, logPath, meta, lines };
}

function buildScriptRunFileStem(scriptKey) {
  const prefix = scriptKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const digest = createHash('sha256')
    .update(scriptKey)
    .digest('hex')
    .slice(0, 12);
  return `${prefix || 'script'}__${digest}`;
}
