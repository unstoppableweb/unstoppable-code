import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS,
  type CanopyCallerDescriptor,
  type CoreExternalProjectImportAction,
  type CoreExternalProjectImportResult,
  type CoreWorkspaceExternalProjectImportedSession as Ses,
  type CoreWorkspaceExternalProjectLedger as Ledger,
  type CoreWorkspaceExternalProjectLedgerAction as Action,
  type CoreWorkspaceExternalProjectLedgerEntry as Entry,
  type CoreWorkspaceExternalProjectLedgerMutateResult as MutRes,
  type CoreWorkspaceExternalProjectLedgerReadCursor as Cursor,
  type CoreWorkspaceExternalProjectLedgerReadResult as ReadRes,
  type CoreWorkspaceExternalProjectSessionImport as SesIn,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { isElectronDaemonPreForwardRefusal } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from '../lib/paths';

export type ExternalProjectImportedSession = Ses;
export type ExternalProjectImportLedger = Ledger;
export type ExternalProjectSessionImport = SesIn;
export const DAEMON_EXTERNAL_PROJECT_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
export const DAEMON_EXTERNAL_PROJECT_LEDGER_CALL_TIMEOUT_MS = 10_000;

const READ_OP = 'core.workspace.externalProjectLedger.read';
const IMPORT_OP = 'core.workspace.externalProjectLedger.import';
const MUTATE_OP = 'core.workspace.externalProjectLedger.mutate';
const UNKNOWN = 'core.workspace.externalProjectLedger.outcomeUnknown';
const owner = new AbortController();
type Kind = CanopyClientError['payload']['kind'];
const refuse = (
  kind: Kind,
  message: string,
  unknown = false,
): CanopyClientError =>
  new CanopyClientError({
    kind,
    message,
    ...(unknown && { code: UNKNOWN, details: { outcomeUnknown: true } }),
    retry: { kind: 'never' },
  });

export function isExternalProjectLedgerOutcomeUnknown(e: unknown): boolean {
  return e instanceof CanopyClientError && e.payload.code === UNKNOWN;
}

