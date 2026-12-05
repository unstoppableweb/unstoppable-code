/**
 * Recognises another app copy's curated plugin marketplace (CAN-9086).
 *
 * Every app copy of one brand (stable, Internal, a legacy data folder)
 * materializes its curated marketplace under its own data folder as
 * `<dataDir>/curated-plugins/marketplace`, and every copy names it the same
 * way in Claude Code (`${BRAND.internalName}-curated`). Claude Code keeps one
 * shared registry, so only one copy's root can hold that name. A registration
 * that points at a sibling copy's root is still the curated marketplace, not
 * a user-added external one.
 *
 * Marketplace names are author-controlled, so the name alone proves nothing.
 * A root counts as a curated copy only when all of these hold:
 *  - it is an absolute path other than this app's own curated root;
 *  - it has the sync engine's layout: the folder is `marketplace` inside a
 *    `curated-plugins` folder;
 *  - its Claude manifest parses, carries the curated name, and has the shape
 *    the sync engine generates (`owner.name`, `metadata.description`, a
 *    `plugins` array).
 * Anything else, including an unreadable manifest, is not a curated copy.
 */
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
