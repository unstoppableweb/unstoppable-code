import { realpathSync } from 'node:fs';
import { createDaemonChatContentReadsModule } from '../../../../../core-daemon/src/chat-host-reads-content';
import {
  CORE_QUERY_DEFINITIONS,
  CoreChatVisualReadResultSchema,
  CoreChatToolOutputReadResultSchema,
} from '@canopy/protocol/canopy-core';
import type {
  ChatStateReadRoute,
  DaemonChatContentReads,
} from '../../canopy-runtime/daemon-chat-route';
import {
  createDaemonChatHistoryArchiveModule,
  createDaemonChatHistoryArchiveStorage,
} from '../../../../../core-daemon/src/chat-host-history-archive';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { randomUUID } from 'node:crypto';
import {
  createCanopyDispatcher,
  type RuntimeModule,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type * as Storage from '@canopy/core-runtime/storage';
import type * as CoreRuntime from '@canopy/core-runtime';
import type * as DaemonPorts from '../../../../../core-daemon/src/chat-host-ports';
import type * as DaemonReads from '../../../../../core-daemon/src/chat-host-reads';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { createDaemonChatHistoryRecordsModule } from '../../../../../core-daemon/src/chat-host-history-records';
import { createDaemonChatHistoryWritesModule } from '../../../../../core-daemon/src/chat-host-history-writes';
import { createDaemonChatReadsModule } from '../../../../../core-daemon/src/chat-host-reads';
import { createDaemonChatStoredAttachmentsModule } from '../../../../../core-daemon/src/chat-host-stored-attachments';
import { createDaemonChatStandaloneModule } from '../../../../../core-daemon/src/chat-host-standalone';
import type * as SelectionRewrite from '../../../../../core-daemon/src/chat-host-selection-rewrite';

interface HistoryGoldenClient {
  manifest: { has(kind: string, name: string): boolean };
  contentReads: DaemonChatContentReads;
  query(name: string, params: unknown): Promise<unknown>;
  instruction(
    name: string,
    params: unknown,
    options?: { metadata?: { idempotencyKey?: string } },
  ): Promise<unknown>;
  untrustedQuery(name: string, params: unknown): Promise<unknown>;
}

export function chatStateReadsForGolden(
  dataDir: string,
  repository: ChatStateV2Repository,
): {
  daemon: NonNullable<ChatStateReadRoute['daemon']>;
  release: () => void;
} {
  const dataRoot = realpathSync(dataDir);
  let release: (() => void) | undefined;
  let reads: CanopyDispatcher | undefined;
  jest.isolateModules(() => {
    release = jest
      .requireActual<typeof DaemonPorts>(
        '../../../../../core-daemon/src/chat-host-ports',
      )
      .installDaemonChatHostPorts({ dataRoot });
    const module = jest
      .requireActual<typeof DaemonReads>(
        '../../../../../core-daemon/src/chat-host-reads',
      )
      .createDaemonChatReadsModule({
        dataRoot,
        getRepository: () => repository,
      });
    reads = jest
      .requireActual<typeof CoreRuntime>('@canopy/core-runtime')
      .createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions,
        handlers: module.handlers,
      });
  });
  if (!release || !reads) throw new Error('core-daemon was not loaded');
  const dispatcher = reads;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-reads',
    interfaceKind: 'desktop',
    authorityId: 'local-desktop',
    grants: ['core.chat.read'],
  };
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error('Unexpected chat read'));
  return {
    release,
    daemon: {
      snapshot: async (params, attempt) => {
        attempt.markReached();
        return CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
          await dispatcher.query('core.chat.snapshot.get', params, { caller }),
        );
      },
      transcriptPage: async (params, attempt) => {
        attempt.markReached();
        return CORE_QUERY_DEFINITIONS['core.chat.transcript.page'].result.parse(
          await dispatcher.query('core.chat.transcript.page', params, {
            caller,
          }),
        );
      },
      list: unexpected,
      transcriptBlocksPage: unexpected,
    },
  };
}

