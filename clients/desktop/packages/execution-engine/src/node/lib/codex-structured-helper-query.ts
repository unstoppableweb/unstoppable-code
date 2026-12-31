import { createHash } from 'node:crypto';
import {
  codexServiceTierForSpeed,
  isCodexConfig,
  mapThinkingToReasoningEffort,
  type CodexConfig,
} from '../../lib/codex-model-config';
import {
  makeCodexStrictJsonSchema,
  normalizeCodexStructuredOutput,
} from '../../lib/codex-structured-output';
import { parseStructuredJsonResult } from '../../lib/claude-structured-output';
import { classifyAgentFailure } from '../../agent-failures/classifier';
import {
  HelperQuotaError,
  StructuredHelperQueryError,
} from '../../lib/helper-error-usage';
import { mergeHelperUsage, type HelperUsage } from '../../lib/helper-usage';
import type { ThinkingLevel } from '../../types/thinking';
import { isJsonValue } from '../codex-runtime/rollout-seed';
import type { CodexRuntimeService } from '../codex-runtime/runtime-service';
import type { CodexSpawnProfileRequest } from '../codex-runtime/profile';
import type { ThreadStartParams } from '../codex-runtime/generated/v2/ThreadStartParams';
import { prepareCodexReportOnlyThreadParams } from '../codex-runtime/report-only-thread';
import { resolveCodexMockAppServerOverride } from '../e2e-mock-env';
import { codexNativeMemoryThreadConfig } from './native-memory';

export interface CodexStructuredHelperQueryOptions {
  readonly runtime: CodexRuntimeService;
  readonly cwd: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schema: Record<string, unknown>;
  readonly localMemoryEnabled: boolean;
  readonly thinkingLevel?: ThinkingLevel;
  readonly supportedThinkingLevels?: readonly ThinkingLevel[];
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly signedInAccount?: string;
  readonly speed?: 'standard' | 'fast';
  readonly structuredOutputAttempts?: number;
  readonly signal: AbortSignal;
}

export const CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS = 3;

export const CODEX_STRUCTURED_OUTPUT_RETRY_NOTE = [
  'A previous attempt did not return JSON matching the required output schema.',
  'Respond with ONLY a JSON object matching the required output schema. Do not include markdown fences or explanatory text.',
].join('\n');

function isStructuredOutputFailure(
  message: string | null | undefined,
): boolean {
  const lower = (message ?? '').toLowerCase();
  return (
    lower.includes('structured output') ||
    lower.includes('json schema') ||
    lower.includes('output schema') ||
    lower.includes('schema validation')
  );
}

export interface CodexStructuredHelperQueryResult {
  readonly value: unknown;
  readonly usage: HelperUsage;
}

export const CODEX_STRUCTURED_HELPER_FAILED_MESSAGE =
  'The Codex helper run failed.';

function providerBlock(
  value: Readonly<Record<string, unknown>> | undefined,
): CodexConfig {
  if (value === undefined) return {};
  const config: unknown = { ...value };
  if (!isCodexConfig(config))
    throw new StructuredHelperQueryError(
      CODEX_STRUCTURED_HELPER_FAILED_MESSAGE,
      {},
    );
  return config;
}

async function withFixedFailure<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof StructuredHelperQueryError) throw error;
    throw new StructuredHelperQueryError(
      CODEX_STRUCTURED_HELPER_FAILED_MESSAGE,
      {},
    );
  }
}

function withSpentUsage(error: unknown, spent: HelperUsage): unknown {
  if (Object.keys(spent).length === 0) return error;
  return new StructuredHelperQueryError(
    CODEX_STRUCTURED_HELPER_FAILED_MESSAGE,
    spent,
  );
}

