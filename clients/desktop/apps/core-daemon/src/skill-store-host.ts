import * as path from 'node:path';
import { readFileSync } from 'node:fs';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  configureSkillStoreHost,
  type SkillStoreGitHubTreeEntry,
  type SkillStoreHostPorts,
} from '@canopy/core-runtime/node/catalog/skill-store/host';
import * as atomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import { parseGitHubSource } from '@canopy/execution-engine/plugin-refs';
import {
  parseFrontmatter,
  parseFrontmatterAndBody,
} from '@canopy/plugin-interop/frontmatter';
import {
  getCustomSkillNameValidationError,
  getSkillFilePathValidationError,
} from '@canopy/desktop-shared/skill-name';
import type { AvailableSkill } from '@canopy/protocol/skills';
import {
  createAllowlistedHttpsClient,
  type AllowlistedHttpsClient,
} from './allowlisted-https';
import { createDaemonEgressPolicy } from './egress-policy';

/*
 * CAN-9911 B' PR3a: core-daemon's binding of the `<data>/skills` write core's
 * store ports. INERT: daemon.ts does not import it, so a running daemon binds
 * nothing and Electron main stays the store's only writer. The service ports
 * (receipts, resource context, shared-item ledger, cloud reads) stay unbound,
 * and the core throws before it uses one. GitHub reads use the allowlisted
 * client under `skill.discover` (off in local-only and self-host builds, as
 * main's tree reads are); it sends no credentials, so the token is null.
 */

const SKILL_FILE_MAX_BYTES = 16 * 1024 * 1024;
const GITHUB_TREE_MAX_BYTES = 8 * 1024 * 1024;

export interface DaemonSkillStoreInputs {
  /** The data root whose `skills` folder the core writes. */
  readonly dataRoot: string;
  /** The bundled skills `build:core-daemon` staged beside the daemon. */
  readonly bundledSkillsDir: string;
  readonly brand: {
    readonly internalName: string;
    readonly displayName: string;
  };
  readonly logWarn: (message: string, context?: unknown) => void;
  /** Test seam: the public GitHub reads. */
  readonly github?: AllowlistedHttpsClient;
}

async function githubRead(
  github: AllowlistedHttpsClient,
  url: string,
  maxBytes: number,
): Promise<Buffer> {
  const reply = await github.get({ url, maxBytes });
  if (!reply.ok) throw new Error(`GitHub read refused: ${reply.reason}`);
  if (reply.status !== 200)
    throw new Error(`GitHub read failed with status ${reply.status}`);
  return reply.body;
}

function isTreeEntry(value: unknown): value is SkillStoreGitHubTreeEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'path' in value &&
    typeof value.path === 'string' &&
    'type' in value &&
    typeof value.type === 'string' &&
    'sha' in value &&
    typeof value.sha === 'string'
  );
}

