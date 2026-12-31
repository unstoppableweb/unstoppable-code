import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

const CURATED_ROOT_PARENT = 'curated-plugins';
const CURATED_ROOT_NAME = 'marketplace';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readClaudeManifest(root: string): Promise<unknown> {
  try {
    const text = await readFile(
      path.join(root, '.claude-plugin', 'marketplace.json'),
      'utf8',
    );
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function isCuratedMarketplaceCopyRoot(
  root: string | null | undefined,
  curated: { marketplaceName: string; ownRoot: string },
): Promise<boolean> {
  if (!root || !path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  if (resolved === path.resolve(curated.ownRoot)) return false;
  if (
    path.basename(resolved) !== CURATED_ROOT_NAME ||
    path.basename(path.dirname(resolved)) !== CURATED_ROOT_PARENT
  )
    return false;
  const manifest = await readClaudeManifest(resolved);
  return (
    isRecord(manifest) &&
    manifest.name === curated.marketplaceName &&
    Array.isArray(manifest.plugins) &&
    isRecord(manifest.owner) &&
    typeof manifest.owner.name === 'string' &&
    isRecord(manifest.metadata) &&
    typeof manifest.metadata.description === 'string'
  );
}
