import { constants } from 'node:fs';
import { copyFile, link, lstat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CoreWorkspaceCreateResultSchema,
  type CoreWorkspaceCreateParams,
  type CoreWorkspaceCreateResult,
  type CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { normalizeRemoteUrl } from '@canopy/protocol/repository-remote-url';
import { getDefaultWorkspaceClaudeMd } from '@canopy/protocol/workspace-templates';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { afterW5Apply } from '../commit-scope';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  isSafeWorkspaceId,
  isValidId,
  slugify,
  uniqueId,
} from '../../identifiers';
import {
  createRepositorySelectionReader,
  identitiesMatch,
  type CoreWorkspaceAdhocJoinOptionsModuleOptions,
  type RepoIdentity,
  type RepositorySelectionReader,
} from '../../workspace/adhoc-join-options';
import { createRelativeAliasExclusive } from '../../workspace/instruction-files';
import {
  createW5CompositionLocks,
  type W5CompositionPaths,
} from '../composition-operation';
import type { W5CommitLogFileStore } from '../commit-log-file-store';
import {
  projectW5HostPathFingerprint,
  type W5HostPathFlavor,
} from '../host-path-fingerprint';
import {
  createW5KeyedOperationRunner,
  type W5ReceiptStore,
  type W5KeyedAttempt,
} from '../keyed-operation';
import type { W5StorageBinding } from '../storage-binding';
import type { StoredWorkspaceIndexRepository } from '../workspace-index-repository';
import type { WorkspaceManifestRepository } from '../workspace-manifest-repository';
import type { W5DaemonMetadataBinding } from './daemon-binding';
import { w5DaemonReceiptCaller } from './receipt-caller';

type Selection = NonNullable<
  CanopyRequestMetadata['temporaryRepositorySelection']
>;
export type TemporaryProjectReads =
  CoreWorkspaceAdhocJoinOptionsModuleOptions & {
    readonly os: PlatformOperatingSystem;
  };
interface TemporaryCreateHost {
  root: string;
  flavor: W5HostPathFlavor;
  paths: W5CompositionPaths;
  store: W5CommitLogFileStore;
  receipts: () => W5ReceiptStore;
  storage: W5StorageBinding;
  index: StoredWorkspaceIndexRepository;
  manifest: WorkspaceManifestRepository;
  list: W5DaemonMetadataBinding['worktreeList'];
  reads: TemporaryProjectReads;
  createFailed: (
    error: unknown,
    decided: boolean,
    attempt: W5KeyedAttempt,
  ) => never;
  isOccupied: (path: string) => Promise<boolean>;
}

