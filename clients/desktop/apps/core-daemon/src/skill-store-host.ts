import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { readFileSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isSea } from 'node:sea';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  ghChildEnvironment,
  locateBundledGh,
} from '@canopy/core-platform/bundled-gh';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  canopyDeadlineExceededError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CATALOG_SKILL_REFUSAL_ERRORS,
  CatalogMutationRuns,
  CatalogSkillRefusedError,
  createCoreSkillCatalogHandlers,
  type CatalogSkillCustomSaveRequest,
  type CatalogSkillRefusal,
  type CoreCatalogMutationKind,
  type CoreSkillCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import {
  OperationCancelRefusedError,
  type OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { parseSkillLock } from '@canopy/core-runtime/node/catalog/skill-lock-read';
import {
  assertStoredSkillContext,
  configureSkillStoreHost,
  configureSkillStorePeer,
  overlaySkillStoreHost,
  skillStoreHostIsBound,
  skillStorePeer,
  type SharedSkillSource,
  type SkillOriginPlan,
  type SkillRemovalBinding,
  type SkillStoreGitHubTreeEntry,
  type SkillStoreHostPorts,
  type SkillStorePeerPorts,
} from '@canopy/core-runtime/node/catalog/skill-store/host';
import { sanitizeName } from '@canopy/core-runtime/node/catalog/skill-store/installer';
import * as lockFile from '@canopy/core-runtime/node/catalog/skill-store/lock-file';
import * as skillPaths from '@canopy/core-runtime/node/catalog/skill-store/paths';
import {
  adoptProvisionalSkillDirectoryUnlocked,
  claimCreatedRawSkillFolderUnlocked,
  commitMaterializedSkillPackage,
  rollbackMaterializedSkillPackage,
} from '@canopy/core-runtime/node/catalog/skill-store/package-materializer';
import * as skillWriter from '@canopy/core-runtime/node/catalog/skill-store/skill-writer';
import type { CloudCopyConsent } from '@canopy/core-runtime/node/catalog/skill-store/skill-writer';
import type { WriteRawSkillRequest } from '@canopy/core-runtime/node/catalog/skill-store/types';
import {
  AppErrorSchema,
  getAppErrorDefinition,
  toAppError,
  type AppError,
} from '@canopy/protocol/app-errors';
import {
  CATALOG_GRANTS,
  CATALOG_SKILL_SOURCE_MAX_SKILLS,
  CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
  CatalogSkillInstallReportingResultSchema,
  CatalogSkillPackageMaterializeResultSchema,
  CatalogSkillPackageRemoveFolderResultSchema,
  CatalogSkillPackageRollbackResultSchema,
  CatalogSkillRawWriteResultSchema,
  SkillHostOriginPlanSchema,
  SkillHostRequestSchema,
  skillHostFailureCode,
  type CanopyErrorKind,
  type CanopyJsonValue,
  type CanopyOperationCode,
  type SkillHostReply,
} from '@canopy/protocol/canopy-core';
import { isInstallReceipt } from '@canopy/protocol/install-receipt';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import * as atomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import { parseGitHubSource } from '@canopy/execution-engine/plugin-refs';
import {
  parseFrontmatter,
  parseFrontmatterAndBody,
} from '@canopy/plugin-interop/frontmatter';
import type { DaemonSkillCollectionPort } from './catalog-collection-package-install';
import {
  getCustomSkillNameValidationError,
  getSkillFilePathValidationError,
  type AvailableSkill,
} from '@canopy/protocol/skills';
import {
  createAllowlistedHttpsClient,
  type AllowlistedHttpsClient,
} from './allowlisted-https';
import { createDaemonEgressPolicy } from './egress-policy';
import { createGitHubCliTokenRun } from './github-cli-credential';
import {
  createSkillHostChannel,
  type SkillHostChannel,
  type SkillHostMethod,
  type SkillHostParams,
  type SkillHostRefusalReason,
  SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS,
} from './skill-host-channel';
import { createSkillOrgCopyHandlers } from './skill-org-copy-writes';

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
  /**
   * Optional GitHub token source (GITHUB_TOKEN / GH_TOKEN, else bundled `gh`
   * login) for private-repository skill installs; absent means public reads only.
   */
  readonly githubToken?: () => Promise<string | null>;
}

const VALID_GITHUB_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const GITHUB_AUTH_HEADER = /^(?:bearer|token) (.+)$/i;

/**
 * Extracts a validated GitHub token from an optional `Authorization` header
 * (`Bearer <token>` or `token <token>`). Absent `Authorization` returns
 * `null`; any present own `Authorization` property (case-insensitive, including
 * `undefined` or non-string values), duplicate, malformed, or unsupported
 * scheme fails closed without reflecting credential bytes in the error message.
 */
function extractGitHubAuthToken(
  headers?: Readonly<Record<string, unknown>>,
): string | null {
  if (!headers) return null;
  let sawAuthorization = false;
  let authorization: unknown;
  for (const key of Object.getOwnPropertyNames(headers)) {
    if (key.toLowerCase() !== 'authorization') {
      continue;
    }
    if (sawAuthorization) {
      throw new Error('GitHub read refused: multiple Authorization headers');
    }
    sawAuthorization = true;
    authorization = headers[key];
  }
  if (!sawAuthorization) return null;
  if (typeof authorization !== 'string') {
    throw new Error('GitHub read refused: unsupported Authorization header');
  }
  const match = GITHUB_AUTH_HEADER.exec(authorization);
  if (!match || !VALID_GITHUB_TOKEN.test(match[1])) {
    throw new Error('GitHub read refused: unsupported Authorization header');
  }
  return match[1];
}

/**
 * Resolves the GitHub token for daemon skill reads: validated `GITHUB_TOKEN`
 * or `GH_TOKEN` from the daemon environment, else the bundled `gh auth token`
 * (no shell, launch allowlist env, bounded in time). Never logged or returned.
 */
export function daemonSkillGitHubToken(
  environment: Readonly<Record<string, string | undefined>>,
  /** The tokens startup removed from the daemon's environment (main.ts). */
  ambient: Readonly<{ GITHUB_TOKEN?: string; GH_TOKEN?: string }> = {},
): () => Promise<string | null> {
  let located: { readonly path: string | null } | undefined;
  const run = createGitHubCliTokenRun({
    ghPath: () =>
      (located ??= {
        path: locateBundledGh({
          isSea: isSea(),
          execPath: process.execPath,
          argv1: process.argv[1],
          platform: process.platform,
          arch: process.arch,
        }),
      }).path,
    env: ghChildEnvironment(environment),
    platform: process.platform,
  });
  return async () => {
    for (const key of ['GITHUB_TOKEN', 'GH_TOKEN'] as const) {
      const candidate = (ambient[key] ?? environment[key])?.trim();
      if (candidate && VALID_GITHUB_TOKEN.test(candidate)) return candidate;
    }
    const outcome = await run();
    if (outcome.kind !== 'token') return null;
    try {
      const token = new TextDecoder('ascii').decode(outcome.material).trim();
      return VALID_GITHUB_TOKEN.test(token) ? token : null;
    } finally {
      outcome.material.fill(0);
    }
  };
}

