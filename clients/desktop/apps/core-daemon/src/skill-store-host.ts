import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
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
import * as skillService from '@canopy/core-runtime/node/catalog/skill-store/skill-writer';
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
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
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
import { createGitHubCliTokenRun } from './github-cli-credential';
import type {
  SkillHostChannel,
  SkillHostMethod,
  SkillHostParams,
  SkillHostRefusalReason,
} from './skill-host-channel';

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

/**
 * Resolves the GitHub token for daemon skill reads: validated `GITHUB_TOKEN`
 * or `GH_TOKEN` from the daemon environment, else the bundled `gh auth token`
 * (no shell, launch allowlist env, bounded in time). Never logged or returned.
 */
export function daemonSkillGitHubToken(
  environment: Readonly<Record<string, string | undefined>>,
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
      const candidate = environment[key]?.trim();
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
    // Only the GitHub token the installer sets is carried, to its own host.
    httpsGetBuffer: (url, options) => {
      const authorization = options?.headers?.Authorization;
      const token = authorization?.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : authorization?.startsWith('token ')
          ? authorization.slice('token '.length)
          : null;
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

export function skillHostServicePorts(channel: SkillHostChannel): {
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
    options: { readonly signal?: AbortSignal; readonly undoFor?: number } = {},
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
      const asked = [...new Set(skillNames)]
        .filter(
          (name) =>
            !PROTOTYPE_NAMES.has(name) &&
            carries('fetchRiskAssessment', { source, skillNames: [name] }),
        )
        .slice(0, CATALOG_SKILL_SOURCE_MAX_SKILLS);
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
      const binding = await ask('prepareSkillUninstall', {
        localId,
        context,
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
]);

/* CAN-9911 PR3a-2e: isolated ledger registration and unrouted store-write handlers. */

export const DAEMON_SKILL_STORE_WRITE_DOMAIN = 'core.catalog.skillStore';
export const DAEMON_SKILL_STORE_WRITE_KINDS = [
  'core.catalog.skill.raw.write',
  'core.catalog.skill.remoteMetadata.write',
  'core.catalog.skill.remoteMetadata.clear',
  'core.catalog.skill.cloudConsent.set',
  'core.catalog.skill.cloudConsent.clear',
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
}): CatalogMutationRuns<DaemonSkillCatalogMutationKind> {
  const runs = new CatalogMutationRuns<DaemonSkillCatalogMutationKind>(options);
  if (!options.ownerRegistered)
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
  ): Promise<T> =>
    runSkillHostOperation(
      {
        parentId: ++nextParentId,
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
          skillService.installSkills(source, [...skillNames], abort),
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
          skillService.updateSkill(ref.sourceId, ref.skillName, abort),
        );
        options.refreshInventory?.('skills:update');
      }, abort?.signal),

    remove: (ref) =>
      scoped(async () => {
        const localId = `${ref.sourceId}/${ref.skillName}`;
        await guardWriteContext('remove', localId);
        await invokeWrite('remove', () =>
          // Checked again after the uninstall reads the folder, before rename.
          skillService.removeSkillForContext(
            ref.sourceId,
            ref.skillName,
            undefined,
            () => assertStoredSkillContext(localId),
          ),
        );
        options.refreshInventory?.('skills:remove');
      }),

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
            skillService.saveCustomSkill({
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
            skillService.checkUpdates(undefined, abort),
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
      store: skillService.CloudCopyConsentStore,
      beforeCommit: () => void,
    ) => void,
  ): Promise<Record<string, never>> =>
    linkRun(kind, context, params, emptyResult, (abort) =>
      skillService.runSkillMutation(() => {
        abort.signal.throwIfAborted();
        write(
          skillService.CloudCopyConsentStore.inSkillsRoot(
            skillPaths.getSkillsRootDir(),
          ),
          abort.beforeCommit,
        );
        return Promise.resolve({});
      }),
    );

  return defineRuntimeModule({
    name: 'core.catalog.skill.write',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        ...CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
        'core.catalog.skill.raw.write':
          storeDefs['core.catalog.skill.raw.write'],
        'core.catalog.skill.remoteMetadata.write':
          storeDefs['core.catalog.skill.remoteMetadata.write'],
        'core.catalog.skill.remoteMetadata.clear':
          storeDefs['core.catalog.skill.remoteMetadata.clear'],
        'core.catalog.skill.cloudConsent.set':
          storeDefs['core.catalog.skill.cloudConsent.set'],
        'core.catalog.skill.cloudConsent.clear':
          storeDefs['core.catalog.skill.cloudConsent.clear'],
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
                      ? skillService.runSkillMutation(async () => {
                          checkAbort();
                          await skillService.assertNoPendingUninstall({
                            signal: stop.signal,
                            beforeCommit,
                          });
                          checkAbort();
                          return {
                            ...skillService.writeRawSkill(input, beforeCommit),
                            subscriptionWarning: undefined,
                          };
                        })
                      : skillService.writeRawSkillForContext(input, {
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
              await skillService.writeSkillRemoteMetadata(
                params.localId,
                remote,
                params.linkSince,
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
                await skillService.clearSkillRemoteMetadataByRemoteId(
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
      },
      streams: {},
    },
  });
}
