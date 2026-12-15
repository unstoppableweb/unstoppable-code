// ---------------------------------------------------------------------------
// One structured helper call for a Bot task (CAN-9946 avatar, CAN-10030 share
// fix) on this computer's small-tasks helper model:
// `preferences.branchNamingModel`, its organization policy check,
// report-only, no tools, no MCP, no project settings. Nothing here writes.
//
// Each task keeps its own prompt, schema and reply check; this module is the
// one place that resolves the route and runs it through the helper worker.
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { getExecutionHarnessForModel } from '@canopy/desktop-shared/types';
import {
  linkHelperAbort,
  runHelperThroughWorker,
} from '../helper-runs/helper-runs';
import {
  codexStructuredHelperRunner,
  runStructuredHelper,
  structuredHelperReportOnlyPermission,
} from '../integration/structured-helper-dispatch';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from '../lib/preferences-store';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';

const SCOPE = { workspaceId: APP_ADVISOR_PROJECT_ID } as const;

const BOT_HELPER_KIND = {
  avatar: 'bot_avatar_generation',
  shareFix: 'bot_share_fix',
} as const;

export interface BotHelperRequest<T> {
  readonly task: keyof typeof BOT_HELPER_KIND;
  readonly label: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  /** The single prompt a Codex model gets. */
  readonly codexPrompt: string;
  readonly schema: Record<string, JsonValue>;
  readonly isResult: (value: unknown) => value is T;
  readonly timeoutMs: number;
}

/** The route's work owner, or `policy_blocked` when policy refuses the model. */
async function admitModel(
  model: string,
): Promise<
  | { readonly workOwner: Awaited<ReturnType<typeof resolveHelperWorkOwner>> }
  | 'policy_blocked'
> {
  const workOwner = await resolveHelperWorkOwner(SCOPE);
  return (await isModelBlockedByStoredPolicy(model, workOwner))
    ? 'policy_blocked'
    : { workOwner };
}

/** Whether a model can be used; resolves the route and sends nothing. */
export async function checkBotHelperModel(
  signal: AbortSignal,
): Promise<'available' | 'policy_blocked'> {
  const model = (await readPreferencesFile()).branchNamingModel;
  const admitted = await admitModel(model);
  if (admitted === 'policy_blocked') return admitted;
  const { workOwner } = admitted;
  const invocation = await resolveHelperInvocation(model, undefined, {
    signal,
    ...SCOPE,
    ...(workOwner === undefined ? {} : { workOwner }),
  });
  invocation.dispose?.();
  return 'available';
}

/**
 * The model call: the checked reply, `null` without one, or
 * `policy_blocked`. Throws on no billing source, abort or provider failure.
 */
export async function runBotHelper<T>(
  request: BotHelperRequest<T>,
  abortController: AbortController,
): Promise<T | null | 'policy_blocked'> {
  const preferences = await readPreferencesFile();
  const model = preferences.branchNamingModel;
  const admitted = await admitModel(model);
  if (admitted === 'policy_blocked') return admitted;
  const { workOwner } = admitted;
  const response = await runHelperThroughWorker({
    kind: BOT_HELPER_KIND[request.task],
    model,
    scope: SCOPE,
    origin: 'client',
    ...(workOwner === undefined ? {} : { workOwner }),
    signal: abortController.signal,
    launch: async (workerSignal) => {
      const unlink = linkHelperAbort(workerSignal, abortController);
      let invocation:
        | Awaited<ReturnType<typeof resolveHelperInvocation>>
        | undefined;
      try {
        invocation = await resolveHelperInvocation(model, undefined, {
          signal: abortController.signal,
          ...SCOPE,
          ...(workOwner === undefined ? {} : { workOwner }),
        });
        const localMemoryEnabled = await readLocalMemoryEnabledPreference();
        return getExecutionHarnessForModel(model) === 'codex'
          ? await codexStructuredHelperRunner.run<T>({
              repoPath: app.getPath('userData'),
              model: invocation.sdkModel ?? model,
              systemPrompt: request.systemPrompt,
              userMessage: request.userMessage,
              combinedPrompt: request.codexPrompt,
              schema: request.schema,
              thinkingLevel: preferences.branchNamingThinkingLevel,
              workspaceId: APP_ADVISOR_PROJECT_ID,
              localMemoryEnabled,
              permissionMode: 'report-only',
              ...(invocation.codexConfig === undefined
                ? {}
                : { codexConfigOverride: invocation.codexConfig }),
              waitForQuotaRecovery: invocation.waitForQuotaRecovery,
              abortController,
              isResult: request.isResult,
            })
          : await runStructuredHelper<T>({
              kind: BOT_HELPER_KIND[request.task],
              label: request.label,
              repoPath: app.getPath('userData'),
              model: invocation.sdkModel ?? model,
              provider:
                invocation.providerType === 'ollama' ? 'ollama' : 'claude',
              executionHarness: invocation.harness,
              maxTurns: 2,
              systemPrompt: request.systemPrompt,
              userMessage: request.userMessage,
              schema: request.schema,
              thinkingLevel: preferences.branchNamingThinkingLevel,
              localMemoryEnabled,
              abortController,
              timeoutMs: request.timeoutMs,
              workspaceId: APP_ADVISOR_PROJECT_ID,
              claudeEnvOverride: invocation.envOverride,
              waitForQuotaRecovery: invocation.waitForQuotaRecovery,
              isResult: request.isResult,
              permission: structuredHelperReportOnlyPermission(),
              settingSources: [],
              strictMcpConfig: true,
            });
      } finally {
        invocation?.dispose?.();
        unlink();
      }
    },
    usageOf: (result) => result.usage,
  });
  return response.value;
}