async function githubRead(
  github: AllowlistedHttpsClient,
  url: string,
  maxBytes: number,
  options: {
    readonly token?: string | null;
    readonly signal?: AbortSignal;
  } = {},
): Promise<Buffer> {
  options.signal?.throwIfAborted();
  const reply = await github.get({
    url,
    maxBytes,
    ...(options.signal && { signal: options.signal }),
    ...(options.token && { authorization: `Bearer ${options.token}` }),
  });
  options.signal?.throwIfAborted();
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

  const githubToken = async (): Promise<string | null> =>
    inputs.githubToken ? await inputs.githubToken().catch(() => null) : null;

  const fetchGitHubTree: SkillStoreHostPorts['fetchGitHubTree'] = async (
    owner,
    repo,
    token,
    branch,
    signal,
  ) => {
    let lastError: unknown = null;
    for (const candidate of branch ? [branch] : ['main', 'master']) {
      signal?.throwIfAborted();
      try {
        // As main: a branch may hold `/`, so only the owner and repo are encoded.
        const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${candidate}?recursive=1`;
        const body = await githubRead(github, url, GITHUB_TREE_MAX_BYTES, {
          token,
          ...(signal && { signal }),
        });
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
        signal?.throwIfAborted();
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
    // Only the GitHub token the installer sets is carried, to its own host;
    // unsupported or malformed Authorization headers fail closed.
    httpsGetBuffer: async (url, options) => {
      const token = extractGitHubAuthToken(options?.headers);
      return githubRead(github, url, SKILL_FILE_MAX_BYTES, { token });
    },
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
    getGitHubToken: githubToken,
    fetchGitHubTree,
    // Main's discovery over the same tree: every SKILL.md's name and
    // description, first name wins, internal skills left out.
    discoverSkillsFromGitHub: async (owner, repo, branch, subPath, signal) => {
      const token = await githubToken();
      const { tree, resolvedBranch } = await fetchGitHubTree(
        owner,
        repo,
        token,
        branch,
        signal,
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
        signal?.throwIfAborted();
        try {
          const raw = await githubRead(
            github,
            `https://raw.githubusercontent.com/${owner}/${repo}/${resolvedBranch}/${entry.path}`,
            SKILL_FILE_MAX_BYTES,
            { token, ...(signal && { signal }) },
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
          signal?.throwIfAborted();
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

/*
 * CAN-9911 PR3a-2c: the skill service's host ports, answered by Electron
 * main over the skill host channel. UNBOUND: only `bindSkillHostServicePorts`
 * binds them, and nothing calls it. They live in this unrouted binding, the
 * one daemon file the skill writer's seam test lets reach the writer. Every
 * request is screened against the wire contract before it goes; a refusal is
 * a fixed error and never a guess.
 */

type ServicePortName =
  | 'fetchRiskAssessment'
  | 'skillContextSnapshot'
  | 'assertSkillContextSnapshot'
  | 'assertStoredSkillContext'
  | 'getSharedSkillInstallIds'
  | 'prepareSkillUninstall'
  | 'recordSkillRemoval'
  | 'hasSkillInstallReceipt'
  | 'isSkillOriginPlan'
  | 'planSkillInstallOriginCopy'
  | 'skillOriginBinding'
  | 'skillOriginSnapshot'
  | 'applySkillInstallOriginCopy'
  | 'undoSkillInstallOriginCopy'
  | 'recordSharedItemLocalUninstallDurably';
export type SkillHostServicePorts = Pick<SkillStoreHostPorts, ServicePortName>;

/** The daemon operation a request serves, set by the handler that runs it. */
export interface SkillHostOperation {
  readonly parentId: number;
  /** A remove's request key, carried to main's uninstall callback. */
  readonly admission?: string;
  readonly signal?: AbortSignal;
  readonly checkAbort?: () => void;
  readonly onRefusal?: (
    reason: SkillHostRefusalReason,
    method: SkillHostMethod,
  ) => void;
}
const operation = new AsyncLocalStorage<SkillHostOperation>();
export function runSkillHostOperation<T>(
  current: SkillHostOperation,
  run: () => Promise<T>,
): Promise<T> {
  return operation.run(current, run);
}

// Main's own refusal text for an access or context refusal, so the catalog
// host still reads it as a refusal and the failure report skips it.
const MAIN_REFUSALS: Partial<Record<SkillHostRefusalReason, string>> = {
  denied: 'Skill unavailable (access-removed)',
  changed: 'Skill unavailable (context-mismatch)',
};

export class SkillHostRefusedError extends Error {
  constructor(readonly reason: SkillHostRefusalReason) {
    super(MAIN_REFUSALS[reason] ?? `Skill host unavailable (${reason}).`);
    this.name = 'SkillHostRefusedError';
  }
}
const invalid = (): SkillHostRefusedError =>
  new SkillHostRefusedError('invalid');

/** Whether the wire carries these host values as they are (no transforms). */
function carries<M extends SkillHostMethod>(
  method: M,
  params: unknown,
): params is SkillHostParams<M> {
  return SkillHostRequestSchema.safeParse({
    parentId: 0,
    requestId: 0,
    deadlineAtMs: 0,
    method,
    params,
  }).success;
}
function wire<M extends SkillHostMethod>(
  method: M,
  params: unknown,
): SkillHostParams<M> {
  if (!carries(method, params)) throw invalid();
  return params;
}
type Success<M extends SkillHostMethod> = Extract<
  SkillHostReply,
  { method: M; ok: true }
>;
/** Names a reply's record can't key: the channel refuses such a reply. */
const PROTOTYPE_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const isSignal = (value: AbortSignal | undefined): value is AbortSignal =>
  value !== undefined;

type Snapshot = SkillHostParams<'assertSkillContextSnapshot'>['snapshot'];
/** Main's snapshot string is the JSON of the wire tuple. */
function parseSnapshot(text: string): Snapshot {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch {
    throw invalid();
  }
  return wire('assertSkillContextSnapshot', { snapshot }).snapshot;
}

function receiptBinding(value: {
  accountId: string;
  receipt: unknown;
}): SkillRemovalBinding {
  const { receipt } = value;
  if (!isInstallReceipt(receipt)) throw invalid();
  return { accountId: value.accountId, receipt };
}

// Stricter than main's shape check: a plan the wire would refuse is no plan.
function originPlan(value: unknown): SkillOriginPlan {
  const plan = SkillHostOriginPlanSchema.safeParse(value);
  if (!plan.success) throw invalid();
  const { accountId, destination, receipt, previous } = plan.data;
  if (!isInstallReceipt(receipt) || !isInstallReceipt(previous))
    throw invalid();
  return { accountId, destination, receipt, previous };
}

export function skillHostServicePorts(
  channel: SkillHostChannel,
  logWarn?: (message: string, context?: unknown) => void,
): {
  readonly service: SkillHostServicePorts;
  readonly peer: SkillStorePeerPorts;
} {
  // Each shared skill read: the request that read it, in which operation.
  const reads = new WeakMap<
    SharedSkillSource,
    { readonly requestId: number; readonly parentId: number }
  >();
  const parentNow = (): number => {
    const current = operation.getStore();
    if (!current) throw new SkillHostRefusedError('unavailable');
    return current.parentId;
  };

  /**
   * Screened against the wire contract first: host values, never trusted.
   * Outside a daemon operation nothing is sent. An undo (`undoFor`, the
   * operation it compensates) still goes after that operation was cancelled.
   */
  async function ask<M extends SkillHostMethod>(
    method: M,
    raw: unknown,
    options: {
      readonly signal?: AbortSignal;
      readonly undoFor?: number;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<Success<M>> {
    const params = wire(method, raw);
    const current = operation.getStore();
    const parentId = options.undoFor ?? current?.parentId;
    if (parentId === undefined) throw new SkillHostRefusedError('unavailable');
    if (options.undoFor === undefined) current?.checkAbort?.();
    const signals =
      options.undoFor === undefined
        ? [current?.signal, options.signal].filter(isSignal)
        : [];
    const outcome = await channel.send(method, params, {
      parentId,
      ...(signals.length > 0 && { signal: AbortSignal.any(signals) }),
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    });
    if (!outcome.ok) {
      current?.onRefusal?.(outcome.reason, method);
      throw new SkillHostRefusedError(outcome.reason);
    }
    return outcome;
  }

  const service: SkillHostServicePorts = {
    // A name the wire refuses, or a reply record could not key, is never
    // sent. As main's: no answer at all (the check off, or failed) is {}, and
    // once main answers, every name it did not rate is unknown.
    fetchRiskAssessment: async (source, skillNames) => {
      const eligible = [...new Set(skillNames)].filter(
        (name) =>
          !PROTOTYPE_NAMES.has(name) &&
          carries('fetchRiskAssessment', { source, skillNames: [name] }),
      );
      if (eligible.length > CATALOG_SKILL_SOURCE_MAX_SKILLS) {
        logWarn?.('Risk assessment name list truncated to wire cap', {
          count: eligible.length,
          cap: CATALOG_SKILL_SOURCE_MAX_SKILLS,
        });
      }
      const asked = eligible.slice(0, CATALOG_SKILL_SOURCE_MAX_SKILLS);
      if (asked.length === 0) return {};
      const risks = new Map(
        Object.entries(
          (
            await ask('fetchRiskAssessment', {
              source,
              skillNames: asked,
            }).then((reply) => reply.result)
          ).risks,
        ),
      );
      if (risks.size === 0) return {};
      return Object.fromEntries(
        skillNames.map((name) => [
          name,
          (asked.includes(name) && risks.get(name)) || {
            level: 'unknown',
            socketAlerts: null,
          },
        ]),
      );
    },
    skillContextSnapshot: async () =>
      JSON.stringify(
        await ask('skillContextSnapshot', {}).then((reply) => reply.result),
      ),
    assertSkillContextSnapshot: async (snapshot) => {
      await ask('assertSkillContextSnapshot', {
        snapshot: parseSnapshot(snapshot),
      });
    },
    assertStoredSkillContext: async (
      localId,
      projectId,
      expired,
      context,
      signal,
    ) => {
      const late = (): void => {
        if (expired?.())
          throw new Error("Couldn't check the skill in time. Try again.");
      };
      late();
      const params = { localId, projectId, context };
      await ask('assertStoredSkillContext', params, { signal });
      late();
    },
    getSharedSkillInstallIds: async (remoteId, primaryOnly) =>
      new Set(
        (
          await ask('getSharedSkillInstallIds', { remoteId, primaryOnly }).then(
            (reply) => reply.result,
          )
        ).localIds,
      ),
    prepareSkillUninstall: async (localId, context) => {
      // Bound to this remove's own admission in main (CAN-9911).
      const admission = operation.getStore()?.admission;
      const binding = await ask('prepareSkillUninstall', {
        localId,
        context,
        ...(admission !== undefined && { admission }),
      }).then((reply) => reply.result);
      return binding && receiptBinding(binding);
    },
    recordSkillRemoval: async (binding, localId) => {
      await ask('recordSkillRemoval', { binding, localId });
    },
    hasSkillInstallReceipt: (localId) =>
      ask('hasSkillInstallReceipt', { localId }).then((reply) => reply.result),
    isSkillOriginPlan: (value): value is SkillOriginPlan => {
      try {
        originPlan(value);
        return true;
      } catch {
        return false;
      }
    },
    planSkillInstallOriginCopy: async (source, destination) => {
      const plan = await ask('planSkillInstallOriginCopy', {
        source,
        destination,
      }).then((reply) => reply.result);
      return plan ? originPlan(plan) : undefined;
    },
    skillOriginBinding: (plan) =>
      ask('skillOriginBinding', { plan }).then((reply) => reply.result),
    skillOriginSnapshot: (localId) =>
      ask('skillOriginSnapshot', { localId }).then((reply) => reply.result),
    applySkillInstallOriginCopy: async (plan) => {
      await ask('applySkillInstallOriginCopy', { plan });
    },
    undoSkillInstallOriginCopy: async (plan) => {
      await ask(
        'undoSkillInstallOriginCopy',
        { plan },
        { undoFor: parentNow() },
      );
    },
    recordSharedItemLocalUninstallDurably: async ({ kind, localId }) => {
      if (kind !== 'skill') throw invalid();
      await ask('recordSharedItemLocalUninstallDurably', { localId });
    },
  };

  const peer: SkillStorePeerPorts = {
    // Main's per-install gate: receipts recorded and share rechecked before
    // the daemon copies a package's files; a refusal refuses the install.
    approvePackagePublish: async (gateId, folders, deadlineAtMs) => {
      // Up to the caller's own deadline, within the Collection check budget
      // (the channel caps this one method at 120 s, every other at 30 s).
      const timeoutMs =
        deadlineAtMs === undefined
          ? SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS
          : Math.max(
              0,
              Math.min(
                deadlineAtMs - Date.now(),
                SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS,
              ),
            );
      await ask(
        'approvePackagePublish',
        {
          gateId,
          folders: folders.map(({ resourceId, localName, created }) => ({
            resourceId,
            localName,
            created,
          })),
        },
        { timeoutMs },
      );
    },
    skillResourceContextEnabled: () =>
      ask('skillResourceContextEnabled', {}).then((reply) => reply.result),
    isInstalledSkillSourceId: async (sourceId, provenance) => {
      if (carries('isInstalledSkillSourceId', { sourceId }))
        return ask('isInstalledSkillSourceId', { sourceId }).then(
          (reply) => reply.result,
        );
      // A legacy URL id that kept a query, fragment or userinfo through its
      // escaping is never sent cut down, and its lock entry never crosses (the
      // source can hold credentials). The entry vouches for it here, under
      // main's rule: an escaped url: or local: id has no `/` and is never a
      // built-in or custom one. Without that entry it is not an installed
      // source; a github: id only a hand-edited lock could hold is not one.
      return (
        (provenance?.sourceType === 'url' ||
          provenance?.sourceType === 'local') &&
        skillPaths.deriveSourceId(provenance.sourceType, provenance.source) ===
          sourceId
      );
    },
    // As main's report: a skill context refusal is not a failure, and a
    // report that fails never changes the caller's result.
    reportInstallFailure: async (error, source) => {
      try {
        if (
          error instanceof Error &&
          error.message.startsWith('Skill unavailable (')
        )
          return {};
        const local = toAppError(error);
        if (!local) return {};
        // The stream is pinned at v1: a code newer than it goes as app.unexpected.
        const code = skillHostFailureCode(local.code);
        const waits = getAppErrorDefinition(code).recovery === 'wait';
        const { appError } = await ask('reportInstallFailure', {
          source,
          code,
          retryAt: waits ? local.retryAt : undefined,
        }).then((reply) => reply.result);
        if (!appError) return {};
        const recorded = getAppErrorDefinition(appError.code);
        return {
          appError: AppErrorSchema.parse({
            ...appError,
            kind: recorded.kind,
            recovery: recorded.recovery,
            copy: recorded.copy,
            detail: { message: appError.code },
            source,
          }),
        };
      } catch {
        return {};
      }
    },
    // Only a skill, from a team or organization share or a public link.
    recordSharedItemInstall: async (input) => {
      const { kind, sourceKind, remoteId, contentHash, localId } = input;
      if (kind !== 'skill' || !['shared', 'public'].includes(sourceKind))
        throw invalid();
      await ask(
        sourceKind === 'shared'
          ? 'recordSharedItemInstall.shared'
          : 'recordSharedItemInstall.public',
        { remoteId, contentHash, localId },
      );
    },
    getSharedSkill: async (skillId) => {
      const reply = await ask('getSharedSkill', { skillId });
      const { packageDigest, ...bytes } = reply.result;
      const detail: SharedSkillSource = {
        ...bytes,
        ...(packageDigest !== undefined && {
          package: { digest: packageDigest },
        }),
      };
      reads.set(detail, {
        requestId: reply.requestId,
        parentId: reply.parentId,
      });
      return detail;
    },
    // Main keeps the full detail it read and the undo it can run; only the
    // read's and the record's request numbers cross. A read names only a
    // record in its own operation; main may see one read in several records.
    recordSharedSkillInstall: async (
      detail,
      localId,
      localContentHash,
      contextSnapshot,
      role,
    ) => {
      const read = reads.get(detail);
      if (!read || read.parentId !== operation.getStore()?.parentId)
        throw invalid();
      const reply = await ask('recordSharedSkillInstall', {
        readId: read.requestId,
        remoteId: detail.id,
        localId,
        localContentHash,
        contextSnapshot:
          contextSnapshot === undefined
            ? undefined
            : parseSnapshot(contextSnapshot),
        role,
      });
      if (!reply.result.recorded) return undefined;
      const { requestId: recordId, parentId: undoFor } = reply;
      return async () => {
        await ask('undoSharedSkillInstall', { recordId }, { undoFor });
      };
    },
    getPublicSkillShareSnapshot: (externalId) =>
      ask('getPublicSkillShareSnapshot', { externalId }).then(
        (reply) => reply.result,
      ),
    getPublicCollectionShareSnapshot: async (externalId, skillId) => {
      const collection = await ask('getPublicCollectionShareSnapshot', {
        externalId,
        skillId,
      }).then((reply) => reply.result);
      return { ...collection, customSkills: [...collection.customSkills] };
    },
  };
  return { service, peer };
}

/**
 * CAN-9911 PR3a-2c: binds the service ports to Electron main over the skill
 * host channel. Explicit: nothing calls it, at module load or anywhere else.
 */
export function bindSkillHostServicePorts(channel: SkillHostChannel): void {
  const { service, peer } = skillHostServicePorts(channel);
  configureSkillStoreHost(service);
  configureSkillStorePeer(peer);
}

/*
 * CAN-9911 PR3a-2d: unrouted core-daemon handlers for the five catalog skill
 * write instructions (`core.catalog.skill.{install,update,remove,custom.save,
 * updates.check}`). Peer-gated to the launching desktop's proven connection,
 * backed by `createCoreSkillCatalogHandlers` and injected `CatalogMutationRuns`.
 * Kept in this unrouted binding (as PR3a-2c-ii did for the host adapters) so
 * the skill writer's seam test stays pinned to one daemon file. INERT: nothing
 * in `main.ts` or `daemon.ts` imports or composes this factory.
 */

export type SkillCatalogWriteHost = Pick<
  CoreSkillCatalogHost,
  'install' | 'update' | 'remove' | 'saveCustom' | 'checkUpdates'
>;

/** A skill service `{ success: false, error }` kept as a refusal's cause. */
export class SkillWriteServiceResultError extends Error {
  override readonly name = 'SkillWriteServiceResultError';
  constructor(
    message: string,
    readonly appError?: AppError,
  ) {
    super(message);
  }
}

const WRITE_FAILURES = {
  install: 'skill-install-failed',
  update: 'skill-update-failed',
  remove: 'skill-remove-failed',
  customSave: 'skill-save-failed',
  updatesCheck: 'skill-update-check-failed',
} as const satisfies Record<string, CatalogSkillRefusal>;
export type SkillCatalogWriteOperation = keyof typeof WRITE_FAILURES;

const WRITE_PATH_INVALID =
  /^(Invalid skill path|Invalid file path|Invalid skill name|Invalid original skill name|Skill directory is unsafe to modify|Original skill directory is unsafe to modify)\.$/;
const WRITE_NOT_FOUND =
  /^(Skill ".*" (not found|no longer found in source)|SKILL\.md not found for ".*"|Built-in skill ".*" not found|File ".*" not found|Original skill ".*" does not exist)\.$/;

/** Classifies a skill service failure message as main's catalog host does. */
export function classifySkillWriteMessage(
  message: string,
  op: SkillCatalogWriteOperation,
  customSave?: CatalogSkillCustomSaveRequest,
): CatalogSkillRefusal | null {
  if (
    op === 'customSave' &&
    customSave !== undefined &&
    (message === getCustomSkillNameValidationError(customSave.name) ||
      message === 'Skill description is required.' ||
      /^A skill can have at most \d+ files\.$/.test(message) ||
      /^Duplicate file path ".*"\.$/.test(message) ||
      /^File ".*" conflicts with a folder of the same name\.$/.test(message) ||
      (customSave.files ?? []).some(
        (f) => message === getSkillFilePathValidationError(f.path.trim()),
      ))
  )
    return 'skill-invalid';
  if (/^Built-in skills cannot be (removed|updated)\.$/.test(message))
    return 'skill-read-only';
  if (WRITE_PATH_INVALID.test(message)) return 'skill-path-invalid';
  if (
    message.startsWith('Skill unavailable (') &&
    !message.startsWith('Skill unavailable (local-conflict)')
  )
    return 'skill-context-refused';
  if (WRITE_NOT_FOUND.test(message)) return 'skill-not-found';
  if (/^A skill named ".*" already exists\.$/.test(message))
    return 'skill-name-taken';
  if (message.startsWith('Invalid source.')) return 'skill-source-invalid';
  return null;
}

type WriteResult<T> = {
  success: boolean;
  data?: T;
  error?: string;
  appError?: AppError;
};

async function invokeWrite<T>(
  op: SkillCatalogWriteOperation,
  run: () => Promise<WriteResult<T>>,
  customSave?: CatalogSkillCustomSaveRequest,
): Promise<T | undefined> {
  const failure = WRITE_FAILURES[op];
  const result = await run().catch((error: unknown) => {
    throw new CatalogSkillRefusedError(failure, error);
  });
  if (result.success) return result.data;
  const error = result.error ?? '';
  throw new CatalogSkillRefusedError(
    classifySkillWriteMessage(error, op, customSave) ?? failure,
    new SkillWriteServiceResultError(
      error || CATALOG_SKILL_REFUSAL_ERRORS[failure].message,
      result.appError,
    ),
  );
}

const guardWriteContext = (
  op: SkillCatalogWriteOperation,
  localId: string,
  signal?: AbortSignal,
): Promise<void> =>
  assertStoredSkillContext(
    localId,
    undefined,
    undefined,
    undefined,
    signal,
  ).catch((error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    throw new CatalogSkillRefusedError(
      classifySkillWriteMessage(text, op) ?? WRITE_FAILURES[op],
      error,
    );
  });

async function readSkillLockEntries(): Promise<ReadonlySet<string> | null> {
  await lockFile.skillLockMigrationSettled();
  const parsed = await readFile(
    skillPaths.getSkillsLockFilePath(),
    'utf8',
  ).then(parseSkillLock, (e: unknown) =>
    typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT'
      ? parseSkillLock(null)
      : null,
  );
  return parsed?.state === 'current' ? new Set(parsed.entries.keys()) : null;
}

/** Only the launching desktop's proven peer holding `core.catalog.write`. */
function assertSkillWritePeer({ caller }: CanopyHandlerContext): void {
  if (
    !isDesktopPeerCaller(caller) ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes(CATALOG_GRANTS.write)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Skills are changed through the desktop app.',
      retry: { kind: 'never' },
    });
}

const notServed = (): never => {
  throw canopyCapabilityUnavailableError('Not served by skill write handlers.');
};

const AUTHORITATIVE_PEER_WRITES: ReadonlySet<SkillHostMethod> = new Set([
  'recordSkillRemoval',
  'applySkillInstallOriginCopy',
  'undoSkillInstallOriginCopy',
  'recordSharedItemInstall.shared',
  'recordSharedItemInstall.public',
  'recordSharedItemLocalUninstallDurably',
  'recordSharedSkillInstall',
  'undoSharedSkillInstall',
  'approvePackagePublish',
]);

/* CAN-9911 PR3a-2e: isolated ledger registration and unrouted store-write handlers. */

export const DAEMON_SKILL_STORE_WRITE_DOMAIN = 'core.catalog.skillStore';
export const DAEMON_SKILL_STORE_WRITE_KINDS = [
  'core.catalog.skill.raw.write',
  'core.catalog.skill.installReporting',
  'core.catalog.skill.remoteMetadata.write',
  'core.catalog.skill.remoteMetadata.clear',
  'core.catalog.skill.cloudConsent.set',
  'core.catalog.skill.cloudConsent.clear',
  'core.catalog.skill.orgCopy.write',
  'core.catalog.skill.orgCopy.remove',
  'core.catalog.skill.package.materialize',
  'core.catalog.skill.package.rollback',
  'core.catalog.skill.package.removeFolder',
] as const;
export type DaemonSkillStoreWriteKind =
  (typeof DAEMON_SKILL_STORE_WRITE_KINDS)[number];
export type DaemonSkillCatalogMutationKind =
  | CoreCatalogMutationKind
  | DaemonSkillStoreWriteKind;

/** Isolated ledger registration so Electron main's shared kinds stay unchanged. */
export function createDaemonSkillWriteRuns(options: {
  readonly operations: OperationServicePort;
  readonly ownerRegistered?: boolean;
  readonly storeDomainRegistered?: boolean;
}): CatalogMutationRuns<DaemonSkillCatalogMutationKind> {
  const runs = new CatalogMutationRuns<DaemonSkillCatalogMutationKind>(options);
  const registerStoreDomain =
    options.storeDomainRegistered !== undefined
      ? !options.storeDomainRegistered
      : !options.ownerRegistered;
  if (registerStoreDomain)
    options.operations.registerDomain({
      domain: DAEMON_SKILL_STORE_WRITE_DOMAIN,
      kinds: [...DAEMON_SKILL_STORE_WRITE_KINDS],
      restartClass: 'lost',
      cancel: () =>
        Promise.reject(
          new OperationCancelRefusedError(
            'Catalog changes run to completion; they cannot be stopped.',
          ),
        ),
    });
  return runs;
}

const keyReusedConflict = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });

type StoreErrSpec = readonly [
  CanopyErrorKind,
  CanopyOperationCode,
  string,
  string?,
];
const SAVE_ERR: StoreErrSpec = [
  'unavailable',
  'core.catalog.skillSaveFailed',
  CATALOG_SKILL_REFUSAL_ERRORS['skill-save-failed'].message,
];
const UNAVAIL_ERR: StoreErrSpec = [
  'unavailable',
  'core.catalog.skillsUnavailable',
  'The skill store is unavailable on this host.',
];
const INVALID_ERR = [
  'invalid_argument',
  'core.catalog.skillInvalid',
  CATALOG_SKILL_REFUSAL_ERRORS['skill-invalid'].message,
] as const;
const CTX_ERR = [
  'failed_precondition',
  'core.catalog.skillContextRefused',
  CATALOG_SKILL_REFUSAL_ERRORS['skill-context-refused'].message,
] as const;
const RAW_WRITE_CODE =
  /^Skill unavailable \((replacement-unsupported|invalid-replacement|review-required|missing-copy|local-conflict|source-conflict|recovery-required)\)\. /;
const RAW_CTX_MSGS = new Map<string, string>([
  ['Skill unavailable (access-removed)', 'access-removed'],
  ['Skill unavailable (context-mismatch)', 'context-mismatch'],
  [
    'This skill belongs to a team or organization. Open it from there to install it.',
    'scoped-share',
  ],
]);
const RAW_INVALID_MSGS = new Set([
  'Invalid skill name.',
  'Skill name is required.',
  'Invalid share id.',
  'A shared skill source is required.',
]);

function classifyRawWriteError(
  error: unknown,
  outcomeUnknown: boolean,
): StoreErrSpec {
  if (outcomeUnknown || error instanceof CanopyOperationError) return SAVE_ERR;
  if (error instanceof SkillHostRefusedError) {
    if (error.reason === 'denied' || error.reason === 'changed')
      return [
        ...CTX_ERR,
        error.reason === 'denied' ? 'access-removed' : 'context-mismatch',
      ];
    return error.reason === 'unavailable' ? UNAVAIL_ERR : SAVE_ERR;
  }
  const msg = error instanceof Error ? error.message : '';
  if (msg.startsWith('The skill store host has not bound ')) return UNAVAIL_ERR;
  const ctxReason = RAW_CTX_MSGS.get(msg);
  if (ctxReason) return [...CTX_ERR, ctxReason];
  const code = RAW_WRITE_CODE.exec(msg)?.[1];
  if (
    code === 'invalid-replacement' ||
    code === 'replacement-unsupported' ||
    RAW_INVALID_MSGS.has(msg)
  )
    return [...INVALID_ERR, code];
  if (
    code === 'local-conflict' ||
    code === 'source-conflict' ||
    msg ===
      'The shared skill changed. Refresh and review it before installing.' ||
    msg === 'The shared collection changed. Open the link again.'
  )
    return [
      'conflict',
      SAVE_ERR[1],
      'The skill or its shared source changed. Refresh and review it again.',
      code ?? 'source-conflict',
    ];
  if (code === 'missing-copy')
    return ['not_found', SAVE_ERR[1], 'The installed copy is missing.', code];
  if (code === 'review-required' || code === 'recovery-required')
    return [
      'failed_precondition',
      SAVE_ERR[1],
      'Review the installed copy before replacing it.',
      code,
    ];
  return SAVE_ERR;
}

const buildStoreError = (
  cause: unknown,
  [kind, code, message, reason]: StoreErrSpec,
): CanopyOperationError =>
  new CanopyOperationError(
    {
      kind,
      code,
      message,
      ...(reason !== undefined && { details: { reason } }),
      retry: { kind: 'never' },
    },
    cause,
  );

function throwIfAborted(context: CanopyHandlerContext): void {
  const retry = { kind: 'same_idempotency_key' } as const;
  if (context.signal.aborted)
    throw context.signal.reason === 'deadline'
      ? canopyDeadlineExceededError(undefined, retry)
      : canopyCancelledError();
  const deadline = context.metadata.deadlineAt
    ? Date.parse(context.metadata.deadlineAt)
    : NaN;
  if (Number.isFinite(deadline) && deadline <= Date.now())
    throw canopyDeadlineExceededError(undefined, retry);
}

function classifyLinkError(
  error: unknown,
  outcomeUnknown: boolean,
): StoreErrSpec {
  if (outcomeUnknown || error instanceof CanopyOperationError) return SAVE_ERR;
  if (error instanceof SkillHostRefusedError)
    return error.reason === 'unavailable' ? UNAVAIL_ERR : SAVE_ERR;
  const msg = error instanceof Error ? error.message : '';
  if (msg.startsWith('The skill store host has not bound ')) return UNAVAIL_ERR;
  if (error instanceof Error && error.name === 'SkillLinkNotSavedError')
    return [
      'conflict',
      SAVE_ERR[1],
      'The skill was renamed, replaced or removed while it was shared.',
      'link-not-saved',
    ];
  if (
    msg ===
    'A newer version of the app wrote this file, so it is left as it is.'
  )
    return [
      'failed_precondition',
      SAVE_ERR[1],
      'A newer version of the app wrote the consents file.',
      'newer-format',
    ];
  if (msg === "The consents file can't be read, so it is left as it is.")
    return [
      'unavailable',
      SAVE_ERR[1],
      'The consents file could not be read.',
      'unreadable',
    ];
  return SAVE_ERR;
}

/** Outcomes as the ledger can replay them (32,768 characters, 1,000 items). */
function boundedOutcomes(
  outcomes: readonly { readonly name: string; readonly outcome: string }[],
): Array<{
  name: string;
  outcome: 'installed' | 'kept' | 'occupied' | 'not_found' | 'ambiguous';
}> {
  const kept: Array<{
    name: string;
    outcome: 'installed' | 'kept' | 'occupied' | 'not_found' | 'ambiguous';
  }> = [];
  let used = 64;
  for (const entry of outcomes) {
    const outcome = entry.outcome;
    if (
      outcome !== 'installed' &&
      outcome !== 'kept' &&
      outcome !== 'occupied' &&
      outcome !== 'not_found' &&
      outcome !== 'ambiguous'
    )
      continue;
    const cost = JSON.stringify(entry).length + 1;
    if (kept.length >= 900 || used + cost > 28_000) break;
    kept.push({ name: entry.name, outcome });
    used += cost;
  }
  return kept;
}

function assertSafeLocalId(localId: string): void {
  if (!localId.trim() || PROTOTYPE_NAMES.has(localId))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'This skill identifier is not valid.',
      retry: { kind: 'never' },
    });
}

/**
 * CAN-9911 PR3a-2d/2e: unrouted factory exposing the ten peer-gated skill
 * write instructions (the five catalog writes over `createCoreSkillCatalogHandlers`
 * plus PR3a-1's five raw-write, share-link and cloud-consent handlers) over
 * injected `runs`.
 */
export function createDaemonSkillCatalogWrites(options: {
  readonly runs: CatalogMutationRuns<DaemonSkillCatalogMutationKind>;
  /** Unwired hook; defaults to a no-op until PR3c connects inventory refresh. */
  readonly refreshInventory?: (reason: string) => void;
  /** Test seam: replaces the bound write core host. */
  readonly host?: SkillCatalogWriteHost;
}): RuntimeModule {
  const active = new AsyncLocalStorage<{ outcomeUnknown: boolean }>();
  let nextParentId = 0;
  const scoped = <T>(
    run: () => Promise<T>,
    signal?: AbortSignal,
    checkAbort?: () => void,
    admission?: string,
  ): Promise<T> =>
    runSkillHostOperation(
      {
        parentId: ++nextParentId,
        ...(admission !== undefined && { admission }),
        ...(signal && { signal }),
        ...(checkAbort && { checkAbort }),
        onRefusal: (reason, method) => {
          // Only authoritative peer writes (never reads or reportInstallFailure).
          const state = active.getStore();
          if (
            state &&
            reason === 'outcomeUnknown' &&
            AUTHORITATIVE_PEER_WRITES.has(method)
          )
            state.outcomeUnknown = true;
        },
      },
      run,
    );

  // Intercept `runs.run` before the ledger persists a failure so a lost peer
  // write acknowledgement (`outcomeUnknown`) records `details.reason` and
  // `retry: never`, replaying identically under the same idempotency key.
  const wrapRun: CatalogMutationRuns<DaemonSkillCatalogMutationKind>['run'] = (
    req,
  ) =>
    options.runs.run({
      ...req,
      effect: (attempt) =>
        req.effect(attempt).catch((err: unknown) => {
          const unknown =
            active.getStore()?.outcomeUnknown ||
            (err instanceof CanopyOperationError &&
              err.runtimeCause instanceof SkillHostRefusedError &&
              err.runtimeCause.reason === 'outcomeUnknown');
          if (
            unknown &&
            err instanceof CanopyOperationError &&
            err.payload.kind === 'unavailable'
          )
            throw new CanopyOperationError(
              {
                ...err.payload,
                details: { reason: 'outcomeUnknown' },
                retry: { kind: 'never' },
              },
              err.runtimeCause,
            );
          throw err;
        }),
    });
  const runs = new Proxy(options.runs, {
    get(target, prop): unknown {
      if (prop === 'run') return wrapRun;
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const boundHost: SkillCatalogWriteHost = {
    install: ({ source, skillNames }, abort) =>
      scoped(async () => {
        await invokeWrite('install', () =>
          skillWriter.installSkills(source, [...skillNames], abort),
        );
        options.refreshInventory?.('skills:install');
        const parsed = parseGitHubSource(source);
        if (!parsed) throw new CatalogSkillRefusedError('skill-install-failed');
        const sourceId = skillPaths.deriveSourceId(
          'github',
          `${parsed.owner}/${parsed.repo}`,
        );
        const entries = await readSkillLockEntries();
        return {
          sourceId,
          skillNames: [...new Set(skillNames.map(sanitizeName))].filter(
            (n) => !entries || entries.has(lockFile.getLockKey(sourceId, n)),
          ),
        };
      }),

    update: (ref, abort) =>
      scoped(async () => {
        await guardWriteContext(
          'update',
          `${ref.sourceId}/${ref.skillName}`,
          abort?.signal,
        );
        await invokeWrite('update', () =>
          skillWriter.updateSkill(ref.sourceId, ref.skillName, abort),
        );
        options.refreshInventory?.('skills:update');
      }, abort?.signal),

    remove: (ref, abort, admission) =>
      scoped(
        async () => {
          const localId = `${ref.sourceId}/${ref.skillName}`;
          // Its turn may come after the request gave up: then it never runs.
          abort?.signal?.throwIfAborted();
          // No pre-check here: prepareSkillUninstall binds this remove to its
          // admitted (possibly organization) scope and checks it, and the
          // context is checked again after the uninstall reads the folder,
          // before the rename. A pre-check would test the desktop's current
          // scope before the admission is bound and refuse a scoped remove.
          await invokeWrite('remove', () =>
            skillWriter.removeSkillForContext(
              ref.sourceId,
              ref.skillName,
              undefined,
              async () => {
                abort?.signal?.throwIfAborted();
                await assertStoredSkillContext(localId);
              },
            ),
          );
          options.refreshInventory?.('skills:remove');
        },
        abort?.signal,
        abort?.signal ? (): void => abort.signal?.throwIfAborted() : undefined,
        admission,
      ),

    saveCustom: (req) =>
      scoped(async () => {
        const {
          originalName,
          extraMetadata,
          preservedMetadata,
          files,
          ...base
        } = req;
        const data = await invokeWrite(
          'customSave',
          () =>
            skillWriter.saveCustomSkill({
              ...base,
              ...(originalName !== null && { originalName }),
              ...(extraMetadata !== null && { extraMetadata }),
              ...(preservedMetadata !== null && { preservedMetadata }),
              ...(files !== null && {
                files: files.map(({ path: p, content }) =>
                  content === null ? { path: p } : { path: p, content },
                ),
              }),
            }),
          req,
        );
        if (!data) throw new CatalogSkillRefusedError('skill-save-failed');
        options.refreshInventory?.('skills:save-custom');
        return { skillName: data.name };
      }),

    checkUpdates: (abort) =>
      scoped(async () => {
        const data =
          (await invokeWrite('updatesCheck', () =>
            skillWriter.checkUpdates(undefined, abort),
          )) ?? {};
        const rows = [];
        for (const [key, updateAvailable] of Object.entries(data)) {
          if (rows.length >= 10_000) break;
          const i = key.lastIndexOf('/');
          if (i !== -1)
            rows.push({
              sourceId: key.slice(0, i),
              skillName: key.slice(i + 1),
              updateAvailable,
            });
        }
        return rows;
      }, abort?.signal),
  };

  const { instructions: h } = createCoreSkillCatalogHandlers({
    host: {
      list: notServed,
      read: notServed,
      listFiles: notServed,
      readFile: notServed,
      discover: notServed,
      ...(options.host ?? boundHost),
    },
    runs,
  });
  const gate =
    <P, R>(fn: (params: P, ctx: CanopyHandlerContext) => R) =>
    (params: P, ctx: CanopyHandlerContext): R => {
      assertSkillWritePeer(ctx);
      return active.run({ outcomeUnknown: false }, () => fn(params, ctx));
    };

  const storeDefs = CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS;
  const emptyResult = storeDefs['core.catalog.skill.cloudConsent.clear'].result;
  const linkRun = <Result extends CanopyJsonValue>(
    kind: DaemonSkillStoreWriteKind,
    context: CanopyHandlerContext,
    params: { _meta: { idempotencyKey: string } } & Record<string, unknown>,
    schema: { safeParse: (value: unknown) => { data?: Result } },
    effect: (abort: {
      readonly signal: AbortSignal;
      readonly beforeCommit: () => void;
    }) => Promise<Result>,
  ): Promise<Result> => {
    throwIfAborted(context);
    return runs.run({
      kind,
      context,
      params,
      codes: [SAVE_ERR[1], UNAVAIL_ERR[1]],
      keyReused: keyReusedConflict,
      decode: (outcome) => schema.safeParse(outcome).data ?? null,
      effect: async () => {
        throwIfAborted(context);
        const stop = new AbortController();
        let committed = false;
        const checkAbort = (): void => {
          if (!committed) throwIfAborted(context);
        };
        const onAbort = (): void => {
          if (!committed) stop.abort(context.signal.reason);
        };
        context.signal.addEventListener('abort', onAbort, { once: true });
        const beforeCommit = (): void => {
          if (committed) return;
          throwIfAborted(context);
          committed = true;
          context.markDispatched?.();
        };
        try {
          const result = await scoped(
            () => effect({ signal: stop.signal, beforeCommit }),
            stop.signal,
            checkAbort,
          );
          checkAbort();
          return result;
        } catch (error) {
          checkAbort();
          throw buildStoreError(
            error,
            classifyLinkError(
              error,
              active.getStore()?.outcomeUnknown === true,
            ),
          );
        } finally {
          context.signal.removeEventListener('abort', onAbort);
        }
      },
    });
  };
  const consentRun = (
    kind: DaemonSkillStoreWriteKind,
    context: CanopyHandlerContext,
    params: { _meta: { idempotencyKey: string } } & Record<string, unknown>,
    write: (
      store: skillWriter.CloudCopyConsentStore,
      beforeCommit: () => void,
    ) => void,
  ): Promise<Record<string, never>> =>
    linkRun(kind, context, params, emptyResult, (abort) =>
      skillWriter.runSkillMutation(() => {
        abort.signal.throwIfAborted();
        write(
          skillWriter.CloudCopyConsentStore.inSkillsRoot(
            skillPaths.getSkillsRootDir(),
          ),
          abort.beforeCommit,
        );
        return Promise.resolve({});
      }),
    );

  const orgCopyHandlers = createSkillOrgCopyHandlers({
    getSkillsRootDir: () => skillPaths.getSkillsRootDir(),
    getSourceDir: (sourceId) => skillPaths.getSourceDir(sourceId),
    runSkillMutation: (work) => skillWriter.runSkillMutation(work),
    writeFileAtomically: (file, data, opts) =>
      atomicFile.writeFileAtomically(file, data, opts),
  });

  const installErr: StoreErrSpec = [
    'unavailable',
    'core.catalog.skillInstallFailed',
    CATALOG_SKILL_REFUSAL_ERRORS['skill-install-failed'].message,
  ];
  const sourceInvalidErr: StoreErrSpec = [
    'invalid_argument',
    'core.catalog.skillSourceInvalid',
    CATALOG_SKILL_REFUSAL_ERRORS['skill-source-invalid'].message,
  ];

  const classifyPackageError = (
    error: unknown,
    outcomeUnknown: boolean,
  ): StoreErrSpec => {
    if (outcomeUnknown || error instanceof CanopyOperationError)
      return SAVE_ERR;
    if (error instanceof SkillHostRefusedError) {
      if (error.reason === 'denied' || error.reason === 'changed')
        return [
          ...CTX_ERR,
          error.reason === 'denied' ? 'access-removed' : 'context-mismatch',
        ];
      return error.reason === 'unavailable' ? UNAVAIL_ERR : SAVE_ERR;
    }
    const msg = error instanceof Error ? error.message : '';
    if (msg.startsWith('The skill store host has not bound '))
      return UNAVAIL_ERR;
    if (
      msg.startsWith('Invalid ') ||
      msg.startsWith('Skill package contains an unsafe path:') ||
      msg.startsWith('Skill package path escapes') ||
      msg.startsWith('Skill package source escapes') ||
      msg === 'Skill package path crosses a symbolic link'
    ) {
      return [...INVALID_ERR];
    }
    if (
      msg === 'Resource install origin cannot be replaced' ||
      msg.startsWith('Skill unavailable (')
    ) {
      return [...CTX_ERR];
    }
    return SAVE_ERR;
  };

  return defineRuntimeModule({
    name: 'core.catalog.skill.write',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        ...CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
        ...storeDefs,
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.catalog.skill.install': gate(h['core.catalog.skill.install']),
        'core.catalog.skill.update': gate(h['core.catalog.skill.update']),
        'core.catalog.skill.remove': gate(h['core.catalog.skill.remove']),
        'core.catalog.skill.custom.save': gate(
          h['core.catalog.skill.custom.save'],
        ),
        'core.catalog.skill.updates.check': gate(
          h['core.catalog.skill.updates.check'],
        ),
        'core.catalog.skill.raw.write': gate((params, context) => {
          const { publicShare: pub, replaceInstalled: rep } = params;
          if (params.sourceRemoteId !== null && !params.sourceRemoteId.trim())
            throw buildStoreError(undefined, INVALID_ERR);
          if (
            params.directLocal === true &&
            (params.sourceRemoteId !== null ||
              pub !== null ||
              rep !== null ||
              params.inCollection)
          ) {
            throw buildStoreError(undefined, INVALID_ERR);
          }
          throwIfAborted(context);
          const input: WriteRawSkillRequest = {
            skillName: params.skillName,
            rawSkill: params.rawSkill,
            inCollection: params.inCollection,
            ...(params.sourceRemoteId !== null && {
              sourceRemoteId: params.sourceRemoteId,
            }),
            ...(pub !== null && {
              publicShare:
                pub.collection !== null
                  ? { ...pub, collection: pub.collection }
                  : {
                      externalId: pub.externalId,
                      contentHash: pub.contentHash,
                    },
            }),
            ...(rep !== null && {
              replaceInstalled: (() => {
                const { expectedSourcePackageDigest: d, ...rest } = rep;
                return d !== null
                  ? { ...rest, expectedSourcePackageDigest: d }
                  : rest;
              })(),
            }),
          };
          return runs.run({
            kind: 'core.catalog.skill.raw.write',
            context,
            params,
            codes: [INVALID_ERR[1], CTX_ERR[1], SAVE_ERR[1], UNAVAIL_ERR[1]],
            keyReused: keyReusedConflict,
            decode: (o) =>
              CatalogSkillRawWriteResultSchema.safeParse(o).data ?? null,
            effect: async () => {
              throwIfAborted(context);
              const stop = new AbortController();
              let committed = false;
              const checkAbort = (): void => {
                if (!committed) throwIfAborted(context);
              };
              const onAbort = (): void => {
                if (!committed) stop.abort(context.signal.reason);
              };
              context.signal.addEventListener('abort', onAbort, { once: true });
              const beforeCommit = (): void => {
                if (committed) return;
                throwIfAborted(context);
                committed = true;
                context.markDispatched?.();
              };
              try {
                const written = await scoped(
                  () =>
                    params.directLocal === true
                      ? skillWriter.runSkillMutation(async () => {
                          checkAbort();
                          await skillWriter.assertNoPendingUninstall({
                            signal: stop.signal,
                            beforeCommit,
                          });
                          checkAbort();
                          const direct = skillWriter.writeRawSkill(
                            input,
                            beforeCommit,
                          );
                          // CAN-9911 SEC I3: a same-content folder this write
                          // reused is committed now, so no pending package
                          // rollback may remove it.
                          await adoptProvisionalSkillDirectoryUnlocked(
                            skillPaths.getSkillDir(
                              skillPaths.CUSTOM_SOURCE_ID,
                              direct.skillName,
                            ),
                          );
                          return { ...direct, subscriptionWarning: undefined };
                        })
                      : skillWriter.writeRawSkillForContext(input, {
                          signal: stop.signal,
                          beforeCommit,
                        }),
                  stop.signal,
                  checkAbort,
                );
                checkAbort();
                options.refreshInventory?.('skills:write-raw');
                return {
                  skillId: written.skillId,
                  skillName: written.skillName,
                  subscriptionWarning: written.subscriptionWarning ?? null,
                };
              } catch (error) {
                checkAbort();
                throw buildStoreError(
                  error,
                  classifyRawWriteError(
                    error,
                    active.getStore()?.outcomeUnknown === true,
                  ),
                );
              } finally {
                context.signal.removeEventListener('abort', onAbort);
              }
            },
          });
        }),
        'core.catalog.skill.installReporting': gate((params, context) => {
          throwIfAborted(context);
          return runs.run({
            kind: 'core.catalog.skill.installReporting',
            context,
            params,
            codes: [sourceInvalidErr[1], installErr[1], UNAVAIL_ERR[1]],
            keyReused: keyReusedConflict,
            decode: (o) =>
              CatalogSkillInstallReportingResultSchema.safeParse(o).data ??
              null,
            effect: async () => {
              throwIfAborted(context);
              // Every publish is a commit: the live lease and the deadline
              // are checked before each one, and the first marks the call
              // dispatched. Downloads stop at an abort.
              const stop = new AbortController();
              const onAbort = (): void => stop.abort(context.signal.reason);
              context.signal.addEventListener('abort', onAbort, { once: true });
              const beforeCommit = (): void => {
                throwIfAborted(context);
                context.markDispatched?.();
              };
              try {
                const result = await scoped(
                  () =>
                    // Queues itself: publication and lock writes share the
                    // store's queue (a nested turn would refuse).
                    skillWriter.installSkillsReporting(
                      params.source,
                      params.skillNames,
                      {
                        keepExisting: params.keepExisting,
                        signal: stop.signal,
                        beforeCommit,
                      },
                    ),
                  stop.signal,
                  () => throwIfAborted(context),
                );
                const outcomes = boundedOutcomes(result.data ?? []);
                if (!result.success) {
                  const errMsg = result.error ?? '';
                  const [kind, code, message] = errMsg.startsWith(
                    'Invalid source.',
                  )
                    ? sourceInvalidErr
                    : installErr;
                  if (outcomes.length > 0)
                    options.refreshInventory?.('skills:install');
                  // The skills already installed stay reported (replayed
                  // with the failure), so no caller marks them failed.
                  throw new CanopyOperationError(
                    {
                      kind,
                      code,
                      message,
                      ...(outcomes.length > 0 && {
                        details: { reason: 'partial', outcomes },
                      }),
                      retry: { kind: 'never' },
                    },
                    new SkillWriteServiceResultError(errMsg, result.appError),
                  );
                }
                options.refreshInventory?.('skills:install');
                return { outcomes };
              } catch (error) {
                if (error instanceof CanopyOperationError) throw error;
                throwIfAborted(context);
                throw buildStoreError(error, installErr);
              } finally {
                context.signal.removeEventListener('abort', onAbort);
              }
            },
          });
        }),
        'core.catalog.skill.remoteMetadata.write': gate((params, context) => {
          assertSafeLocalId(params.localId);
          const { accountId, publicLink, ownerName, ...required } =
            params.remote;
          const remote: ShareRemoteMetadata = {
            ...required,
            ...(accountId !== null && { accountId }),
            ...(publicLink !== null && { publicLink }),
            ...(ownerName !== null && { ownerName }),
          };
          return linkRun(
            'core.catalog.skill.remoteMetadata.write',
            context,
            params,
            emptyResult,
            async (abort) => {
              await skillWriter.writeSkillRemoteMetadata(
                params.localId,
                remote,
                // Electron captured a host stamp; map it into this log.
                skillWriter.skillLinkCursorAtStamp(params.linkSince),
                { replaceOnly: params.replaceOnly, ...abort },
              );
              return {};
            },
          );
        }),
        'core.catalog.skill.remoteMetadata.clear': gate((params, context) =>
          linkRun(
            'core.catalog.skill.remoteMetadata.clear',
            context,
            params,
            storeDefs['core.catalog.skill.remoteMetadata.clear'].result,
            async (abort) => ({
              cleared: Math.min(
                await skillWriter.clearSkillRemoteMetadataByRemoteId(
                  params.remoteId,
                  abort,
                ),
                100_000,
              ),
            }),
          ),
        ),
        'core.catalog.skill.cloudConsent.set': gate((params, context) => {
          assertSafeLocalId(params.localId);
          const { audience, sourceFingerprint, ...rest } = params.consent;
          const consent: CloudCopyConsent = {
            ...rest,
            ...(audience !== null && { audience }),
            ...(sourceFingerprint !== null && { sourceFingerprint }),
          };
          return consentRun(
            'core.catalog.skill.cloudConsent.set',
            context,
            params,
            (store, beforeCommit) =>
              store.set(params.localId, consent, beforeCommit),
          );
        }),
        'core.catalog.skill.cloudConsent.clear': gate((params, context) =>
          consentRun(
            'core.catalog.skill.cloudConsent.clear',
            context,
            params,
            (store, beforeCommit) =>
              store.clearByRemoteId(params.remoteId, beforeCommit),
          ),
        ),
        'core.catalog.skill.orgCopy.write': (params, context) =>
          orgCopyHandlers['core.catalog.skill.orgCopy.write'](params, context),
        'core.catalog.skill.orgCopy.remove': (params, context) =>
          orgCopyHandlers['core.catalog.skill.orgCopy.remove'](params, context),
        'core.catalog.skill.package.materialize': gate((params, context) => {
          throwIfAborted(context);
          return runs.run({
            kind: 'core.catalog.skill.package.materialize',
            context,
            params,
            codes: [INVALID_ERR[1], CTX_ERR[1], SAVE_ERR[1], UNAVAIL_ERR[1]],
            keyReused: keyReusedConflict,
            decode: (o) =>
              CatalogSkillPackageMaterializeResultSchema.safeParse(o).data ??
              null,
            effect: async () => {
              throwIfAborted(context);
              const stop = new AbortController();
              let committed = false;
              const checkAbort = (): void => {
                if (!committed) throwIfAborted(context);
              };
              const onAbort = (): void => {
                if (!committed) stop.abort(context.signal.reason);
              };
              context.signal.addEventListener('abort', onAbort, { once: true });
              const beforeCommit = (): void => {
                if (committed) return;
                throwIfAborted(context);
                committed = true;
                context.markDispatched?.();
              };
              try {
                const materialized = await scoped(
                  () =>
                    skillWriter.materializeSkillPackage({
                      packageDigest: params.packageDigest,
                      pipelineContentHash: params.pipelineContentHash,
                      resources: params.resources,
                      primarySkill: params.primarySkill,
                      reusableIds: params.reusableIds,
                      requireNoPendingUninstall:
                        params.requireNoPendingUninstall,
                      verifyStoredContext: params.verifyStoredContext,
                      signal: stop.signal,
                      beforeCommit,
                      ...(params.publishGateId !== null && {
                        beforePublish: (folders): Promise<void> =>
                          approvePackagePublishThroughPeer(
                            params.publishGateId ?? '',
                            folders,
                            ((): number | undefined => {
                              const at = Date.parse(
                                context.metadata.deadlineAt ?? '',
                              );
                              return Number.isFinite(at) ? at : undefined;
                            })(),
                          ),
                      }),
                      // The caller's deadline still stops the copy after the
                      // commit mark: reservations and copies roll back.
                      checkLive: () => throwIfAborted(context),
                    }),
                  stop.signal,
                  checkAbort,
                );
                checkAbort();
                options.refreshInventory?.('skills:package-install');
                return {
                  supportingFileCount: materialized.supportingFileCount,
                  installedSkills: materialized.installedSkills.map((s) => ({
                    name: s.name,
                    localName: s.localName,
                    resourceId: s.resourceId,
                  })),
                  uninstalledResourceLabels: [
                    ...materialized.uninstalledResourceLabels,
                  ],
                  keptLocalFiles: [...materialized.keptLocalFiles],
                  keptLocalFilesTruncated: materialized.keptLocalFilesTruncated,
                  reservedFolders: materialized.reservedFolders.map((f) => ({
                    resourceId: f.resourceId,
                    localName: f.localName,
                    created: f.created,
                    files: f.files.map((file) => ({
                      path: file.path,
                      sha256: file.sha256,
                    })),
                  })),
                  rollbackToken: materialized.rollbackToken,
                };
              } catch (error) {
                checkAbort();
                throw buildStoreError(
                  error,
                  classifyPackageError(
                    error,
                    active.getStore()?.outcomeUnknown === true,
                  ),
                );
              } finally {
                context.signal.removeEventListener('abort', onAbort);
              }
            },
          });
        }),
        'core.catalog.skill.package.rollback': gate((params, context) =>
          linkRun(
            'core.catalog.skill.package.rollback',
            context,
            params,
            CatalogSkillPackageRollbackResultSchema,
            async (abort) => {
              const res = await skillWriter.rollbackMaterializedSkillPackage(
                params.rollbackToken,
                abort,
              );
              if (res.rolledBack) {
                options.refreshInventory?.('skills:package-rollback');
              }
              return { rolledBack: res.rolledBack };
            },
          ),
        ),
        'core.catalog.skill.package.removeFolder': gate((params, context) => {
          throwIfAborted(context);
          return runs.run({
            kind: 'core.catalog.skill.package.removeFolder',
            context,
            params,
            codes: [INVALID_ERR[1], SAVE_ERR[1], UNAVAIL_ERR[1]],
            keyReused: keyReusedConflict,
            decode: (o) =>
              CatalogSkillPackageRemoveFolderResultSchema.safeParse(o).data ??
              null,
            effect: async () => {
              throwIfAborted(context);
              const stop = new AbortController();
              let committed = false;
              const checkAbort = (): void => {
                if (!committed) throwIfAborted(context);
              };
              const onAbort = (): void => {
                if (!committed) stop.abort(context.signal.reason);
              };
              context.signal.addEventListener('abort', onAbort, { once: true });
              const beforeCommit = (): void => {
                if (committed) return;
                throwIfAborted(context);
                committed = true;
                context.markDispatched?.();
              };
              try {
                const outcome = await scoped(
                  () =>
                    skillWriter.removeMaterializedSkillFolderInStore(
                      params.localName,
                      params.files,
                      { signal: stop.signal, beforeCommit },
                    ),
                  stop.signal,
                  checkAbort,
                );
                checkAbort();
                if (outcome === 'removed') {
                  options.refreshInventory?.('skills:package-remove');
                }
                return { outcome };
              } catch (error) {
                checkAbort();
                throw buildStoreError(
                  error,
                  classifyPackageError(
                    error,
                    active.getStore()?.outcomeUnknown === true,
                  ),
                );
              } finally {
                context.signal.removeEventListener('abort', onAbort);
              }
            },
          });
        }),
      },
      streams: {},
    },
  });
}

/*
 * CAN-9911: composed daemon skill writer bundle. Routes each daemon instance's
 * store and peer ports through AsyncLocalStorage so multiple daemons in the
 * same test process never collide on `configureSkillStoreHost`'s bind-once
 * guard.
 */

interface DaemonSkillRuntimeBinding {
  readonly store: Partial<SkillStoreHostPorts>;
  readonly service: SkillHostServicePorts;
  readonly peer: SkillStorePeerPorts;
}

const daemonSkillContext = new AsyncLocalStorage<DaemonSkillRuntimeBinding>();

/** Fails closed when the bound peer has no package gate. */
function approvePackagePublishThroughPeer(
  gateId: string,
  folders: readonly skillWriter.MaterializePublishFolder[],
  deadlineAtMs: number | undefined,
): Promise<void> {
  const { peer } = requireSkillContext();
  if (!peer.approvePackagePublish)
    throw new SkillHostRefusedError('unavailable');
  return peer.approvePackagePublish(gateId, folders, deadlineAtMs);
}

function requireSkillContext(): DaemonSkillRuntimeBinding {
  const ctx = daemonSkillContext.getStore();
  if (!ctx) {
    throw new Error(
      'The skill store host has not bound an active daemon context.',
    );
  }
  return ctx;
}

function requireStorePort<K extends keyof SkillStoreHostPorts>(
  name: K,
): NonNullable<SkillStoreHostPorts[K]> {
  const port = requireSkillContext().store[name];
  if (!port) {
    throw new Error(`The skill store host has not bound ${String(name)}.`);
  }
  return port;
}

const routerStorePorts: Partial<SkillStoreHostPorts> = {
  dataDir: () => requireStorePort('dataDir')(),
  platform: () => requireStorePort('platform')(),
  brand: () => requireStorePort('brand')(),
  bundledSkillsDir: () => requireStorePort('bundledSkillsDir')(),
  bundledSkillDir: (name) => requireStorePort('bundledSkillDir')(name),
  logWarn: (message, context) => requireStorePort('logWarn')(message, context),
  writeFileAtomically: (target, data, opts) =>
    requireStorePort('writeFileAtomically')(target, data, opts),
  writeFileAtomicallySync: (target, data, opts) =>
    requireStorePort('writeFileAtomicallySync')(target, data, opts),
  syncDirectory: (directory) => requireStorePort('syncDirectory')(directory),
  syncTreeDurably: (root) => requireStorePort('syncTreeDurably')(root),
  httpsGetBuffer: (url, opts) => requireStorePort('httpsGetBuffer')(url, opts),
  parseFrontmatter: (content) => requireStorePort('parseFrontmatter')(content),
  parseFrontmatterAndBody: (raw) =>
    requireStorePort('parseFrontmatterAndBody')(raw),
  safeReadText: (filePath) => requireStorePort('safeReadText')(filePath),
  parseGitHubSource: (input) => requireStorePort('parseGitHubSource')(input),
  getCustomSkillNameValidationError: (name) =>
    requireStorePort('getCustomSkillNameValidationError')(name),
  getSkillFilePathValidationError: (filePath) =>
    requireStorePort('getSkillFilePathValidationError')(filePath),
  getGitHubToken: () => requireStorePort('getGitHubToken')(),
  fetchGitHubTree: (owner, repo, token, branch, signal) =>
    requireStorePort('fetchGitHubTree')(owner, repo, token, branch, signal),
  discoverSkillsFromGitHub: (owner, repo, branch, subPath, signal) =>
    requireStorePort('discoverSkillsFromGitHub')(
      owner,
      repo,
      branch,
      subPath,
      signal,
    ),
};

const routerServicePorts: SkillHostServicePorts = {
  fetchRiskAssessment: (source, skillNames) =>
    requireSkillContext().service.fetchRiskAssessment(source, skillNames),
  skillContextSnapshot: () =>
    requireSkillContext().service.skillContextSnapshot(),
  assertSkillContextSnapshot: (snapshot) =>
    requireSkillContext().service.assertSkillContextSnapshot(snapshot),
  assertStoredSkillContext: (...args) =>
    requireSkillContext().service.assertStoredSkillContext(...args),
  getSharedSkillInstallIds: (remoteId, primaryOnly) =>
    requireSkillContext().service.getSharedSkillInstallIds(
      remoteId,
      primaryOnly,
    ),
  prepareSkillUninstall: (localId, context) =>
    requireSkillContext().service.prepareSkillUninstall(localId, context),
  recordSkillRemoval: (binding, localId) =>
    requireSkillContext().service.recordSkillRemoval(binding, localId),
  hasSkillInstallReceipt: (localId) =>
    requireSkillContext().service.hasSkillInstallReceipt(localId),
  isSkillOriginPlan: (value): value is SkillOriginPlan =>
    requireSkillContext().service.isSkillOriginPlan(value),
  planSkillInstallOriginCopy: (source, destination) =>
    requireSkillContext().service.planSkillInstallOriginCopy(
      source,
      destination,
    ),
  skillOriginBinding: (plan) =>
    requireSkillContext().service.skillOriginBinding(plan),
  skillOriginSnapshot: (localId) =>
    requireSkillContext().service.skillOriginSnapshot(localId),
  applySkillInstallOriginCopy: (plan) =>
    requireSkillContext().service.applySkillInstallOriginCopy(plan),
  undoSkillInstallOriginCopy: (plan) =>
    requireSkillContext().service.undoSkillInstallOriginCopy(plan),
  recordSharedItemLocalUninstallDurably: (input) =>
    requireSkillContext().service.recordSharedItemLocalUninstallDurably(input),
};

const routerPeerPorts: SkillStorePeerPorts = {
  skillResourceContextEnabled: () =>
    requireSkillContext().peer.skillResourceContextEnabled(),
  isInstalledSkillSourceId: (sourceId, provenance) =>
    requireSkillContext().peer.isInstalledSkillSourceId(sourceId, provenance),
  reportInstallFailure: (error, source) =>
    requireSkillContext().peer.reportInstallFailure(error, source),
  recordSharedItemInstall: (input) =>
    requireSkillContext().peer.recordSharedItemInstall(input),
  getSharedSkill: (skillId) =>
    requireSkillContext().peer.getSharedSkill(skillId),
  recordSharedSkillInstall: (...args) =>
    requireSkillContext().peer.recordSharedSkillInstall(...args),
  getPublicSkillShareSnapshot: (externalId) =>
    requireSkillContext().peer.getPublicSkillShareSnapshot(externalId),
  getPublicCollectionShareSnapshot: (externalId, skillId) =>
    requireSkillContext().peer.getPublicCollectionShareSnapshot(
      externalId,
      skillId,
    ),
};

function ensureDaemonSkillStoreRouterBound(): void {
  if (skillStorePeer() === routerPeerPorts) return;
  // Another owner (Electron main, when a test runs the daemon in its
  // process) already holds the host: the router applies inside daemon
  // operations only, and main's binding everywhere else.
  if (skillStoreHostIsBound()) {
    overlaySkillStoreHost(
      { ...routerStorePorts, ...routerServicePorts },
      routerPeerPorts,
      () => daemonSkillContext.getStore() !== undefined,
    );
    return;
  }
  configureSkillStoreHost({
    ...routerStorePorts,
    ...routerServicePorts,
  });
  configureSkillStorePeer(routerPeerPorts);
}

export const DAEMON_SKILL_WRITE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS),
];

