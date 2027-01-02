import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const MODEL_REGISTRY_ENV_KEYS = Object.freeze([
  'CLAUDE_MODELS',
  'CODEX_MODELS',
  'OLLAMA_MODELS',
  'MODEL_ALIASES',
  'MODEL_CATALOG',
  'MODEL_HARNESS_ASSIGNMENTS',
  'MODEL_THINKING_LEVELS',
]);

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

export function modelRegistryEnvNames() {
  return brandEnvironmentPrefixes().flatMap((prefix) =>
    MODEL_REGISTRY_ENV_KEYS.map((key) => `${prefix}_${key}`),
  );
}

export function removeModelRegistryEnv(env) {
  for (const name of modelRegistryEnvNames()) delete env[name];
}
