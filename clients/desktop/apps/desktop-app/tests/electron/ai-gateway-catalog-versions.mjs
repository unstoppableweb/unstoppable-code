import { existsSync, readFileSync } from 'node:fs';

const REPO_ROOT = new URL('../../../../', import.meta.url);

function readExportedInteger(relativePath, constantName) {
  const source = readFileSync(new URL(relativePath, REPO_ROOT), 'utf8');
  const match = new RegExp(
    `^export const ${constantName}\\s*=\\s*(\\d+)\\b`,
    'm',
  ).exec(source);
  if (!match) {
    throw new Error(`Could not read ${constantName} from ${relativePath}`);
  }
  return Number(match[1]);
}

const cacheSource =
  'packages/core-runtime/src/node/model-gateway-catalog/cache.ts';

export const AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION = readExportedInteger(
  existsSync(new URL(cacheSource, REPO_ROOT))
    ? cacheSource
    : 'packages/desktop-shared/src/node/ai-gateway-model-catalog/cache.ts',
  'AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION',
);

export const AI_GATEWAY_MODEL_CATALOG_VERSION = readExportedInteger(
  'packages/protocol/src/ai-gateway-models/index.ts',
  'AI_GATEWAY_MODEL_CATALOG_VERSION',
);
