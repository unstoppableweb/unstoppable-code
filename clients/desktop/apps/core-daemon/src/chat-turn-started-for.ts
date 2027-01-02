import { createHmac, randomBytes } from 'node:crypto';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import type {
  CoreProviderAuthStatus,
  WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  signedInAccountOf,
  type SignedInAccountReader,
} from './chat-turn-expected-account';
import type { DaemonClaudeFolder, DaemonClaudeFolders } from './claude-folder';

type Provider = Parameters<SignedInAccountReader>[0];

export interface TurnMarks {
  readonly payer: string | undefined;
  readonly owner: string | undefined;
}

export interface TurnMarkReaders {
  readonly signedInAccount?: SignedInAccountReader;
  readonly folderAccount?: (folder: string) => Promise<string | undefined>;
  readonly canopyAccount?: () => Promise<string | undefined>;
  readonly ownKey?: (
    workspaceId: string,
    provider: Provider,
  ) => Promise<string | undefined>;
  readonly workOwner?: (chat: {
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly executionContext: string | null;
  }) => Promise<WorkOwner | undefined>;
}

export interface TurnPayerNow {
  readonly provider: Provider;
  readonly route: WorkerAgentTurnCredentialRoute;
  readonly workspaceId: string;
  readonly preferences: { readonly accountProxyConnection?: unknown };
  readonly recorded?: CoreProviderAuthStatus | null;
}

export interface TurnStarts {
  note(attemptRef: string, marks: Promise<TurnMarks>): void;
  of(attemptRef: string | undefined): Promise<TurnMarks | undefined>;
}

export type CodexLoginReader = () => Promise<string | null | undefined>;

const MAX_STARTS = 1_024;
const FOLDER_READ_MS = 10_000;

export function createTurnStarts(): TurnStarts {
  const starts = new Map<string, Promise<TurnMarks>>();
  return {
    note: (attemptRef, marks) => {
      marks.catch(() => undefined);
      starts.delete(attemptRef);
      starts.set(attemptRef, marks);
      const [oldest] = starts.keys();
      if (starts.size > MAX_STARTS && oldest !== undefined)
        starts.delete(oldest);
    },
    of: async (attemptRef) =>
      attemptRef === undefined ? undefined : starts.get(attemptRef),
  };
}

const connectionId = (connection: unknown): string | undefined => {
  const id: unknown = Reflect.get(Object(connection), 'id');
  return typeof id === 'string' && id !== '' ? id : undefined;
};

const read = async <T>(
  from: () => Promise<T | undefined> | undefined,
): Promise<T | undefined> => {
  try {
    return await from();
  } catch {
    return undefined;
  }
};

const accountNow = async (
  readers: TurnMarkReaders,
  { provider, recorded }: TurnPayerNow,
): Promise<string | undefined> =>
  recorded === undefined
    ? read(() => readers.signedInAccount?.(provider))
    : signedInAccountOf(provider, recorded);

async function ownKeyNow(
  readers: TurnMarkReaders,
  payer: TurnPayerNow,
): Promise<string | undefined> {
  const { provider, workspaceId } = payer;
  const key = await read(() => readers.ownKey?.(workspaceId, provider));
  if (key === undefined || provider !== 'codex') return key;
  return JSON.stringify([key, (await accountNow(readers, payer)) ?? null]);
}

async function signedInNow(
  readers: TurnMarkReaders,
  payer: TurnPayerNow,
): Promise<string | undefined> {
  const { provider, workspaceId } = payer;
  const [account, settings] = await Promise.all([
    accountNow(readers, payer),
    provider === 'codex' && read(() => readers.ownKey?.(workspaceId, provider)),
  ]);
  if (settings === false) return account;
  return account === undefined || settings === undefined
    ? undefined
    : JSON.stringify([account, settings]);
}

