/**
 * Deterministic content-hashing helpers for the curated plugin catalog.
 *
 * The admin services (curated skill/plugin CRUD) call these on every write
 * and persist the results on `CuratedSkill.contentHash`,
 * `CuratedPlugin.contentHash`, and per-file rows. The desktop sync engine
 * reads those stored hashes over the wire (`contentHash` fields on the
 * plugin-catalog protocol types) to detect changed skills/plugins without
 * re-downloading unchanged content.
 *
 * These formats are frozen contracts: changing any hashing algorithm here
 * invalidates every previously stored hash and forces a full desktop
 * re-sync. Do not change the input formats below without a coordinated
 * migration of stored hashes.
 */
import { createHash } from 'node:crypto';

/** Result of hashing a single file's content. */
export interface HashedFileContent {
  /** Lowercase hex sha256 digest of the UTF-8 bytes of `content`. */
  sha256: string;
  /** Byte length of `content` encoded as UTF-8 (`Buffer.byteLength(content, 'utf8')`). */
  size: number;
}

/**
 * Hashes a single file's textual content.
 *
 * Consumed by admin services when persisting per-file `sha256`/`size`
 * metadata for a curated skill, and as an input to
 * {@link computeSkillContentHash}.
 */
export function hashFileContent(content: string): HashedFileContent {
  return {
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    size: Buffer.byteLength(content, 'utf8'),
  };
}

/**
 * Computes a stable content hash for a skill from its file digests.
 *
 * Input is the set of `{ path, sha256 }` pairs for every file in the skill
 * (as produced by {@link hashFileContent} per file). Files are sorted
 * ascending by `path` (plain string sort) so the result is independent of
 * caller-supplied ordering, then hashed as the sha256 hex digest of the
 * concatenation of `${path}:${sha256}\n` per file, in sorted order.
 *
 * Written by admin services onto `CuratedSkill.contentHash`; consumed by the
 * desktop sync engine and as an input to {@link computePluginContentHash}.
 * Does not mutate the input array.
 */
export function computeSkillContentHash(
  files: ReadonlyArray<{ path: string; sha256: string }>,
): string {
  const sorted = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const hash = createHash('sha256');
  for (const file of sorted) {
    hash.update(`${file.path}:${file.sha256}\n`, 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Computes a stable content hash for a plugin from its own metadata plus its
 * member skills' content hashes.
 *
 * Input fields are combined into a canonical JSON object with a fixed key
 * order (`hashVersion`, `key`, `name`, `shortDescription`, `category`,
 * `version`, `authorName`, `authorUrl`, `logoUrl`, `docsUrl`,
 * `mcpServerKeys`, `skills`) so `JSON.stringify`'s
 * insertion-order serialization is reproducible: optional metadata fields
 * normalize to `?? null`, `mcpServerKeys` is sorted ascending
 * (plain string sort), and `skills` is sorted ascending by `key` and mapped
 * to `{ key, contentHash }` pairs. The result is the sha256 hex digest of
 * that JSON string.
 *
 * Every field here affects a materialized plugin: `category` becomes the Codex
 * manifest's projected category, while `authorName` and `docsUrl` become the
 * `author.name` / `homepage` fields of each generated per-plugin `plugin.json`,
 * which the desktop scanner prefers over marketplace-entry metadata. They are
 * therefore hash inputs — editing any of them must re-materialize the plugin.
 * (`authorName`/`docsUrl` were added to this input after the format was
 * first frozen, while the production catalog was still empty; any stored
 * hash predating that addition is stale and forces one re-sync.)
 *
 * Hash v2 includes authorUrl and logoUrl. The version discriminator also
 * invalidates v1 rows with null URLs once. Backfill stored rows before rollout.
 *
 * Written by admin services onto `CuratedPlugin.contentHash`; consumed by
 * the desktop sync engine. Sorting happens internally so callers cannot get
 * ordering wrong. Does not mutate the input arrays.
 */
export function computePluginContentHash(input: {
  key: string;
  name: string;
  shortDescription: string;
  /** Category projected into the generated Codex plugin manifest. */
  category: string;
  version: string | null;
  authorName: string | null;
  authorUrl: string | null;
  logoUrl: string | null;
  docsUrl: string | null;
  mcpServerKeys: ReadonlyArray<string>;
  skills: ReadonlyArray<{ key: string; contentHash: string }>;
}): string {
  const mcpServerKeys = [...input.mcpServerKeys].sort();
  const skills = [...input.skills]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((skill) => ({ key: skill.key, contentHash: skill.contentHash }));

  const canonical = {
    hashVersion: 2,
    key: input.key,
    name: input.name,
    shortDescription: input.shortDescription,
    category: input.category,
    version: input.version ?? null,
    authorName: input.authorName ?? null,
    authorUrl: input.authorUrl ?? null,
    logoUrl: input.logoUrl ?? null,
    docsUrl: input.docsUrl ?? null,
    mcpServerKeys,
    skills,
  };

  return createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}
