import { createHash } from 'node:crypto';
import { isSafeWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import { isWithin } from '@canopy/core-runtime/node/relocation/transition';
import { resolveSecureDataDir } from '@canopy/core-runtime/node/secure-data-dir';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { readLocalSandboxEnabled } from './labs-choice';
import { resolveLocalSandboxDisposition } from './settings';
import { opendir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { flushDirectory } from '../directory-flush';
import { withW5ProcessFileLocks } from '../w5-process-file-lock';
import {
  isSandboxCredentialLocation,
  sandboxHomeCredentialLocations,
  sandboxPathContains,
} from './credential-locations';
import {
  canonicalSandboxPath,
  canonicalSandboxProtectedPath,
  LocalSandboxStateError,
  readSandboxJson,
  replaceSandboxJson,
  sandboxStateFile,
  sandboxStateOperation,
  statSandboxPath,
} from './state-files';
import {
  sandboxAccessList,
  sandboxBindings,
  sandboxEntry,
  sandboxEnvironment,
  sandboxOwner,
  sandboxId,
  sandboxProjectId,
  type SandboxAccessEntry,
  type SandboxBinding,
  type SandboxEnvironment,
  type SandboxOwner,
} from './store-contracts';

const MAX_STATE_BYTES = 8 * 1024 * 1024;

export { LocalSandboxStateError } from './state-files';

export async function relocateSandboxEnvironmentRoots(
  source: string,
  destination: string,
  workingRoot: string,
  verifyOnly = false,
): Promise<void> {
  if (
    isWithin(source, workingRoot) ||
    (await realpath(workingRoot)) !== workingRoot
  )
    throw new Error(
      'Sandbox root repair requires a canonical destination, never the source.',
    );

  const base = ['local-sandbox', 'environments'];
  const directory = dirname(
    await sandboxStateFile(workingRoot, [...base, 'environment.json']),
  );
  if (!(await statSandboxPath(directory))) return;
  for (const id of await readdir(directory)) {
    if (!sandboxId(id)) continue;
    const file = await sandboxStateFile(workingRoot, [
      'local-sandbox',
      ...environmentPath(id),
    ]);
    const raw = await readSandboxJson(file, MAX_STATE_BYTES);
    if (raw === undefined) continue;
    const environment = check(sandboxEnvironment, raw);
    if (environment.id !== id)
      throw new Error(
        'Sandbox environment identity does not match its directory.',
      );
    if (!environment.roots.some(({ path }) => isWithin(source, path))) continue;
    if (verifyOnly)
      throw new Error('Sandbox environment roots still require relocation.');
    await replaceSandboxJson(
      file,
      {
        ...environment,
        roots: environment.roots.map((root) =>
          isWithin(source, root.path)
            ? { ...root, path: join(destination, relative(source, root.path)) }
            : root,
        ),
      },
      MAX_STATE_BYTES,
    );
  }
}

export function readSandboxWorktree(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<{ createdAt: string; rootDir: string }> {
  return sandboxStateOperation(async () => {
    const readers = createW5RecordImageReaders({
      root: () => join(dataRoot, 'workspaces'),
      store: { read: readNodeW5File },
    });
    const read = await readers
      .worktrees((row) => row)
      .read(check(sandboxProjectId, projectId));
    const matches =
      read.authority === 'ok'
        ? read.worktrees.filter((row) => row.uuid === worktreeId)
        : [];
    const worktree = matches.length === 1 ? matches[0] : undefined;
    if (!worktree?.createdAt)
      throw new LocalSandboxStateError(
        'sandbox_worktree_required',
        'Choose a registered worktree to run this workflow with Local sandbox.',
      );
    // The project's manifest names the directory holding its checkouts.
    const manifest = await readers.manifest().read(projectId);
    return {
      createdAt: worktree.createdAt,
      rootDir: join(
        dataRoot,
        'workspaces',
        projectId,
        worktreeCheckoutRootOfManifest(
          manifest.authority === 'ok' ? manifest.document : undefined,
        ),
        worktree.displayName,
      ),
    };
  });
}

export async function readSandboxWorktreeCreatedAt(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<string> {
  return (await readSandboxWorktree(dataRoot, projectId, worktreeId)).createdAt;
}

export async function bindLocalSandboxOwner(
  dataRoot: string,
  owner: SandboxOwner,
  root: string,
): Promise<void> {
  const enabled = await readLocalSandboxEnabled(dataRoot);
  const scope = owner.kind === 'global-job' ? 'global-workflow' : 'worktree';
  if (resolveLocalSandboxDisposition(enabled, scope) === 'bound')
    await createLocalSandboxStore({ dataRoot }).trusted.bindOwner(owner, root);
}
const CREDENTIAL_SCAN_LIMIT = 10_000;
const bindingsPath = ['bindings.json'];

type AccessScope = { kind: 'global' } | { kind: 'project'; projectId: string };

type Validator<Value> = (raw: unknown) => raw is Value;

interface LocalSandboxStore {
  readBinding(owner: SandboxOwner): Promise<SandboxBinding | undefined>;
  loadAccessForOwner(
    owner: SandboxOwner,
  ): Promise<SandboxAccessEntry[] | undefined>;
  loadEnvironment(id: string): Promise<SandboxEnvironment | undefined>;
  loadAccessList(scope: AccessScope): Promise<SandboxAccessEntry[]>;
  trusted: {
    bindOwner(owner: SandboxOwner, root: string): Promise<SandboxBinding>;
    allowInList(scope: AccessScope, entry: SandboxAccessEntry): Promise<void>;
    allowInEnvironment(id: string, entry: SandboxAccessEntry): Promise<void>;
  };
}

function check<Value>(validate: Validator<Value>, raw: unknown): Value {
  if (!validate(raw))
    throw new LocalSandboxStateError(
      'invalid_sandbox_state',
      'Invalid local sandbox record.',
    );
  return raw;
}

function environmentPath(id: string): string[] {
  return ['environments', check(sandboxId, id), 'environment.json'];
}

function accessPath(scope: AccessScope): string[] {
  if (scope.kind === 'global') return ['access', 'global.json'];
  const projectId = check(sandboxProjectId, scope.projectId);
  const fileStem =
    sandboxId(projectId) && isSafeWorkspaceId(projectId)
      ? projectId
      : `sha256.${createHash('sha256').update(projectId).digest('hex')}`;
  return ['access', 'projects', `${fileStem}.json`];
}

function ownerKey(owner: SandboxOwner): string {
  return JSON.stringify(
    owner.kind === 'global-job'
      ? [owner.kind, owner.ownerId]
      : [
          owner.kind,
          owner.projectId,
          owner.worktreeId,
          owner.worktreeCreatedAt,
          owner.ownerId,
        ],
  );
}

function environmentId(owner: SandboxOwner): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        owner.kind === 'global-job'
          ? [owner.kind, owner.ownerId]
          : [
              'worktree',
              owner.projectId,
              owner.worktreeId,
              owner.worktreeCreatedAt,
            ],
      ),
    )
    .digest('hex');
}

function matchesOwner(
  environment: SandboxEnvironment,
  owner: SandboxOwner,
): boolean {
  return owner.kind === 'global-job'
    ? environment.worktreeIds.length === 0 &&
        environment.roots.length === 1 &&
        environment.roots[0]?.access === 'rw'
    : environment.worktreeIds[0] === owner.worktreeId;
}

function unsafeGrant(): LocalSandboxStateError {
  return new LocalSandboxStateError(
    'unsafe_sandbox_path',
    'The sandbox path overlaps private app data.',
  );
}

export function createLocalSandboxStore(options: {
  dataRoot: string;
  homeDir?: string;
  sessionDataDir?: string | (() => string);
  userDataDir?: () => string;
  credentialLocations?: readonly string[];
  /**
   * Runs before every trusted write and throws to refuse it, so nothing is
   * created or replaced. The daemon's compositions check its writes against
   * `local_sandbox_state`'s ownership row here (CAN-8965); the store names no
   * writer itself.
   */
  admitWrite?: () => void;
}): LocalSandboxStore {
  const homeDir = options.homeDir ?? homedir();
  const admitWrite = (): void => options.admitWrite?.();

  async function statePath(
    parts: readonly string[],
    createParents = false,
  ): Promise<string> {
    return sandboxStateFile(
      options.dataRoot,
      ['local-sandbox', ...parts],
      createParents,
    );
  }

  async function read<Value>(
    schema: Validator<Value>,
    path: string,
  ): Promise<Value | undefined> {
    const raw = await readSandboxJson(path, MAX_STATE_BYTES);
    return raw === undefined ? undefined : check(schema, raw);
  }

  async function mutate<Result>(
    location: string[],
    update: (file: string) => Promise<Result>,
    lockParent = false,
  ): Promise<Result> {
    return sandboxStateOperation(async () => {
      const file = await statePath(location);
      return withW5ProcessFileLocks(
        [lockParent ? dirname(file) : file],
        { dataRoot: options.dataRoot },
        async () => update(await statePath(location, true)),
      );
    });
  }

  async function canonicalGrant(path: string): Promise<string> {
    const [canonical, dataRoot] = await Promise.all([
      canonicalSandboxPath(path),
      canonicalSandboxPath(options.dataRoot),
    ]);
    if (
      ['local-sandbox', 'labs-experiments', 'runtime/locks'].some((folder) => {
        const privatePath = join(dataRoot, folder);
        return (
          sandboxPathContains(canonical, privatePath) ||
          sandboxPathContains(privatePath, canonical)
        );
      })
    )
      throw unsafeGrant();
    return canonical;
  }

  async function grantContext(): Promise<{
    homeDir: string;
    homeLocations: string[];
    additionalLocations: string[];
  }> {
    const dataRoot = await canonicalSandboxPath(options.dataRoot);
    const sessionDataDir =
      typeof options.sessionDataDir === 'function'
        ? options.sessionDataDir()
        : options.sessionDataDir;
    const additionalLocations = [
      dataRoot,
      resolveSecureDataDir({ dataRoot, environment: process.env }).path,
      ...(sessionDataDir ? [sessionDataDir] : []),
      ...(options.userDataDir ? [options.userDataDir()] : []),
      ...(options.credentialLocations ?? []),
    ];
    const homeLocations = sandboxHomeCredentialLocations(homeDir);
    const canonicalLocations = await Promise.all(
      [...homeLocations, ...additionalLocations].map(
        canonicalSandboxProtectedPath,
      ),
    );
    return {
      homeDir,
      homeLocations,
      additionalLocations: [...additionalLocations, ...canonicalLocations],
    };
  }

  async function hasPrivateDescendant(
    path: string,
    context: Awaited<ReturnType<typeof grantContext>>,
  ): Promise<boolean> {
    const folders = [path];
    let scanned = 0;
    for (const folder of folders) {
      for await (const entry of await opendir(folder)) {
        const child = join(folder, entry.name);
        if (++scanned > CREDENTIAL_SCAN_LIMIT)
          throw new LocalSandboxStateError(
            'unsafe_sandbox_path',
            'The sandbox path contains too many entries to verify.',
          );
        if (isSandboxCredentialLocation(child, context)) return true;
        if (entry.isDirectory()) folders.push(child);
      }
    }
    return false;
  }

  async function checkedEntry(
    entry: SandboxAccessEntry,
    pathContext = grantContext,
  ): Promise<SandboxAccessEntry | undefined> {
    if (entry.kind === 'host')
      return { kind: 'host', host: entry.host.toLowerCase() };
    const context = await pathContext();
    if (isSandboxCredentialLocation(entry.path, context)) return undefined;
    const canonical = await canonicalSandboxPath(entry.path);
    if (isSandboxCredentialLocation(canonical, context)) return undefined;
    await canonicalGrant(canonical);
    if (
      (await statSandboxPath(canonical))?.isDirectory() &&
      (await hasPrivateDescendant(canonical, context))
    )
      return undefined;
    return { ...entry, path: canonical };
  }

  async function filterEntries(
    entries: SandboxAccessEntry[],
  ): Promise<SandboxAccessEntry[]> {
    let context: ReturnType<typeof grantContext> | undefined;
    const loadPathContext = (): ReturnType<typeof grantContext> =>
      (context ??= grantContext());
    const result: SandboxAccessEntry[] = [];
    for (const entry of entries) {
      const allowed = await checkedEntry(entry, loadPathContext).catch(
        () => undefined,
      );
      if (allowed) result.push(allowed);
    }
    return result;
  }

  async function checkedEnvironment(
    environment: SandboxEnvironment,
  ): Promise<SandboxEnvironment> {
    const roots = await checkedRoots(environment);
    return {
      ...environment,
      roots,
      entries: await filterEntries(environment.entries),
    };
  }

  function checkedRoots(
    environment: SandboxEnvironment,
  ): Promise<SandboxEnvironment['roots']> {
    return Promise.all(
      environment.roots.map(async (root) => ({
        ...root,
        path: await canonicalGrant(root.path),
      })),
    );
  }

  async function readEnvironment(
    id: string,
  ): Promise<SandboxEnvironment | undefined> {
    const environment = await read(
      sandboxEnvironment,
      await statePath(environmentPath(id)),
    );
    if (environment && environment.id !== id)
      throw new LocalSandboxStateError(
        'invalid_sandbox_state',
        'Sandbox environment identity does not match its file.',
      );
    return environment;
  }

  async function readBinding(
    owner: SandboxOwner,
  ): Promise<SandboxBinding | undefined> {
    return sandboxStateOperation(async () => {
      check(sandboxOwner, owner);
      const record = await read(sandboxBindings, await statePath(bindingsPath));
      const binding = record?.bindings[ownerKey(owner)];
      if (!binding) return undefined;
      const environment = await readEnvironment(binding.environmentId);
      if (
        !environment ||
        binding.environmentId !== environmentId(owner) ||
        !matchesOwner(environment, owner) ||
        binding.revision > environment.revision
      )
        throw new LocalSandboxStateError(
          'invalid_sandbox_state',
          'Sandbox binding does not match a durable environment.',
        );
      return binding;
    });
  }

  return {
    readBinding,
    loadAccessForOwner: (
      owner: SandboxOwner,
    ): Promise<SandboxAccessEntry[] | undefined> =>
      sandboxStateOperation(async () => {
        const binding = await readBinding(owner);
        if (!binding) return undefined;
        const scopes = [accessPath({ kind: 'global' })];
        if (owner.kind !== 'global-job')
          scopes.push(
            accessPath({ kind: 'project', projectId: owner.projectId }),
          );
        const lists = await Promise.all(
          scopes.map(async (scope) =>
            read(sandboxAccessList, await statePath(scope)),
          ),
        );
        const environment = await readEnvironment(binding.environmentId);
        if (!environment || !matchesOwner(environment, owner))
          throw new LocalSandboxStateError(
            'invalid_sandbox_state',
            'Sandbox environment is missing or does not match its owner.',
          );
        return filterEntries([
          ...lists.flatMap((list) => list?.entries ?? []),
          ...environment.entries,
        ]);
      }),
    loadEnvironment: (id: string): Promise<SandboxEnvironment | undefined> =>
      sandboxStateOperation(async () => {
        const environment = await readEnvironment(id);
        return environment && checkedEnvironment(environment);
      }),
    loadAccessList: (scope: AccessScope): Promise<SandboxAccessEntry[]> =>
      sandboxStateOperation(async () => {
        const list = await read(
          sandboxAccessList,
          await statePath(accessPath(scope)),
        );
        return filterEntries(list?.entries ?? []);
      }),
    trusted: {
      bindOwner(owner: SandboxOwner, root: string): Promise<SandboxBinding> {
        return sandboxStateOperation(async () => {
          admitWrite();
          check(sandboxOwner, owner);
          const id = environmentId(owner);
          const location = environmentPath(id);
          const [file, bindings] = await Promise.all([
            statePath(location),
            statePath(bindingsPath),
          ]);
          return withW5ProcessFileLocks(
            [dirname(file), bindings],
            { dataRoot: options.dataRoot },
            async () => {
              const path = await canonicalGrant(root);
              const existing = await readBinding(owner);
              const environment = await readEnvironment(id);
              if (environment) {
                if (
                  !matchesOwner(environment, owner) ||
                  environment.roots[0]?.path !== path
                )
                  throw new LocalSandboxStateError(
                    'invalid_sandbox_state',
                    'Sandbox root changed during owner creation.',
                  );
                await checkedRoots(environment);
                await flushDirectory(dirname(await statePath(location, true)));
                if (existing) {
                  await flushDirectory(
                    dirname(await statePath(bindingsPath, true)),
                  );
                  return existing;
                }
              } else {
                await replaceSandboxJson(
                  await statePath(location, true),
                  check(sandboxEnvironment, {
                    id,
                    revision: 1,
                    worktreeIds:
                      owner.kind === 'global-job' ? [] : [owner.worktreeId],
                    roots: [{ path, access: 'rw' }],
                    entries: [],
                  }),
                  MAX_STATE_BYTES,
                );
              }
              const binding = {
                environmentId: id,
                revision: environment?.revision ?? 1,
              };
              const current = await read(
                sandboxBindings,
                await statePath(bindingsPath),
              );
              await replaceSandboxJson(
                await statePath(bindingsPath, true),
                {
                  version: 1,
                  bindings: {
                    ...current?.bindings,
                    [ownerKey(owner)]: binding,
                  },
                },
                MAX_STATE_BYTES,
              );
              return binding;
            },
          );
        });
      },
      allowInList(
        scope: AccessScope,
        entry: SandboxAccessEntry,
      ): Promise<void> {
        return sandboxStateOperation(async () => {
          admitWrite();
          return mutate(accessPath(scope), async (file) => {
            const current = await read(sandboxAccessList, file);
            const allowed = await checkedEntry(check(sandboxEntry, entry));
            if (!allowed) throw unsafeGrant();
            const entries = current?.entries ?? [];
            if (
              entries.some(
                (candidate) =>
                  JSON.stringify(candidate) === JSON.stringify(allowed),
              )
            ) {
              await flushDirectory(dirname(file));
              return;
            }
            await replaceSandboxJson(
              file,
              { version: 1, entries: [...entries, allowed] },
              MAX_STATE_BYTES,
            );
          });
        });
      },
      allowInEnvironment(id: string, entry: SandboxAccessEntry): Promise<void> {
        return sandboxStateOperation(async () => {
          admitWrite();
          return mutate(
            environmentPath(id),
            async (file) => {
              const current = await readEnvironment(id);
              if (!current)
                throw new LocalSandboxStateError(
                  'invalid_sandbox_state',
                  'Sandbox environment is missing.',
                );
              const allowed = await checkedEntry(check(sandboxEntry, entry));
              if (!allowed) throw unsafeGrant();
              if (
                current.entries.some(
                  (candidate) =>
                    JSON.stringify(candidate) === JSON.stringify(allowed),
                )
              ) {
                await flushDirectory(dirname(file));
                return;
              }
              const next = check(sandboxEnvironment, {
                ...current,
                revision: current.revision + 1,
                entries: [...current.entries, allowed],
              });
              await replaceSandboxJson(file, next, MAX_STATE_BYTES);
            },
            true,
          );
        });
      },
    },
  };
}