export interface DaemonSkillWriteBundle {
  readonly writeModule: RuntimeModule;
  readonly hostModule: RuntimeModule;
  readonly channel: SkillHostChannel;
  /** Internal daemon-side port for Collection package install & shared update (CAN-9911 L5). */
  readonly collectionPort: DaemonSkillCollectionPort;
}

/**
 * Composes core-daemon's sole `<data>/skills` writer module and its peer
 * `core.catalog.skillHost.{requests,respond}` channel for `createCoreDaemon`.
 */
export function createDaemonSkillWriteBundle(options: {
  readonly store: DaemonSkillStoreInputs;
  readonly operations: OperationServicePort;
  readonly refreshInventory?: (reason: string) => void;
}): DaemonSkillWriteBundle {
  ensureDaemonSkillStoreRouterBound();
  const channel = createSkillHostChannel();
  const storePorts = daemonSkillStorePorts(options.store);
  const { service, peer } = skillHostServicePorts(
    channel,
    options.store.logWarn,
  );
  const binding: DaemonSkillRuntimeBinding = {
    store: storePorts,
    service,
    peer,
  };
  // The daemon owns `<data>/skills`: it alone migrates a v1 lock and recovers
  // interrupted saves and uninstalls, under its mutation queue. Electron main
  // lists without side effects, so the pass runs here once at startup.
  // A background recovery changes what the list shows: refresh it (FU-L5-S5A-1 (3)).
  skillWriter.claimSkillStoreMaintenance(() =>
    options.refreshInventory?.('skills:recovered'),
  );
  void daemonSkillContext
    .run(binding, () => skillWriter.recoverSkillStore())
    .catch((error: unknown) => {
      options.store.logWarn('[skills] Skill store recovery failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
  const runs = createDaemonSkillWriteRuns({
    operations: options.operations,
    ownerRegistered: true,
    storeDomainRegistered: false,
  });
  const rawModule = createDaemonSkillCatalogWrites({
    runs,
    ...(options.refreshInventory && {
      refreshInventory: options.refreshInventory,
    }),
  });
  const wrappedInstructions: Record<
    string,
    (params: never, context: CanopyHandlerContext) => Promise<unknown>
  > = {};
  for (const [name, handler] of Object.entries(
    rawModule.handlers.instructions,
  )) {
    wrappedInstructions[name] = async (params, context): Promise<unknown> =>
      await daemonSkillContext.run(binding, () => handler(params, context));
  }
  const writeModule: RuntimeModule = {
    ...rawModule,
    handlers: {
      ...rawModule.handlers,
      instructions: wrappedInstructions,
    },
  };
  const hostModule = defineRuntimeModule({
    name: 'core.catalog.skillHost',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: channel.handlers.instructions,
      streams: channel.handlers.streams,
    },
  });
  let collectionOpId = 0;
  const collectionPort: DaemonSkillCollectionPort = {
    materializePackage: async (input) => {
      const materialized = await daemonSkillContext.run(binding, () =>
        skillWriter.materializeSkillPackage({
          ...input,
          trackProvisionalOwnership: true,
        }),
      );
      options.refreshInventory?.('collections:package-install');
      return materialized;
    },
    commitPackage: async (rollbackToken) => {
      await daemonSkillContext.run(binding, () =>
        commitMaterializedSkillPackage(rollbackToken),
      );
    },
    rollbackPackage: async (rollbackToken, signal) => {
      const rolled = await daemonSkillContext.run(binding, () =>
        skillWriter.rollbackMaterializedSkillPackage(
          rollbackToken,
          signal ? { signal } : undefined,
        ),
      );
      if (rolled.rolledBack) {
        options.refreshInventory?.('collections:package-rollback');
      }
      return rolled;
    },
    writeRawSkill: async (input, signal, hooks) => {
      // CAN-9911 I-R2.1 / SEC I1 / I-R2.4: run the pending-uninstall check,
      // caller context fence recheck, raw write, and on-disk readback inside
      // one queued turn, returning reversible rollback/commit hooks for any
      // newly created folder (never removing a pre-existing identical skill).
      const result = await daemonSkillContext.run(binding, () =>
        skillWriter.runSkillMutation(async () => {
          signal?.throwIfAborted();
          await hooks?.beforeCommit?.();
          await skillWriter.assertNoPendingUninstall(
            signal ? { signal } : undefined,
          );
          signal?.throwIfAborted();
          await hooks?.beforeCommit?.();
          // SEC C1: the identities listed before the write, so a reuse is
          // told from a creation by the folder itself, whatever its spelling
          // (a case-insensitive volume reuses `Team-Skill` for `team-skill`).
          const sourceDir = skillPaths.getSourceDir(
            skillPaths.CUSTOM_SOURCE_ID,
          );
          const listedBefore = new Set<string>();
          let names: string[] = [];
          try {
            names = await readdir(sourceDir);
          } catch (error) {
            // Structural: fs errors may come from another realm.
            if (
              typeof error !== 'object' ||
              error === null ||
              !('code' in error) ||
              error.code !== 'ENOENT'
            )
              throw error;
          }
          for (const name of names) {
            const stat = await lstat(path.join(sourceDir, name), {
              bigint: true,
            });
            listedBefore.add(`${stat.dev}:${stat.ino}`);
          }
          const written = skillWriter.writeRawSkill(input);
          const skillDir = skillPaths.getSkillDir(
            skillPaths.CUSTOM_SOURCE_ID,
            written.skillName,
          );
          const writtenStat = await lstat(skillDir, { bigint: true });
          const created =
            writtenStat.ino !== 0n &&
            !listedBefore.has(`${writtenStat.dev}:${writtenStat.ino}`);
          const rawSkill = await readFile(
            path.join(skillDir, 'SKILL.md'),
            'utf8',
          );
          // A reused folder is never this write's to remove, and no other
          // pending install's rollback may remove it now that this one uses it.
          if (!created || !hooks?.deferAdopt) {
            await adoptProvisionalSkillDirectoryUnlocked(skillDir);
          }
          // A new folder stays claimed (provisional, so no package install
          // reuses it) until the caller settles; its rollback removes only
          // the SKILL.md written here and the then-empty folder.
          const claim =
            created && hooks?.deferAdopt
              ? await claimCreatedRawSkillFolderUnlocked(skillDir)
              : null;
          const commit =
            claim !== null
              ? async (): Promise<void> => {
                  await daemonSkillContext.run(binding, () =>
                    commitMaterializedSkillPackage(claim),
                  );
                }
              : undefined;
          const rollback =
            claim !== null
              ? async (): Promise<void> => {
                  const rolled = await daemonSkillContext.run(binding, () =>
                    rollbackMaterializedSkillPackage(claim),
                  );
                  if (!rolled.rolledBack)
                    throw new Error(
                      `The new skill folder "${written.skillName}" changed, so it was kept.`,
                    );
                }
              : undefined;
          return {
            skillId: written.skillId,
            skillName: written.skillName,
            rawSkill,
            ...(commit ? { commit } : {}),
            ...(rollback ? { rollback } : {}),
          };
        }),
      );
      options.refreshInventory?.('collections:apply-shared-update');
      return result;
    },
    installSkills: async (source, skillNames, abort) => {
      const installed = await daemonSkillContext.run(binding, () =>
        runSkillHostOperation(
          {
            parentId: ++collectionOpId,
            ...(abort?.signal && { signal: abort.signal }),
          },
          () => skillWriter.installSkills(source, skillNames, abort),
        ),
      );
      if (installed.success) {
        options.refreshInventory?.('collections:apply-shared-update');
      }
      return installed;
    },
    loadSkills: () =>
      daemonSkillContext.run(binding, () => skillWriter.loadSkills()),
    readRawSkill: (skillId, signal) =>
      daemonSkillContext.run(binding, () =>
        runSkillHostOperation(
          {
            parentId: ++collectionOpId,
            ...(signal && { signal }),
          },
          () => skillWriter.readRawSkill(skillId),
        ),
      ),
  };
  return { writeModule, hostModule, channel, collectionPort };
}
