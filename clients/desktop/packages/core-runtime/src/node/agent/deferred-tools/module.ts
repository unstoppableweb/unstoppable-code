import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentDeferredToolsReloadAdmission,
  type DeferredToolsRecipient,
  type DeferredToolsReport,
} from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type { RuntimeService } from '../../../kernel/service-container';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import { validateId } from '../../identifiers';
import { KeyedOutcomes } from '../../operations/keyed-outcomes';
import {
  buildDeferredToolsCatalogFromSnapshot,
  classifyLoadItems,
  deferredProvider,
  IssuedDeferredRefs,
  loadDeferredToolsSchema,
  searchDeferredCatalogResult,
  searchDeferredToolsSchema,
  validateAndNormalizeDeferredToolsSelections,
  type LoadDeferredToolsResult,
} from './catalog-logic';
import {
  createDeferredToolsHostBridge,
  type DeferredToolsHostBridge,
  type DeferredToolsHostPort,
  type DeferredToolsReloadRequestInput,
} from './host-bridge';

export type { DeferredToolsHostBridge, DeferredToolsHostPort };

export const CORE_AGENT_DEFERRED_TOOLS_OPERATIONS: readonly string[] = [
  'core.agent.deferredTools.search',
  'core.agent.deferredTools.load',
  'core.agent.deferredTools.reload.begin',
  'core.agent.deferredTools.reload.finish',
  'core.agent.deferredTools.reload.cancel',
  'core.agent.deferredTools.hostRequests',
  'core.agent.deferredTools.hostRequest.respond',
];

export const CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [
  CORE_AGENT_DEFERRED_TOOLS_GRANTS.search,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS.load,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
];

export type DeferredToolsTurnHost = Pick<
  DeferredToolsHostPort,
  'readCatalog' | 'requestReload'
>;

export interface CoreAgentDeferredToolsModuleOptions {
  readonly brandInternalName?: string;
  readonly turnHost?: (
    recipient: DeferredToolsRecipient,
  ) => DeferredToolsTurnHost | undefined;
  readonly hostRequestTimeoutMs?: number;
  readonly requireHostGrant?: boolean;
  readonly ownReload?: (
    input: DeferredToolsReloadRequestInput & {
      readonly chosen?: ReturnType<
        typeof validateAndNormalizeDeferredToolsSelections
      >;
    },
    signal?: AbortSignal,
  ) => Promise<CoreAgentDeferredToolsReloadAdmission> | undefined;
}

export interface CoreAgentDeferredToolsModuleHandle {
  readonly module: RuntimeModule;
  readonly hostBridge: DeferredToolsHostBridge;
  readonly issuedRefs: IssuedDeferredRefs;
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function assertHostGrantIfRequired(
  caller: CanopyCallerDescriptor,
  required: boolean,
): void {
  if (!required) return;
  if (!caller.grants.includes(CORE_AGENT_DEFERRED_TOOLS_GRANTS.host)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Deferred tools operations require the launching desktop proven peer.',
      retry: { kind: 'never' },
    });
  }
}

function validateReloadRecipient(recipient: DeferredToolsRecipient): void {
  try {
    validateId(recipient.workspaceId, 'projectId');
    validateId(recipient.worktreeId, 'worktreeId');
    validateId(recipient.chatId, 'chatId');
  } catch {
    throw canopyInvalidArgumentError('Invalid deferred-tools chat scope.');
  }
}

function assertWritableReloadScope(workspaceId: string): void {
  if (workspaceId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.scopeReadOnly',
      message: 'This chat is read-only.',
      retry: { kind: 'never' },
    });
  }
}