export function historyDaemonForGolden(
  dataRoot: string,
  repository?: ChatStateV2Repository,
): HistoryGoldenClient {
  const ownershipRows = jest.requireActual<typeof Storage>(
    '@canopy/core-runtime/storage',
  ).STORAGE_OWNERSHIP;
  const dispatcher = (module: RuntimeModule): CanopyDispatcher =>
    createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    });
  const writes = dispatcher(
    createDaemonChatHistoryWritesModule({
      dataRoot,
      admitScopeWrite: (_scope, run) => run(),
      ownershipRows,
    }),
  );
  const reads = dispatcher(createDaemonChatHistoryRecordsModule(dataRoot));
  const archive = dispatcher(
    createDaemonChatHistoryArchiveModule({
      storage: createDaemonChatHistoryArchiveStorage({
        dataRoot,
        getRepository: () => repository,
        ownershipRows,
      }),
    }),
  );
  const transcript = dispatcher(
    createDaemonChatReadsModule({ dataRoot, getRepository: () => undefined }),
  );
  const files = dispatcher(
    createDaemonChatStoredAttachmentsModule({
      dataRoot,
      getRepository: () => repository,
      ownershipRows,
    }),
  );
  const standalone = dispatcher(
    createDaemonChatStandaloneModule({
      dataRoot,
      getRepository: () => repository,
      admitScopeWrite: (_scope, run) => run(),
      ownershipRows,
    }),
  );
  const STANDALONE_INSTRUCTIONS: ReadonlySet<string> = new Set([
    'core.chat.standalone.init',
    'core.chat.history.archive.resume',
  ]);
  const selections = (): CanopyDispatcher =>
    dispatcher(
      jest
        .requireActual<typeof SelectionRewrite>(
          '../../../../../core-daemon/src/chat-host-selection-rewrite',
        )
        .createDaemonChatSelectionRewriteModule({
          dataRoot,
          getRepository: () => repository,
          requireWriter: () => undefined,
          admit: (_scope, run) => run(),
        }),
    );
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-reads',
    interfaceKind: 'desktop',
    authorityId: 'local-desktop',
    grants: ['core.chat.read', 'core.chat.write'],
    dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
  };
  const content = dispatcher(
    createDaemonChatContentReadsModule({
      dataRoot,
      getRepository: () => undefined,
    }),
  );
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error('Unexpected archive read'));
  const contentReads: DaemonChatContentReads = {
    contentRead: unexpected,
    directoryList: unexpected,
    sendReceipt: unexpected,
    toolOutputRead: async (params, attempt) => {
      attempt.markReached();
      return CoreChatToolOutputReadResultSchema.parse(
        await content.query('core.chat.toolOutput.read', params, { caller }),
      );
    },
    visualRead: async (params, attempt) => {
      attempt.markReached();
      return CoreChatVisualReadResultSchema.parse(
        await content.query('core.chat.visual.read', params, { caller }),
      );
    },
  };
  const untrusted = { ...caller };
  delete untrusted.dispatchTagPrincipal;
  return {
    manifest: { has: () => true },
    contentReads,
    query: (name: string, params: unknown): Promise<unknown> =>
      (name === 'core.chat.transcript.page'
        ? transcript
        : name === 'core.chat.history.archive.get'
          ? archive
          : name === 'core.chat.storedAttachments.get'
            ? files
            : reads
      ).query(name, params, {
        caller:
          name === 'core.chat.storedAttachments.get'
            ? { ...caller, grants: ['core.chat.read', 'core.chat.host'] }
            : caller,
      }),
    instruction: (
      name: string,
      params: unknown,
      options?: { metadata?: { idempotencyKey?: string } },
    ): Promise<unknown> => {
      if (name === 'core.chat.selections.rewrite')
        return selections().instruction(name, params, {
          caller: {
            ...caller,
            clientInstanceId: 'electron-main:chat-scope',
            grants: ['core.chat.flush', 'core.chat.host'],
          },
          metadata: options?.metadata,
        });
      return (
        STANDALONE_INSTRUCTIONS.has(name) ? standalone : writes
      ).instruction(name, params, {
        caller: {
          ...caller,
          clientInstanceId: 'electron-main:chat-lifecycle',
        },
        metadata: STANDALONE_INSTRUCTIONS.has(name)
          ? options?.metadata
          : {
              idempotencyKey: options?.metadata?.idempotencyKey ?? randomUUID(),
            },
      });
    },
    untrustedQuery: (name: string, params: unknown): Promise<unknown> =>
      reads.query(name, params, { caller: untrusted }),
  };
}
