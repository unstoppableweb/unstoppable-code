import { createHash } from 'node:crypto';

export interface HashedFileContent {
  sha256: string;
  size: number;
}

export function hashFileContent(content: string): HashedFileContent {
  return {
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    size: Buffer.byteLength(content, 'utf8'),
  };
}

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

export function computePluginContentHash(input: {
  key: string;
  name: string;
  shortDescription: string;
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
