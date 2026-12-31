import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_FAILED_CODE,
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS,
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_QUERY_DEFINITIONS,
  type CoreWorkspaceExternalProjectLedger,
  type CoreWorkspaceExternalProjectLedgerEntry,
  type CoreWorkspaceExternalProjectLedgerReadCursor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import {
  discoverExternalProjects,
  type ExternalProjectDiscoveryOptions,
} from './discovery';
import {
  isStaleExternalProjectLedgerCursor,
  type ExternalProjectLedgerStore,
} from './ledger-store';

const MAX_LEDGER_PAGES = 200;
const MAX_LEDGER_ATTEMPTS = 4;

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_OPERATIONS: readonly string[] =
  Object.keys(CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_QUERY_DEFINITIONS);

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_CALLER_GRANTS = [
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS.host,
] as const;

async function readLedgerOnce(
  store: Pick<ExternalProjectLedgerStore, 'read'>,
  signal: AbortSignal,
): Promise<CoreWorkspaceExternalProjectLedger> {
  const imports = new Map<string, CoreWorkspaceExternalProjectLedgerEntry>();
  let cursor: CoreWorkspaceExternalProjectLedgerReadCursor | null = null;
  for (let page = 0; page < MAX_LEDGER_PAGES; page += 1) {
    const read: Awaited<ReturnType<ExternalProjectLedgerStore['read']>> =
      await store.read(cursor ? { cursor } : {}, { signal });
    for (const [id, entry] of Object.entries(read.ledger.imports)) {
      const earlier = imports.get(id);
      imports.set(
        id,
        earlier
          ? { ...entry, sessions: { ...earlier.sessions, ...entry.sessions } }
          : entry,
      );
    }
    if (!read.nextCursor)
      return { ...read.ledger, imports: Object.fromEntries(imports) };
    cursor = read.nextCursor;
  }
  throw new Error('External project imports ledger exceeded page limit.');
}

export function createExternalProjectLedgerReader(
  store: Pick<ExternalProjectLedgerStore, 'read'>,
): ExternalProjectDiscoveryOptions['readLedger'] {
  return async (signal) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await readLedgerOnce(store, signal);
      } catch (error) {
        if (
          attempt >= MAX_LEDGER_ATTEMPTS ||
          !isStaleExternalProjectLedgerCursor(error)
        )
          throw error;
      }
    }
  };
}

export function createCoreExternalProjectDiscoveryModule(
  options: ExternalProjectDiscoveryOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.workspace.externalProjectDiscovery',
    plane: 'core',
    definitions: {
      queries: CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.externalProjectDiscovery.scan': async (
          params,
          context,
        ) => {
          if (!isDesktopPeerCaller(context.caller))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Desktop peer required.',
              retry: { kind: 'never' },
            });
          try {
            return await discoverExternalProjects(
              options,
              params,
              context.signal,
            );
          } catch (error) {
            context.signal.throwIfAborted();
            if (error instanceof CanopyOperationError) throw error;
            throw new CanopyOperationError(
              {
                kind: 'unavailable',
                code: CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_FAILED_CODE,
                message: 'Projects could not be scanned. Try again.',
                retry: { kind: 'same_request' },
              },
              error,
            );
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