/** The store ports only; `bindDaemonSkillStore` binds them. */
export function daemonSkillStorePorts(
  inputs: DaemonSkillStoreInputs,
): Partial<SkillStoreHostPorts> {
  const github =
    inputs.github ??
    createAllowlistedHttpsClient({
      policy: createDaemonEgressPolicy(),
      callId: 'skill.discover',
      allowedHosts: ['api.github.com', 'raw.githubusercontent.com'],
      userAgent: 'canopy-skills',
      timeoutMs: 30_000, // the client's cap; main allows 15 s per hop
    });

  const fetchGitHubTree: SkillStoreHostPorts['fetchGitHubTree'] = async (
    owner,
    repo,
    _token,
    branch,
  ) => {
    let lastError: unknown = null;
    for (const candidate of branch ? [branch] : ['main', 'master']) {
      try {
        // As main: a branch may hold `/`, so only the owner and repo are encoded.
        const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${candidate}?recursive=1`;
        const body = await githubRead(github, url, GITHUB_TREE_MAX_BYTES);
        const data: unknown = JSON.parse(body.toString('utf8'));
        if (
          typeof data !== 'object' ||
          data === null ||
          !('tree' in data) ||
          !Array.isArray(data.tree) ||
          !('sha' in data) ||
          typeof data.sha !== 'string' ||
          ('truncated' in data && data.truncated === true)
        )
          throw new Error(`Invalid or truncated tree: ${owner}/${repo}`);
        const entries: unknown[] = data.tree;
        return {
          tree: entries.filter(isTreeEntry),
          resolvedBranch: candidate,
          treeSha: data.sha,
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Could not fetch tree for ${owner}/${repo}`);
  };

  return {
    dataDir: () => inputs.dataRoot,
    platform: () => hostPlatformOperatingSystem(),
    brand: () => inputs.brand,
    bundledSkillsDir: () => inputs.bundledSkillsDir,
    bundledSkillDir: (name) => path.join(inputs.bundledSkillsDir, name),
    logWarn: (message, context) => inputs.logWarn(message, context),
    writeFileAtomically: (target, data, options) =>
      atomicFile.writeFileAtomically(target, data, options),
    writeFileAtomicallySync: (target, data, options) =>
      atomicFile.writeFileAtomicallySync(target, data, options),
    syncDirectory: (directory) => atomicFile.syncDirectory(directory),
    syncTreeDurably: (root) => atomicFile.syncTreeDurably(root),
    // Headers are dropped: the allowlisted client carries no credentials.
    httpsGetBuffer: (url) => githubRead(github, url, SKILL_FILE_MAX_BYTES),
    parseFrontmatter: (content) => parseFrontmatter(content),
    parseFrontmatterAndBody: (raw) => parseFrontmatterAndBody(raw),
    safeReadText: (filePath) => {
      try {
        return readFileSync(filePath, 'utf-8');
      } catch {
        return null;
      }
    },
    parseGitHubSource: (input) => parseGitHubSource(input),
    getCustomSkillNameValidationError: (name) =>
      getCustomSkillNameValidationError(name),
    getSkillFilePathValidationError: (filePath) =>
      getSkillFilePathValidationError(filePath),
    getGitHubToken: () => Promise.resolve(null),
    fetchGitHubTree,
    // Main's discovery over the same tree: every SKILL.md's name and
    // description, first name wins, internal skills left out.
    discoverSkillsFromGitHub: async (owner, repo, branch, subPath) => {
      const { tree, resolvedBranch } = await fetchGitHubTree(
        owner,
        repo,
        null,
        branch,
      );
      const hasMarketplace = tree.some(
        (entry) =>
          entry.type === 'blob' &&
          /(^|\/)\.claude-plugin\/marketplace\.json$/.test(entry.path),
      );
      const skills: AvailableSkill[] = [];
      const seen = new Set<string>();
      for (const entry of tree) {
        if (entry.type !== 'blob' || !/(^|\/)SKILL\.md$/.test(entry.path))
          continue;
        if (subPath && !entry.path.startsWith(`${subPath}/`)) continue;
        try {
          const raw = await githubRead(
            github,
            `https://raw.githubusercontent.com/${owner}/${repo}/${resolvedBranch}/${entry.path}`,
            SKILL_FILE_MAX_BYTES,
          );
          const frontmatter = parseFrontmatter(raw.toString('utf8'));
          const { name, description, metadata } = frontmatter ?? {};
          if (typeof name !== 'string' || !name) continue;
          if (typeof description !== 'string' || !description) continue;
          if (
            typeof metadata === 'object' &&
            metadata !== null &&
            'internal' in metadata &&
            metadata.internal === true &&
            !process.env.INSTALL_INTERNAL_SKILLS
          )
            continue;
          if (seen.has(name)) continue;
          seen.add(name);
          skills.push({
            name,
            description,
            sourcePath: entry.path.split('/').slice(0, -1).join('/') || '.',
          });
        } catch {
          // Main skips a skill whose SKILL.md can't be read or parsed.
        }
      }
      return { skills, resolvedBranch, hasMarketplace };
    },
  };
}

/** Binds the store ports once; the core refuses a second binding of any. */
export function bindDaemonSkillStore(inputs: DaemonSkillStoreInputs): void {
  configureSkillStoreHost(daemonSkillStorePorts(inputs));
}