export function createCoreAgentDeferredToolsModule(
  options: CoreAgentDeferredToolsModuleOptions = {},
): CoreAgentDeferredToolsModuleHandle {
  const brandInternalName = options.brandInternalName ?? 'canopy';
  const requireHostGrant = options.requireHostGrant ?? true;
  const hostBridge = createDeferredToolsHostBridge({
    ...(options.hostRequestTimeoutMs !== undefined
      ? { timeoutMs: options.hostRequestTimeoutMs }
      : {}),
  });
  const issuedRefs = new IssuedDeferredRefs();
  const hostFor = (recipient: DeferredToolsRecipient): DeferredToolsTurnHost =>
    options.turnHost?.(recipient) ?? hostBridge.port;
  const loads = new KeyedOutcomes<DeferredToolsReport>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
    forget: (error): boolean =>
      error instanceof CanopyOperationError &&
      (error.payload.code === 'core.agent.deferredTools.unavailable' ||
        error.payload.kind === 'unavailable' ||
        error.payload.kind === 'cancelled'),
  });

  const service: RuntimeService = {
    name: 'core.agent.deferredTools.hostBridge',
    plane: 'core',
    required: false,
    stop: {
      4: (): void => {
        hostBridge.dispose();
        issuedRefs.clear();
      },
    },
  };

  const module = defineRuntimeModule({
    name: 'core.agent.deferredTools',
    plane: 'core',
    services: [service],
    definitions: {
      queries: CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
        ...CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
        ...CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.agent.deferredTools.search': async (params, context) => {
          assertHostGrantIfRequired(context.caller, requireHostGrant);
          const pluginSelections =
            params.session.pluginSelections !== undefined
              ? validateAndNormalizeDeferredToolsSelections(
                  params.session.pluginSelections,
                  brandInternalName,
                )
              : undefined;
          const parsed = searchDeferredToolsSchema.safeParse(params.input);
          if (!parsed.success) {
            return {
              accepted: false,
              report: 'Invalid arguments for SearchDeferredTools.',
            };
          }
          const provider = deferredProvider(params.session.providerType);
          const snapshot = await hostFor(params.recipient).readCatalog(
            {
              provider,
              ...(pluginSelections ? { pluginSelections } : {}),
            },
            context.signal,
          );
          const catalog = buildDeferredToolsCatalogFromSnapshot({
            provider,
            entries: snapshot.entries,
            effectiveSelections: snapshot.effectiveSelections,
          });
          const results = parsed.data.queries.map((query) => {
            const result = searchDeferredCatalogResult(catalog, query.text, {
              kinds: query.kinds,
              limit: query.limit,
            });
            return {
              query: query.text,
              matches: result.matches,
              ...(result.unsupportedMatches > 0
                ? {
                    unsupportedMatches: result.unsupportedMatches,
                    unsupported: result.unsupported,
                  }
                : {}),
            };
          });
          issuedRefs.record(
            params.recipient,
            results.flatMap((result) =>
              result.matches.map((match) => match.ref),
            ),
          );
          return {
            accepted: true,
            report: jsonText({ provider, results }),
          };
        },
      },
      instructions: {
        'core.agent.deferredTools.load': (params, context) => {
          assertHostGrantIfRequired(context.caller, requireHostGrant);
          return loads.run(context, params, async () => {
            const pluginSelections =
              params.session.pluginSelections !== undefined
                ? validateAndNormalizeDeferredToolsSelections(
                    params.session.pluginSelections,
                    brandInternalName,
                  )
                : undefined;
            const parsed = loadDeferredToolsSchema.safeParse(params.input);
            if (!parsed.success) {
              return {
                accepted: false,
                report: 'Invalid arguments for LoadDeferredTools.',
              };
            }
            const provider = deferredProvider(params.session.providerType);
            const host = hostFor(params.recipient);
            const snapshot = await host.readCatalog(
              {
                provider,
                ...(pluginSelections ? { pluginSelections } : {}),
              },
              context.signal,
            );
            const catalog = buildDeferredToolsCatalogFromSnapshot({
              provider,
              entries: snapshot.entries,
              effectiveSelections: snapshot.effectiveSelections,
            });
            const classified = classifyLoadItems(
              catalog,
              parsed.data.items.map((item) => item.ref),
              (ref) => issuedRefs.wasIssued(params.recipient, ref),
            );
            const initialResult: LoadDeferredToolsResult = {
              status:
                classified.willEnable.length === 0
                  ? 'error'
                  : classified.rejected.length > 0
                    ? 'partial_success'
                    : 'success',
              willEnable: classified.willEnable,
              rejected: classified.rejected,
            };

            if (classified.willEnable.length === 0) {
              return {
                accepted: false,
                report: jsonText(initialResult),
              };
            }

            if (!params.toolCallId) {
              const missingIdResult: LoadDeferredToolsResult = {
                status: 'error',
                willEnable: [],
                rejected: [
                  ...initialResult.rejected,
                  ...classified.willEnable.map((item) => ({
                    ref: item.ref,
                    code: 'missing_tool_call_id' as const,
                    message:
                      'Cannot enable item because this tool call did not include a provider-owned tool call id.',
                  })),
                ],
              };
              return {
                accepted: false,
                report: jsonText(missingIdResult),
              };
            }

            const request: DeferredToolsReloadRequestInput = {
              recipient: params.recipient,
              toolCallId: params.toolCallId,
              ...(params.session.providerType
                ? { providerType: params.session.providerType }
                : {}),
              ...(params.session.interfaceMode
                ? { interfaceMode: params.session.interfaceMode }
                : {}),
              ...(params.session.assistantMode
                ? { assistantMode: params.session.assistantMode }
                : {}),
              additions: classified.additions,
              enabledResources: classified.willEnable,
            };
            const own =
              host === hostBridge.port
                ? options.ownReload?.(
                    {
                      ...request,
                      ...(pluginSelections && { chosen: pluginSelections }),
                    },
                    context.signal,
                  )
                : undefined;
            const admission = await (own ??
              host.requestReload(request, context.signal));

            if (!admission.accepted) {
              const message =
                admission.reason === 'reload_in_progress'
                  ? 'Another deferred-tools reload is already in progress for this chat.'
                  : 'Deferred tools cannot reload this chat right now. Continue with the tools you have.';
              const refusedResult: LoadDeferredToolsResult = {
                status: 'error',
                willEnable: [],
                rejected: [
                  ...initialResult.rejected,
                  ...classified.willEnable.map((item) => ({
                    ref: item.ref,
                    code: 'reload_in_progress' as const,
                    message,
                  })),
                ],
              };
              return {
                accepted: false,
                report: jsonText(refusedResult),
              };
            }

            return {
              accepted: true,
              report: jsonText({
                ...initialResult,
                ...(provider === 'opencode'
                  ? { requestId: admission.requestId }
                  : {}),
              }),
            };
          });
        },
        'core.agent.deferredTools.reload.begin': async (params, context) => {
          assertHostGrantIfRequired(context.caller, requireHostGrant);
          validateReloadRecipient(params.recipient);
          return hostBridge.port.beginReload(
            {
              recipient: params.recipient,
              toolCallId: params.toolCallId,
              requestId: params.requestId,
            },
            context.signal,
          );
        },
        'core.agent.deferredTools.reload.finish': async (params, context) => {
          assertHostGrantIfRequired(context.caller, requireHostGrant);
          validateReloadRecipient(params.recipient);
          return hostBridge.port.finishReload(
            {
              recipient: params.recipient,
              toolCallId: params.toolCallId,
              requestId: params.requestId,
            },
            context.signal,
          );
        },
        'core.agent.deferredTools.reload.cancel': async (params, context) => {
          assertHostGrantIfRequired(context.caller, requireHostGrant);
          assertWritableReloadScope(params.recipient.workspaceId);
          validateReloadRecipient(params.recipient);
          return hostBridge.port.cancelReload(
            {
              recipient: params.recipient,
              toolCallId: params.toolCallId,
              requestId: params.requestId,
              ...(params.reason !== undefined ? { reason: params.reason } : {}),
            },
            context.signal,
          );
        },
        'core.agent.deferredTools.hostRequest.respond': (params, context) =>
          Promise.resolve(
            hostBridge.respond(
              context.caller.clientInstanceId,
              params.requestId,
              params.outcome,
            ),
          ),
      },
      streams: {
        'core.agent.deferredTools.hostRequests': (_params, context, sink) =>
          Promise.resolve(
            hostBridge.subscribe(context.caller.clientInstanceId, (item) =>
              sink.emit(item),
            ),
          ),
      },
    },
  });

  return { module, hostBridge, issuedRefs };
}
