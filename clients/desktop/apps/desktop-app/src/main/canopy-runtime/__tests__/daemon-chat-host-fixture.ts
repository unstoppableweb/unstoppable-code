import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

export const CREATED_AT = '2026-12-11T00:00:00.000Z';

export interface DaemonChatHost {
  readonly repository: ChatStateV2Repository;
  readonly call: (
    name: string,
    params: object,
    caller?: Partial<CanopyCallerDescriptor>,
  ) => Promise<unknown>;
  readonly stop: () => Promise<void>;
}

function daemonOwnedRows(): readonly StorageOwnershipRow[] {
  const owned = new Set<string>([...AGENT_HOST_NAMESPACES, 'operation_ledger']);
  const known = new Set<string>(STORAGE_OWNERSHIP.map(({ id }) => id));
  const daemon = {
    transitionOwner: 'daemon' as const,
    currentWriters: ['daemon' as const],
  };
  return [
    ...STORAGE_OWNERSHIP.map((row) =>
      owned.has(row.id) ? { ...row, ...daemon } : row,
    ),
    ...AGENT_HOST_NAMESPACES.filter((id) => !known.has(id)).map(
      (id): StorageOwnershipRow => ({
        id,
        ...daemon,
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
}

export async function dataRootWith(
  files: Readonly<Record<string, object>>,
): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'canopy-chats-')));
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), JSON.stringify(contents));
  }
  return root;
}

export const projectFiles = (
  projectId: string,
  worktreeId: string,
): Record<string, object> => ({
  'workspaces/index.json': {
    version: 1,
    workspaces: [
      { id: projectId, name: projectId, type: 'single-repo', color: '#fff' },
    ],
  },
  [`workspaces/${projectId}/workspace.json`]: {
    version: 1,
    id: projectId,
    type: 'single-repo',
    repos: [],
  },
  [`workspaces/${projectId}/worktrees.json`]: {
    version: 2,
    worktrees: [
      {
        uuid: worktreeId,
        storageKey: 'wt-main',
        displayName: 'wt-main',
        branchName: 'main',
        createdAt: CREATED_AT,
      },
    ],
  },
});

export const BOT = `bot--${'0'.repeat(25)}1`;
const OTHER_BOT = `bot--${'0'.repeat(25)}2`;
export const DEFAULT_BOT = 'app-advisor';
export const ENTRY = '1a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
export const PROJECT = 'personal';
export const WORKTREE = '7a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';

const botRecord = (projectId: string, fields: object = {}): object => ({
  botId: projectId.replace('--', '_'),
  kind: 'custom',
  name: 'Helper',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: null,
  primaryRevision: 0,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  revision: 0,
  deletedAt: null,
  ...fields,
});
export const bots = (fields: object = {}): object => ({
  version: 1,
  bots: [botRecord(BOT, fields), botRecord(OTHER_BOT)],
});
export const botRoot = async (): Promise<string> => {
  const root = await dataRootWith({
    ...projectFiles(PROJECT, WORKTREE),
    'labs-experiments/bots-effective.json': { version: 1, enabled: true },
    'bots.json': bots(),
    ...Object.fromEntries(
      [BOT, OTHER_BOT, DEFAULT_BOT].map((id) => [
        `app-workspaces/${id}/work-entries.json`,
        { version: 1, entries: [{ id: ENTRY, createdAt: CREATED_AT }] },
      ]),
    ),
  });
  for (const id of [BOT, OTHER_BOT, DEFAULT_BOT])
    await mkdir(join(root, 'app-workspaces', id, 'home'), { recursive: true });
  return root;
};
export async function startDaemonChatHost(
  dataRoot: string,
  seams: () => Promise<object> = () => Promise.resolve({}),
): Promise<DaemonChatHost> {
  let started: DaemonChatHost | undefined;
  await jest.isolateModulesAsync(async () => {
    const { composeDaemonChatHost, DAEMON_CHAT_HOST_SEAMS } =
      await import('../../../../../core-daemon/src/chat-host');
    const { installDaemonWorktreeRowSource } =
      await import('../../../../../core-daemon/src/worktree-row-source');
    const { createDaemonOperationService } =
      await import('@canopy/core-runtime/node/operations/daemon');
    const ownership = daemonOwnedRows();
    const releaseRows = installDaemonWorktreeRowSource(dataRoot);
    const operations = createDaemonOperationService({ dataRoot, ownership });
    const host = composeDaemonChatHost(
      { canonicalDataRoot: dataRoot, ownership, operations },
      { ...DAEMON_CHAT_HOST_SEAMS, ...(await seams()) },
    );
    const { signal } = new AbortController();
    await host.service.start?.(signal);
    const repository = host.repository();
    if (!repository) throw new Error('Expected the daemon chat repository');
    started = {
      repository,
      call: async (name, params, caller): Promise<unknown> => {
        const handler = host.modules
          ?.flatMap(({ handlers }): unknown[] => [
            Reflect.get(handlers.queries, name),
            Reflect.get(handlers.instructions, name),
          ])
          .find((found) => typeof found === 'function');
        if (typeof handler !== 'function')
          throw new Error(`The daemon does not serve ${name}`);
        const key: unknown =
          Reflect.get(params, 'commandId') ??
          Reflect.get(params, 'launchRequestId') ??
          name;
        const answer: unknown = await Reflect.apply(handler, undefined, [
          params,
          {
            requestId: `req-${String(key)}`,
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:chat-reads',
              authorityId: 'daemon',
              interfaceKind: 'desktop',
              grants: ['core.chat.read', 'core.chat.write', 'core.chat.host'],
              ...caller,
            },
            metadata: { idempotencyKey: key },
            signal,
          },
        ]);
        return JSON.parse(JSON.stringify(answer)) as unknown;
      },
      stop: async (): Promise<void> => {
        await host.service.stop?.[5]?.(signal);
        operations.close();
        releaseRows();
      },
    };
  });
  if (!started) throw new Error('The daemon did not start');
  return started;
}
