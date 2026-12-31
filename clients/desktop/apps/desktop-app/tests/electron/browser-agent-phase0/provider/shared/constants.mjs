import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(start) {
  let current = start;
  while (true) {
    const manifest = path.join(current, 'package.json');
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
        if (
          pkg.name === 'canopy' &&
          existsSync(path.join(current, 'pnpm-workspace.yaml'))
        )
          return current;
      } catch {}
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`No workspace root above ${start}`);
    current = parent;
  }
}

export const REPO_ROOT = findRepoRoot(SHARED_DIR);

export const PROBE_DIR = path.resolve(SHARED_DIR, '../..');

export const EXPECTED_PINS = Object.freeze({
  codexCli: '0.159.0',
  claudeCli: '2.1.284',
  claudeAgentSdk: '0.3.284',
});

export const DEFAULT_OUTPUT_ROOT = path.resolve(
  REPO_ROOT,
  '.playwright/browser-agent-phase0/provider',
);

export const DEFAULT_CHILD_DEADLINE_MS = 240_000;
export const KILL_GRACE_MS = 5_000;

export const EXIT = Object.freeze({
  ok: 0,
  crash: 1,
  requirementFailed: 2,
  preconditionFailed: 3,
});

export const CHILD_ENV = Object.freeze({
  manifest: 'BROWSER_AGENT_PROBE_MANIFEST',
  output: 'BROWSER_AGENT_PROBE_OUTPUT',
  deadlineMs: 'BROWSER_AGENT_PROBE_DEADLINE_MS',
});