function payerAccount(
  readers: TurnMarkReaders,
  payer: TurnPayerNow,
): Promise<string | undefined> {
  switch (payer.route) {
    case 'native':
      return signedInNow(readers, payer);
    case 'apiKey':
      return ownKeyNow(readers, payer);
    case 'accountProxy':
      return Promise.resolve(
        connectionId(payer.preferences.accountProxyConnection),
      );
    case 'aiCredits':
    case 'modelGateway':
      return read(() => readers.canopyAccount?.());
  }
}

export async function readTurnPayerMark(
  readers: TurnMarkReaders,
  payer: TurnPayerNow,
): Promise<string | undefined> {
  const account = await payerAccount(readers, payer);
  return account === undefined
    ? undefined
    : JSON.stringify([payer.provider, payer.route, account]);
}

export async function readRetryPayer(
  readers: TurnMarkReaders & { readonly codexLogin?: CodexLoginReader },
  payer: TurnPayerNow,
): Promise<string | undefined> {
  const { provider, route, workspaceId } = payer;
  const login =
    route === 'native' ? await read(() => readers.codexLogin?.()) : null;
  if (login === undefined && readers.codexLogin) return undefined;
  const account =
    login ??
    (await (route === 'native'
      ? accountNow(readers, payer)
      : route === 'apiKey'
        ? read(() => readers.ownKey?.(workspaceId, provider))
        : payerAccount(readers, payer)));
  return account === undefined
    ? undefined
    : JSON.stringify([provider, route, account]);
}

export async function folderKeepsAccount(
  readers: TurnMarkReaders,
  { path, status }: Pick<DaemonClaudeFolder, 'path' | 'status'>,
): Promise<boolean> {
  const started = signedInAccountOf('claude', status);
  return (
    started !== undefined &&
    started === (await read(() => readers.folderAccount?.(path)))
  );
}

export function createFolderAccountReader(
  folders: Pick<DaemonClaudeFolders, 'open'>,
): NonNullable<TurnMarkReaders['folderAccount']> {
  return async (folder) => {
    const opened = await folders.open(
      folder,
      true,
      AbortSignal.timeout(FOLDER_READ_MS),
    );
    return typeof opened === 'string'
      ? undefined
      : signedInAccountOf('claude', opened.status);
  };
}

export async function readTurnOwnerMark(
  readers: TurnMarkReaders,
  chat: Parameters<NonNullable<TurnMarkReaders['workOwner']>>[0],
): Promise<string | undefined> {
  const [account, owner] = await Promise.all([
    read(() => readers.canopyAccount?.()),
    read(() => readers.workOwner?.(chat)),
  ]);
  return account === undefined || owner === undefined
    ? undefined
    : JSON.stringify([
        account,
        owner.kind,
        owner.kind === 'organization' ? owner.organizationId : null,
        chat.executionContext,
      ]);
}

export async function readCanopyAccount(
  store: Pick<DaemonWorkspaceContextStore, 'hold'> | undefined,
): Promise<string | undefined> {
  return store?.hold(({ accountId, accountUnavailable }) =>
    Promise.resolve(
      accountUnavailable === true ||
        (accountId === null && accountUnavailable !== false)
        ? undefined
        : JSON.stringify([accountId]),
    ),
  );
}

const CLAUDE_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

const namesClaudeKey = (
  given: Readonly<Record<string, string | undefined>>,
): boolean => CLAUDE_KEYS.some((key) => (given[key] ?? '').trim() !== '');

export function createOwnKeyMarkReader(
  environment: () => Readonly<Record<string, string | undefined>>,
  injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>,
): NonNullable<TurnMarkReaders['ownKey']> {
  const secret = randomBytes(32);
  return async (workspaceId, provider) => {
    await injector.prime();
    const given = {
      ...environment(),
      ...injector.inject({ runtime: 'agent', workspaceId }),
    };
    if (provider === 'claude' && !namesClaudeKey(given)) return undefined;
    const sorted = Object.entries(given).sort(([a], [b]) => (a < b ? -1 : 1));
    return createHmac('sha256', secret)
      .update(JSON.stringify(sorted))
      .digest('hex');
  };
}
