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

/*
 * The report-only Codex structured helper query (CAN-9909 B2c): one
 * ephemeral Codex thread that answers with a JSON value. The core daemon's
 * agent host runs it on its own Codex runtime; the core daemon never imports
 * it. The thread is report-only: no tools, no MCP server, no network, and
 * the route's provider block is the only caller config merged in.
 *
 * The route's provider block can name an AI Credits or account-proxy route,
 * whose base URL path is the route's capability. It goes into the thread
 * config, sent over the app-server's stdin, and nowhere else: never the
 * app-server's command line, which other local users can read. A failure
 * here carries a fixed message and the turn's usage, never the provider's
 * or the app-server's error text.
 */

export interface CodexStructuredHelperQueryOptions {
  readonly runtime: CodexRuntimeService;
  readonly cwd: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schema: Record<string, unknown>;
  readonly localMemoryEnabled: boolean;
  readonly thinkingLevel?: ThinkingLevel;
  /** The route's Codex provider block (AI Credits, account proxy, Ollama). */
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  /** The admitted speed (CAN-9910); Regular when absent. */
  readonly speed?: 'standard' | 'fast';
  /**
   * Attempts in all when the answer does not parse or fails the output
   * schema (CAN-9910, as Workflow Advisor's own Codex turn did): each retry
   * starts a new thread with the whole prompt and a fixed correction. One
   * when absent.
   */
  readonly structuredOutputAttempts?: number;
  readonly signal: AbortSignal;
}

/** Workflow Advisor's attempts for a malformed structured answer. */
export const CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS = 3;

/** The fixed correction a retry adds; no provider or app-server text. */
export const CODEX_STRUCTURED_OUTPUT_RETRY_NOTE = [
  'A previous attempt did not return JSON matching the required output schema.',
  'Respond with ONLY a JSON object matching the required output schema. Do not include markdown fences or explanatory text.',
].join('\n');

/** A failed turn whose error says the answer missed the output schema. */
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
  /** The normalized JSON answer, or undefined when the model gave none. */
  readonly value: unknown;
  readonly usage: HelperUsage;
}

/** A failed Codex helper's fixed message: no provider or route text. */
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

/**
 * Runs one runtime step, replacing whatever it throws with the fixed
 * failure: an app-server's error text can quote its stderr or the request.
 */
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

/**
 * A failure that also counts the usage of the attempts before it. Only the
 * fixed launch and turn failures reach here, and they carry no usage.
 */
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
    ...(mock ? { mockProviderId: 'canopy-e2e' as const } : {}),
    // The route's base URL stays out of the app-server's argv.
    threadOnlyProviderBaseUrl: true,
  } satisfies CodexSpawnProfileRequest;
  const config: NonNullable<ThreadStartParams['config']> = {
    service_tier: codexServiceTierForSpeed(options.speed ?? 'standard'),
    ...providerBlock(options.codexConfig),
    // Re-emitted after the provider block so it cannot carry MCP servers.
    mcp_servers: {},
    // Merged last so the native-memory suppression always applies (CAN-1969).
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
  // Usage of the attempts a retry replaced, so the run's cost counts them.
  let spent: HelperUsage = {};
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= attempts || options.signal.aborted;
    // A retry is a new thread with the whole prompt: the failed attempt's
    // answer is never built on.
    const userMessage =
      attempt === 1
        ? options.userMessage
        : `${options.userMessage}\n\n${CODEX_STRUCTURED_OUTPUT_RETRY_NOTE}`;
    // A retry that cannot start or finish its turn still reports what the
    // attempts before it spent.
    const handle = await startThread().catch((error: unknown) => {
      throw withSpentUsage(error, spent);
    });
    try {
      // A crashed or exited app-server rejects the turn; it fails fixed here.
      const outcome = await withFixedFailure(() =>
        handle.runTurn({
          input: [{ type: 'text', text: userMessage, text_elements: [] }],
          ...(options.thinkingLevel && {
            effort: mapThinkingToReasoningEffort(
              options.thinkingLevel,
              options.model,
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
      // Undefined or null: the answer is not JSON.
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
