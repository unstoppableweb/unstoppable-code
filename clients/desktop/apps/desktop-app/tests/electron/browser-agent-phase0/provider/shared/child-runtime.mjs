import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CHILD_ENV, EXIT } from './constants.mjs';
import { attachLayoutHelpers, isInside } from './synthetic-root.mjs';

export function loadChildContext(expectedProvider) {
  const manifestPath = process.env[CHILD_ENV.manifest];
  const outputDir = process.env[CHILD_ENV.output];
  const deadlineMs = Number(process.env[CHILD_ENV.deadlineMs] ?? '0');
  if (!manifestPath || !outputDir || !(deadlineMs > 0))
    throw new Error(
      'Run through provider-probe.mjs; manifest, output and deadline are required.',
    );
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.provider !== expectedProvider)
    throw new Error(
      `Manifest is for ${manifest.provider}, not ${expectedProvider}`,
    );
  const layout = attachLayoutHelpers(manifest.layout);
  const problems = [];
  if (process.env.HOME !== layout.home) problems.push('HOME');
  if (process.env.CODEX_HOME !== layout.codexHome) problems.push('CODEX_HOME');
  if (process.env.CLAUDE_CONFIG_DIR !== layout.claudeConfigDir)
    problems.push('CLAUDE_CONFIG_DIR');
  if (!isInside(layout.root, process.env.TMPDIR ?? '')) problems.push('TMPDIR');
  if (problems.length)
    throw new Error(
      `Child environment is not synthetic: ${problems.join(', ')}`,
    );
  return {
    manifest,
    layout,
    outputDir,
    deadlineMs,
    canaries: manifest.canaries,
  };
}

export function armChildDeadline(deadlineMs, onTimeout, graceMs = 10_000) {
  const timer = setTimeout(
    () => {
      const hard = setTimeout(() => process.exit(EXIT.crash), graceMs);
      hard.unref();
      Promise.resolve()
        .then(onTimeout)
        .catch(() => {})
        .finally(() => process.exit(EXIT.crash));
    },
    Math.max(1_000, deadlineMs - 15_000),
  );
  timer.unref();
  return () => clearTimeout(timer);
}

export async function writeArtifact(outputDir, name, value) {
  if (!/^[a-z0-9][a-z0-9._-]{0,80}\.json$/.test(name))
    throw new Error(`Invalid artifact name ${name}`);
  await mkdir(outputDir, { recursive: true });
  const file = path.join(outputDir, name);
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

export function activeResourceSummary() {
  const counts = {};
  for (const kind of process.getActiveResourcesInfo())
    counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}

export function buildReport(fields) {
  return {
    schema: 'browser-agent-phase0-provider-report/v1',
    finishedAt: new Date().toISOString(),
    ...fields,
    activeResourcesAtExit: activeResourceSummary(),
  };
}