export function selectDaemonExternalProjectLedger(
  platform: PlatformOperatingSystem | null = hostOperatingSystem(),
): boolean {
  return (
    platform !== null &&
    DAEMON_EXTERNAL_PROJECT_LEDGER_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

function outcomeOf(e: unknown): unknown {
  if (isElectronDaemonPreForwardRefusal(e)) return e;
  if (isCanopyAnswer(e)) {
    const { kind } = toCanopyClientError(e).payload;
    if (kind !== 'deadline_exceeded' && kind !== 'cancelled') return e;
    return refuse(
      kind,
      'core-daemon stopped the ledger write before answering; it may have been applied.',
      true,
    );
  }
  return refuse(
    'unavailable',
    'core-daemon stopped answering the ledger write; it may have been applied.',
    true,
  );
}

function preparationFailure(e: unknown): unknown {
  if (e instanceof CanopyClientError || isElectronDaemonPreForwardRefusal(e))
    return e;
  return Object.assign(
    new CanopyClientError({
      kind: 'unavailable',
      message: 'core-daemon could not be reached for the ledger call.',
      retry: { kind: 'same_request' },
    }),
    { cause: e },
  );
}

type Client = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

async function onDaemon<T>(
  op: typeof READ_OP | typeof MUTATE_OP | typeof IMPORT_OP,
  run: (c: Client, signal: AbortSignal, deadlineAt: string) => Promise<T>,
): Promise<T> {
  if (!selectDaemonExternalProjectLedger())
    throw refuse('unavailable', 'Ledger is not routed to core-daemon.');
  const deadlineAt = new Date(
    Date.now() + DAEMON_EXTERNAL_PROJECT_LEDGER_CALL_TIMEOUT_MS,
  ).toISOString();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    DAEMON_EXTERNAL_PROJECT_LEDGER_CALL_TIMEOUT_MS + 2_000,
  );
  timer.unref?.();
  const signal = AbortSignal.any([owner.signal, timeout.signal]);
  let sent = false;
  const abortErr = (): CanopyClientError =>
    refuse(
      owner.signal.aborted ? 'cancelled' : 'deadline_exceeded',
      `core-daemon did not answer the ledger ${sent && op !== READ_OP ? 'write; it may have been applied' : 'call'}.`,
      sent && op !== READ_OP,
    );
  const check = (): void => {
    if (signal.aborted) throw abortErr();
  };
  try {
    return await Promise.race([
      (async (): Promise<T> => {
        check();
        let client: Client;
        try {
          const ctx = await getElectronDaemonFilesContext();
          check();
          if (!(await isSameDataRoot(ctx.canonicalDataRoot, getDataDir())))
            throw refuse(
              'failed_precondition',
              'Daemon serves another data root.',
            );
          check();
          const caller: CanopyCallerDescriptor = {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:external-project-ledger',
            authorityId: ctx.authorityId,
            interfaceKind: 'desktop',
            grants: [CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host],
          };
          ({ client } = await getElectronDaemonConnections().get(
            caller,
            owner.signal,
          ));
        } catch (e) {
          throw preparationFailure(e);
        }
        check();
        if (!client.manifest.has('operations', op))
          throw refuse('capability_unavailable', `Daemon lacks ${op}.`);
        sent = true;
        try {
          return await run(client, signal, deadlineAt);
        } catch (e) {
          throw op !== READ_OP ? outcomeOf(e) : e;
        }
      })(),
      new Promise<never>((_, rej) => {
        if (signal.aborted) rej(abortErr());
        else
          signal.addEventListener('abort', () => rej(abortErr()), {
            once: true,
          });
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const isStale = (e: unknown): boolean =>
  toCanopyClientError(e).payload.code ===
  'core.workspace.externalProjectLedger.staleCursor';

export function readExternalProjectImportLedger(): Promise<Ledger> {
  return onDaemon(READ_OP, async (client, signal, deadlineAt) => {
    for (let attempt = 0; ; attempt++) {
      const imports: Record<string, Entry> = {};
      let cursor: Cursor | null = null;
      try {
        for (let page = 0; page < 200; page++) {
          const res: ReadRes = await client.query(
            READ_OP,
            cursor ? { cursor } : {},
            { signal, metadata: { deadlineAt } },
          );
          for (const [k, e] of Object.entries(res.ledger.imports)) {
            const p = Object.prototype.hasOwnProperty.call(imports, k)
              ? imports[k]
              : undefined;
            imports[k] = p
              ? { ...e, sessions: { ...p.sessions, ...e.sessions } }
              : e;
          }
          if (!res.nextCursor) {
            const { lastScanAt, inviteShownAt } = res.ledger;
            return { imports, lastScanAt, inviteShownAt };
          }
          cursor = res.nextCursor;
        }
      } catch (e) {
        if (attempt < 3 && isStale(e)) continue;
        throw e;
      }
      throw new Error('External project imports ledger exceeded page limit.');
    }
  });
}

let commitQueue: Promise<unknown> = Promise.resolve();
const commitScope = new AsyncLocalStorage<symbol>();
let heldCommit: symbol | null = null;

export function withExternalProjectLedgerCommit<T>(
  run: () => Promise<T>,
): Promise<T> {
  const current = commitScope.getStore();
  if (current !== undefined && current === heldCommit) return run();
  const token = Symbol('external-project-ledger-commit');
  const step = async (): Promise<T> => {
    heldCommit = token;
    try {
      return await commitScope.run(token, run);
    } finally {
      heldCommit = null;
    }
  };
  const next = commitQueue.then(step, step);
  commitQueue = next.catch(() => undefined);
  return next;
}

export function runExternalProjectImportStep(
  action: CoreExternalProjectImportAction,
): Promise<CoreExternalProjectImportResult> {
  const send = (): Promise<CoreExternalProjectImportResult> =>
    onDaemon(IMPORT_OP, (client, signal, deadlineAt) =>
      client.instruction(
        IMPORT_OP,
        { action },
        { signal, metadata: { deadlineAt } },
      ),
    );
  return action.kind === 'select'
    ? send()
    : withExternalProjectLedgerCommit(send);
}

const mutate = (action: Action): Promise<MutRes> =>
  withExternalProjectLedgerCommit(() =>
    onDaemon(MUTATE_OP, (c, signal, deadlineAt) =>
      c.instruction(
        MUTATE_OP,
        { action },
        { signal, metadata: { deadlineAt } },
      ),
    ),
  );

export const recordExternalProjectChatDestination = (a: {
  candidateId: string;
  worktreeId: string;
}): Promise<MutRes> =>
  mutate({ kind: 'recordChatDestination', ...a, at: new Date().toISOString() });
export const recordExternalProjectSessionImports = (a: {
  candidateId: string;
  sessions: ReadonlyArray<SesIn>;
  importedAt?: string;
  dryRun?: true;
}): Promise<MutRes> =>
  mutate({
    kind: 'recordSessionImports',
    candidateId: a.candidateId,
    sessions: [...a.sessions],
    ...(a.importedAt ? { importedAt: a.importedAt } : {}),
    ...(a.dryRun ? { dryRun: true } : {}),
  });
export const markExternalProjectScan = (at?: string): Promise<MutRes> =>
  mutate({ kind: 'markScan', ...(at ? { at } : {}) });
export const markExternalProjectInviteShown = (): Promise<MutRes> =>
  mutate({ kind: 'acknowledgeInvite' });

export { findImportedSession } from '@canopy/core-runtime/node/external-projects/imported-session';