function invalid(message: string): never {
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function occupied(): never {
  throw new CanopyOperationError({
    kind: 'conflict',
    message: 'The selected project ID is already in use.',
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
}

function checkActive(context: CanopyHandlerContext): void {
  const deadline = context.metadata.deadlineAt;
  const expired = deadline !== undefined && Date.parse(deadline) <= Date.now();
  if (expired || context.signal.aborted)
    throw new CanopyOperationError({
      kind: expired ? 'deadline_exceeded' : 'cancelled',
      message: 'Temporary project creation was cancelled.',
      retry: { kind: 'same_idempotency_key' },
    });
}

function identityKey(identity: RepoIdentity): string {
  const remote =
    identity.kind === 'remote' && normalizeRemoteUrl(identity.remoteUrl);
  return remote ? `remote:${remote}` : `path:${identity.repoPath}`;
}

async function resolveSelection(
  reader: RepositorySelectionReader,
  selection: Selection,
  signal: AbortSignal,
): Promise<{
  keys: string[];
  reuse?: NonNullable<CoreWorkspaceCreateResult['workspace']>;
}> {
  const identities = await Promise.all(
    selection.repos.map((repo) =>
      reader.resolveRepoIdentity(repo.path, undefined, signal),
    ),
  );
  if (
    identities.some((identity, i) =>
      identities.slice(0, i).some((other) => identitiesMatch(identity, other)),
    )
  )
    invalid('Selected repositories must be unique');
  const keys = identities.map(identityKey).sort();
  const matches = (other: readonly string[]): boolean =>
    other.length === keys.length &&
    [...other].sort().every((key, i) => keys[i] === key);
  // A single project wins over a saved combination, then an empty temporary
  // combination can be reused even though it is hidden from the join menu.
  const items = await reader.list(signal, true);
  for (const kind of ['single', 'saved', 'temporary']) {
    for (const item of items) {
      if (item.type === 'cowork') continue;
      const single = item.type === 'single-repo';
      if (single && keys.length !== 1) continue;
      if (kind !== (single ? 'single' : item.temporary ? 'temporary' : 'saved'))
        continue;
      if (
        !(
          item.temporary &&
          item.temporaryRepoIdentityKeys &&
          matches(item.temporaryRepoIdentityKeys)
        ) &&
        !matches(
          (await reader.resolveWorkspaceIdentities(item, signal)).map(
            identityKey,
          ),
        )
      )
        continue;
      return {
        keys,
        reuse: {
          workspaceId: item.id,
          name: item.name,
          kind: single ? 'single_repo' : 'multi_repo',
          temporary: item.temporary,
          repositories: item.repos.map((repo) => ({
            repoId: repo.id,
            name: repo.name,
            remoteUrl: null,
            branch: null,
            headSha: null,
          })),
        },
      };
    }
  }
  return { keys };
}

async function scaffold(
  directory: string,
  name: string,
  os: PlatformOperatingSystem,
): Promise<void> {
  if (!(await lstat(directory)).isDirectory()) occupied();
  await writeFile(
    join(directory, 'CLAUDE.md'),
    getDefaultWorkspaceClaudeMd(name),
    { flag: 'wx' },
  );
  await createRelativeAliasExclusive(
    join(directory, 'AGENTS.md'),
    'CLAUDE.md',
    os,
    {
      hardLink: link,
      symlink,
      copyFileExclusive: (source, target) =>
        copyFile(source, target, constants.COPYFILE_EXCL),
    },
    { allowWindowsCompatibilityFallback: true },
  );
}

export type TemporaryCreate = (
  params: CoreWorkspaceCreateParams,
  selection: Selection,
  context: CanopyHandlerContext,
) => Promise<CoreWorkspaceCreateResult>;

/** One selection per proven desktop peer, serialized through lookup and publication. */
export function createTemporaryProjectCommand(
  host: TemporaryCreateHost,
): TemporaryCreate {
  const reader = createRepositorySelectionReader(host.reads, true);
  const locks = createW5CompositionLocks(host.paths);
  let tail = Promise.resolve();
  const create: TemporaryCreate = async (params, selection, context) => {
    const { proposedId: id } = selection;
    if (
      !params.name.trim() ||
      selection.repos.some((repo) => !repo.name.trim())
    )
      invalid('Project and repository names are required.');
    if (
      !isValidId(id) ||
      !isSafeWorkspaceId(id) ||
      classifyChatScopeProject(id) !== 'workspace'
    )
      invalid('Invalid temporary project ID.');
    const key = context.metadata.idempotencyKey;
    if (!key) invalid('An idempotency key is required.');
    const fingerprints = selection.repos.map((repo) => {
      try {
        return {
          name: repo.name,
          path: projectW5HostPathFingerprint(repo.path, host.flavor),
        };
      } catch {
        return invalid('Repository paths must be absolute');
      }
    });
    let plan: Awaited<ReturnType<typeof resolveSelection>> | undefined;
    const directory = join(host.root, id);
    const receipts = host.receipts();
    const run = createW5KeyedOperationRunner({
      getReceiptStore: (): W5ReceiptStore => ({
        lookupReceipt: (receipt) => receipts.lookupReceipt(receipt),
        releaseReservation: (reservation) =>
          receipts.releaseReservation(reservation),
        markReservationRecoveryRequired: (reservation, failure) =>
          receipts.markReservationRecoveryRequired(reservation, failure),
        reserve: (input) =>
          receipts.reserve(
            plan?.reuse
              ? input
              : {
                  ...input,
                  workspaceIdentity: id,
                  diagnostics: {
                    kind: 'local-workspace-create',
                    workspaceId: id,
                    ownedPaths: [directory],
                    phase: 'before-canonical-commit',
                  },
                },
          ),
      }),
    });
    return host.storage.admit(host.storage.project, () =>
      run<CoreWorkspaceCreateResult>(
        {
          caller: w5DaemonReceiptCaller(
            context.caller.principalId,
            'temporary_from_repos',
          ),
          operation: 'core.workspace.create',
          idempotencyKey: key,
          parameters: {
            name: params.name,
            source: params.source,
            id,
            repos: fingerprints,
          },
          admit: async () => {
            checkActive(context);
            plan = await resolveSelection(reader, selection, context.signal);
            checkActive(context);
          },
          isPreEffectRefusal: () => false,
        },
        (outcome) => CoreWorkspaceCreateResultSchema.parse(outcome),
        async (commit, attempt) => {
          let dispatched = false;
          try {
            if (!plan) throw new Error('Temporary selection was not admitted.');
            const { reuse, keys } = plan;
            const ids = new Set<string>();
            const repos = selection.repos.map(({ name, path }) => {
              const repoId = uniqueId(slugify(name) || 'repo', ids);
              ids.add(repoId);
              return { id: repoId, name, repoPath: path };
            });
            const outcome = CoreWorkspaceCreateResultSchema.parse({
              operation: null,
              workspace: reuse ?? {
                workspaceId: id,
                name: params.name,
                kind: 'multi_repo',
                temporary: true,
                repositories: repos.map((repo) => ({
                  repoId: repo.id,
                  name: repo.name,
                  remoteUrl: null,
                  branch: null,
                  headSha: null,
                })),
              },
            });
            checkActive(context);
            if (!reuse && (await host.isOccupied(directory))) occupied();
            // W5 creates the directory itself. No mkdir or sidecar precedes the
            // identity reservation, cancellation check and atomic record decision.
            await host.store.withCommit(
              {
                ...commit,
                outcome,
                locks: reuse
                  ? []
                  : locks({ index: true, manifests: [id], lists: [id] }),
                beforeDecision: () => {
                  checkActive(context);
                  context.markDispatched?.();
                  dispatched = true;
                  commit.beforeDecision?.();
                },
              },
              async () => {
                if (reuse) return;
                await host.index.update(
                  ({ authority, entries, unreadableRowIds }) => {
                    if (
                      (authority !== 'ok' && authority !== 'absent') ||
                      unreadableRowIds?.includes(id) ||
                      entries.some((row) => row.id === id)
                    )
                      occupied();
                    const order = entries.length;
                    return {
                      result: undefined,
                      entries: [
                        ...entries,
                        {
                          id,
                          name: params.name,
                          type: 'multi-repo',
                          collapsed: false,
                          order,
                          color: PROJECT_COLORS[order % PROJECT_COLORS.length],
                        },
                      ],
                    };
                  },
                );
                await host.manifest.serialize(id, async () => {
                  const previous = await host.manifest.read(id);
                  if (previous.authority !== 'absent') occupied();
                  await host.manifest.replaceDocument(
                    id,
                    {
                      version: 1,
                      type: 'multi-repo',
                      repos,
                      temporary: true,
                      alwaysShow: false,
                      temporaryRepoIdentityKeys: keys,
                    },
                    previous,
                  );
                });
                const previous = await host.list.read(id);
                if (previous.authority !== 'absent') occupied();
                await host.list.replace(id, [], previous);
                // Keep all three W5 locks until the project instructions exist.
                // Exclusive creation never replaces an existing instruction.
                await afterW5Apply(() =>
                  scaffold(directory, params.name, host.reads.os),
                );
              },
            );
            return outcome;
          } catch (error) {
            return host.createFailed(error, dispatched, attempt);
          }
        },
      ),
    );
  };
  return (params, selection, context) => {
    const pending = tail.then(() => create(params, selection, context));
    tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };
}
