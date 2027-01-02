import type {
  AgentProviderType,
  AssistantMode,
  ChatInterfaceMode,
  ChatTabPluginSelections,
  DeferredResourceSummary,
  DeferredToolsReloadAdditions,
  DeferredToolsReloadScopeKey,
  LoadDeferredToolRejection,
  LoadDeferredToolRejectionCode,
  LoadDeferredToolsResult,
} from '@canopy/desktop-shared/types';
import type {
  DeferredToolProvider,
  SearchDeferredToolsInput,
} from '@canopy/desktop-shared/types';
import {
  buildDeferredToolsCatalog,
  classifyLoadItems,
  searchDeferredCatalogResult,
} from './catalog';
import {
  loadDeferredToolsSchema,
  searchDeferredToolsSchema,
} from './definitions';
import { recordIssuedDeferredRefs, wasDeferredRefIssued } from './issued-refs';

export interface DeferredToolsReloadSink {
  request(input: {
    readonly toolCallId: string;
    readonly refs: readonly string[];
    readonly additions: DeferredToolsReloadAdditions;
    readonly enabledResources: readonly DeferredResourceSummary[];
  }):
    | { accepted: true; reloadId: string }
    | {
        accepted: false;
        code: 'reload_in_progress' | 'reload_limit';
        message: string;
      };
}

export interface DeferredToolsExecutorRuntime {
  scope: DeferredToolsReloadScopeKey;
  providerType?: AgentProviderType;
  interfaceMode?: ChatInterfaceMode;
  assistantMode?: AssistantMode;
  pluginSelections?: ChatTabPluginSelections;
  allowed?: boolean;
  reloadSink?: DeferredToolsReloadSink;
}

type DeferredLoadRejection = Omit<LoadDeferredToolRejection, 'code'> & {
  code: LoadDeferredToolRejectionCode | 'reload_limit';
};

type DeferredLoadResult = Omit<LoadDeferredToolsResult, 'rejected'> & {
  rejected: DeferredLoadRejection[];
};

export interface DeferredToolsExecutionResult {
  text: string;
  isError?: boolean;
}

interface LoadDeferredToolsContext {
  toolUseId?: string;
}

function deferredProvider(
  providerType: AgentProviderType | undefined,
): DeferredToolProvider {
  return providerType === 'codex' ? 'codex' : 'claude';
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function deferredToolsUnavailable(): DeferredToolsExecutionResult {
  return {
    text: 'Deferred tools are not available for this chat. Instruct user to enable using the plugin picker from the chat composer.',
    isError: true,
  };
}

export async function executeSearchDeferredTools(
  rawArgs: unknown,
  runtime: DeferredToolsExecutorRuntime,
): Promise<DeferredToolsExecutionResult> {
  if (runtime.allowed === false) {
    return deferredToolsUnavailable();
  }
  const parsed = searchDeferredToolsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      text: 'Invalid arguments for SearchDeferredTools.',
      isError: true,
    };
  }
  const provider = deferredProvider(runtime.providerType);
  const catalog = await buildDeferredToolsCatalog({
    provider,
    pluginSelections: runtime.pluginSelections,
  });
  const input: SearchDeferredToolsInput = parsed.data;
  const results = input.queries.map((query) => {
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
  recordIssuedDeferredRefs(
    runtime.scope,
    results.flatMap((result) => result.matches.map((match) => match.ref)),
  );
  return { text: jsonText({ provider, results }) };
}

export async function executeLoadDeferredTools(
  rawArgs: unknown,
  runtime: DeferredToolsExecutorRuntime,
  context?: LoadDeferredToolsContext,
): Promise<DeferredToolsExecutionResult> {
  const { reloadSink } = runtime;
  if (runtime.allowed === false || !reloadSink) {
    return deferredToolsUnavailable();
  }
  const parsed = loadDeferredToolsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      text: 'Invalid arguments for LoadDeferredTools.',
      isError: true,
    };
  }
  const provider = deferredProvider(runtime.providerType);
  const catalog = await buildDeferredToolsCatalog({
    provider,
    pluginSelections: runtime.pluginSelections,
  });
  const classified = classifyLoadItems(
    catalog,
    parsed.data.items.map((item) => item.ref),
    (ref) => wasDeferredRefIssued(runtime.scope, ref),
  );
  const { willEnable, rejected, additions } = classified;
  const result: LoadDeferredToolsResult = {
    status:
      willEnable.length === 0
        ? 'error'
        : rejected.length > 0
          ? 'partial_success'
          : 'success',
    willEnable,
    rejected,
  };

  if (willEnable.length === 0) {
    return { text: jsonText(result), isError: true };
  }

  if (!context?.toolUseId) {
    return {
      text: jsonText({
        ...result,
        status: 'error',
        rejected: [
          ...rejected,
          ...willEnable.map((item) => ({
            ref: item.ref,
            code: 'missing_tool_call_id' as const,
            message:
              'Cannot enable item because this tool call did not include a provider-owned tool call id.',
          })),
        ],
        willEnable: [],
      }),
      isError: true,
    };
  }
  const admission = reloadSink.request({
    toolCallId: context.toolUseId,
    refs: willEnable.map((item) => item.ref),
    additions,
    enabledResources: willEnable,
  });
  if (!admission.accepted) {
    const refused: DeferredLoadResult = {
      status: 'error',
      willEnable: [],
      rejected: [
        ...rejected,
        ...willEnable.map((item): DeferredLoadRejection => ({
          ref: item.ref,
          code: admission.code,
          message: admission.message,
        })),
      ],
    };
    return { text: jsonText(refused), isError: true };
  }
  return { text: jsonText(result) };
}
