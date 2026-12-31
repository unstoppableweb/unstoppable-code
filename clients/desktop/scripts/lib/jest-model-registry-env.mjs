import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The app hands its live model registry to the shells it starts, under every
// brand prefix (CAN-8239). Execution-engine modules read it back when they
// load (`hydrateModelRegistryFromEnv`), so a Jest run started from one of
// those shells resolved models through the host's aliases and catalog
// instead of the ones its tests set up. Jest's globalSetup removes these
// variables before any worker forks; a test that exercises the hydration
// sets them itself.

const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

/**
 * The environment names the model registry hydration reads, without their
 * brand prefix. This is a hand-kept copy of the `ModelRegistryKey` union in
 * packages/execution-engine/src/builtin-actions/_lib/model-registry.ts, which
 * is a type with no runtime value a Jest globalSetup could import. A key added
 * there must be added here too, or a run from the app's shells sees it again.
 * Matching names by pattern instead would also remove unrelated variables
 * such as the brand's MODEL_CONFIG.
 */
const MODEL_REGISTRY_ENV_KEYS = Object.freeze([
  'CLAUDE_MODELS',
  'CODEX_MODELS',
  'OLLAMA_MODELS',
  'MODEL_ALIASES',
  'MODEL_CATALOG',
  'MODEL_HARNESS_ASSIGNMENTS',
  'MODEL_THINKING_LEVELS',
]);

/** Every environment prefix any brand in `brands/` declares. */
function brandEnvironmentPrefixes() {
  const brandsDir = join(REPOSITORY_ROOT, 'brands');
  const prefixes = new Set();
  for (const entry of readdirSync(brandsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(brandsDir, entry.name, 'brand.json');
    if (!existsSync(file)) continue;
    const declared = JSON.parse(readFileSync(file, 'utf8')).environment
      ?.prefixes;
    if (!Array.isArray(declared)) continue;
    for (const prefix of declared) {
      if (typeof prefix === 'string' && prefix) prefixes.add(prefix);
    }
  }
  if (prefixes.size === 0) {
    throw new Error(`No brand environment prefixes found in ${brandsDir}`);
  }
  return [...prefixes].sort();
}

/** The full environment names, one per brand prefix and registry key. */
export function modelRegistryEnvNames() {
  return brandEnvironmentPrefixes().flatMap((prefix) =>
    MODEL_REGISTRY_ENV_KEYS.map((key) => `${prefix}_${key}`),
  );
}

/** Deletes the model registry variables from `env`. */
export function removeModelRegistryEnv(env) {
  for (const name of modelRegistryEnvNames()) delete env[name];
}