export async function runCodexStructuredHelperQuery(
  options: CodexStructuredHelperQueryOptions,
): Promise<CodexStructuredHelperQueryResult> {
  const outputSchema = makeCodexStrictJsonSchema(options.schema);
  if (!isJsonValue(options.schema) || !isJsonValue(outputSchema))
    throw new StructuredHelperQueryError(
      'Codex structured helper schema is not JSON-serializable',
      {},
    );
  const mock = resolveCodexMockAppServerOverride();
  const profile = {
    environment: { ...(mock?.env ?? {}) },
    configArgs: mock?.configArgs ?? [],
    ...(mock
      ? { mockProviderId: 'canopy-e2e' as const }
      : options.signedInAccount !== undefined && {
          signedInAccount: options.signedInAccount,
        }),
    threadOnlyProviderBaseUrl: true,
  } satisfies CodexSpawnProfileRequest;
  const config: NonNullable<ThreadStartParams['config']> = {
    service_tier: codexServiceTierForSpeed(options.speed ?? 'standard'),
    ...providerBlock(options.codexConfig),
    mcp_servers: {},
    ...codexNativeMemoryThreadConfig(options.localMemoryEnabled),
  };
  const reportOnly = await withFixedFailure(() =>
    prepareCodexReportOnlyThreadParams(
      options.runtime.admin(),
      options.cwd,
      config,
      profile,
    ),
  );
  const startThread = (): ReturnType<CodexRuntimeService['startThread']> =>
    withFixedFailure(() =>
      options.runtime.startThread({
        params: {
          cwd: options.cwd,
          model: options.model,
          approvalPolicy: 'never',
          developerInstructions: options.systemPrompt,
          selectedCapabilityRoots: [],
          ...reportOnly,
          experimentalRawEvents: false,
          ephemeral: true,
        },
        capabilitySnapshotId: createHash('sha256')
          .update(
            JSON.stringify({ roots: [], mcpServers: {}, dynamicTools: [] }),
          )
          .digest('hex'),
        capabilityLeaseKind: 'ephemeral',
        capabilityLeaseExpiresAt: new Date(
          Date.now() + 60 * 60_000,
        ).toISOString(),
        profile,
      }),
    );
  const attempts = Math.max(
    1,
    Math.floor(options.structuredOutputAttempts ?? 1),
  );
  let spent: HelperUsage = {};
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= attempts || options.signal.aborted;
    const userMessage =
      attempt === 1
        ? options.userMessage
        : `${options.userMessage}\n\n${CODEX_STRUCTURED_OUTPUT_RETRY_NOTE}`;
    const handle = await startThread().catch((error: unknown) => {
      throw withSpentUsage(error, spent);
    });
    try {
      const outcome = await withFixedFailure(() =>
        handle.runTurn({
          input: [{ type: 'text', text: userMessage, text_elements: [] }],
          ...(options.thinkingLevel && {
            effort: mapThinkingToReasoningEffort(
              options.thinkingLevel,
              options.model,
              false,
              options.supportedThinkingLevels,
            ),
          }),
          outputSchema,
          signal: options.signal,
        }),
      ).catch((error: unknown) => {
        throw withSpentUsage(error, spent);
      });
      const turnUsage: HelperUsage = {
        ...outcome.usage,
        messageCount: 1,
        assistantMessageCount: outcome.finalText ? 1 : 0,
      };
      const usage =
        attempt === 1 ? turnUsage : mergeHelperUsage(spent, turnUsage);
      if (outcome.status !== 'completed') {
        if (
          options.codexConfig?.model_provider === 'canopy_account_proxy' &&
          outcome.status === 'failed' &&
          classifyAgentFailure({
            provider: 'codex',
            model: options.model,
            accountScope: 'native',
            events: [],
            error: new Error(outcome.error ?? ''),
          })?.kind === 'provider_usage_limit'
        )
          throw new HelperQuotaError(usage);
        if (!last && isStructuredOutputFailure(outcome.error)) {
          spent = usage;
          continue;
        }
        throw new StructuredHelperQueryError(
          CODEX_STRUCTURED_HELPER_FAILED_MESSAGE,
          usage,
        );
      }
      const parsed: unknown = parseStructuredJsonResult(outcome.finalText);
      if ((parsed === undefined || parsed === null) && !last) {
        spent = usage;
        continue;
      }
      return {
        value: normalizeCodexStructuredOutput(parsed, options.schema),
        usage,
      };
    } finally {
      await handle.delete().catch(() => undefined);
    }
  }
}
