import { createHash } from 'node:crypto';
import type { CodexTurnApprovalAnswer } from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { classifyCodexDynamicToolResult } from '@canopy/core-runtime/node/agent/codex-host-tool-result';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { flattenToolJsonSchema } from '@canopy/protocol/tool-schemas';
import {
  getCanonicalCanopyToolKey,
  isAgentSecretInjectedToolKey,
} from '../../../lib/canopy-injected-tools';
import { resolveGatewayToolSchemaProfile } from '../../../lib/gateway-model-availability';
import { dynamicToolSetId } from '../../codex-runtime/dynamic-tool-fingerprint';
import type { DynamicToolCallParams } from '../../codex-runtime/generated/v2/DynamicToolCallParams';
import type { DynamicToolCallResponse } from '../../codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '../../codex-runtime/generated/v2/DynamicToolSpec';
import type {
  CodexHostToolLimits,
  CodexHostToolPolicy,
} from '../../codex-runtime/thread-handle';
import type { DaemonAgentTurnWaits } from './server';
import type { CodexTurnSecrets } from './codex-turn-secrets';

export const DAEMON_CODEX_TURN_TOOLS_MESSAGE =
  "This chat's tools weren't ready, so your message wasn't sent. Send it again.";

export const CODEX_TURN_TOOL_LIMITS: CodexHostToolLimits = {
  argumentBytes: 384 * 1024,
  argumentValues: 50_000,
  resultBytes: 512 * 1024,
};
export const CODEX_TURN_TOOL_MAX_CALLS = 1_000;

export const CODEX_TURN_TOOL_RESULT_CUT =
  '\n\nThe rest of this result is left out, because it is over 512 KB.';

function fitResult(response: DynamicToolCallResponse): DynamicToolCallResponse {
  const fits = (candidate: DynamicToolCallResponse): boolean =>
    classifyCodexDynamicToolResult(
      candidate,
      CODEX_TURN_TOOL_LIMITS.resultBytes,
    ).kind === 'ok';
  if (fits(response)) return response;
  const text = response.contentItems
    .flatMap((item) => (item.type === 'inputText' ? [item.text] : []))
    .join('\n');
  const cutTo = (length: number): DynamicToolCallResponse => ({
    success: response.success,
    contentItems: [
      {
        type: 'inputText',
        text: `${text.slice(0, length)}${CODEX_TURN_TOOL_RESULT_CUT}`,
      },
    ],
  });
  let low = 0;
  let high = Math.min(text.length, CODEX_TURN_TOOL_LIMITS.resultBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cutTo(middle))) low = middle;
    else high = middle - 1;
  }
  const last = text.charCodeAt(low - 1);
  return cutTo(last >= 0xd800 && last <= 0xdbff ? low - 1 : low);
}

export interface CodexTurnToolsTurn {
  readonly turnRunId?: string;
  readonly scope: WorkerAgentTurnScope;
  readonly cwdRootId: string;
  readonly cwd: string;
  readonly messageId: string;
  readonly model: string;
  readonly thinkingLevel: string | null;
  readonly planMode: boolean;
  readonly approvalMode: () => ApprovalMode;
  readonly signal: AbortSignal;
  readonly waits: DaemonAgentTurnWaits;
  readonly hide: CodexTurnSecrets['hide'];
  readonly personal?: boolean;
  readonly stop?: () => void;
}

export interface CodexTurnProtection {
  hide(value: unknown): { readonly value: unknown } | undefined;
  events(payload: unknown): readonly unknown[];
}

export interface CodexTurnTools {
  readonly protection?: CodexTurnProtection;
  readonly specs: readonly DynamicToolSpec[];
  readonly guidance: string | null;
  readonly planGuidance: string | null;
  commandOf(call: DynamicToolCallParams): string | undefined;
  call(
    call: DynamicToolCallParams,
    signal: AbortSignal,
  ): Promise<DynamicToolCallResponse>;
  close(): void;
}

export type OpenCodexTurnTools = (
  turn: CodexTurnToolsTurn,
) => Promise<CodexTurnTools>;

export function codexTurnToolSpecs(
  tools: Pick<CodexTurnTools, 'specs'> | null,
  route: { readonly model: string; readonly gateway: boolean },
): DynamicToolSpec[] {
  if (!tools) return [];
  const flat =
    resolveGatewayToolSchemaProfile(route.model, route.gateway) === 'flat';
  return tools.specs.map((spec) =>
    flat && spec.type === 'function'
      ? { ...spec, inputSchema: flattenToolJsonSchema(spec.inputSchema) }
      : spec,
  );
}

export function snapshotWithTools(
  base: string,
  specs: readonly DynamicToolSpec[],
): string {
  return specs.length === 0
    ? base
    : createHash('sha256')
        .update(JSON.stringify([base, dynamicToolSetId([...specs])]))
        .digest('hex');
}

export const CODEX_CHILD_SECRET_TOOLS_MESSAGE =
  'RequestSecrets, RunWithSecrets and WriteSecretsFile are not available to subagents. Use them from the main conversation instead.';

export const CODEX_CHILD_LOAD_TOOLS_MESSAGE =
  'Subagents cannot load tools, because that restarts the whole turn. Ask the main agent to load what you need.';

function childRefusal(tool: string): string | undefined {
  const key = getCanonicalCanopyToolKey(tool);
  if (key === null) return undefined;
  if (isAgentSecretInjectedToolKey(key))
    return CODEX_CHILD_SECRET_TOOLS_MESSAGE;
  return key === 'load_deferred_tools'
    ? CODEX_CHILD_LOAD_TOOLS_MESSAGE
    : undefined;
}

function refused(text: string): DynamicToolCallResponse {
  return { success: false, contentItems: [{ type: 'inputText', text }] };
}

export function codexTurnToolPolicy(options: {
  readonly tools: CodexTurnTools;
  readonly specs: readonly DynamicToolSpec[];
  readonly delegation: CodexHostToolPolicy | null;
  readonly cwd: string;
  readonly allow: (
    call: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CodexTurnApprovalAnswer>;
  readonly isChild?: (call: DynamicToolCallParams) => boolean;
}): CodexHostToolPolicy {
  const { tools, specs, delegation, cwd, allow } = options;
  const isChild = (call: DynamicToolCallParams): boolean =>
    options.isChild?.(call) === true;
  const own = new Set(specs.map(({ name }) => name));
  const isOwn = ({ namespace, tool }: DynamicToolCallParams): boolean =>
    namespace === null && own.has(tool);
  return {
    allowedTools: [
      ...(delegation?.allowedTools ?? []),
      ...[...own].map((tool) => ({ namespace: null, tool })),
    ],
    authorize: (call, signal) =>
      isOwn(call)
        ? Promise.resolve(!signal.aborted)
        : (delegation?.authorize(call, signal) ?? Promise.resolve(false)),
    execute: async (call, signal, restartDeadline) => {
      if (!isOwn(call))
        return (
          delegation?.execute(call, signal, restartDeadline) ??
          refused('This tool is unavailable in this turn.')
        );
      const notForChildren = isChild(call) && childRefusal(call.tool);
      if (notForChildren) return refused(notForChildren);
      const command = tools.commandOf(call);
      const answer = await allow(
        { ...call, ...(command !== undefined && { command, cwd }) },
        signal,
      );
      if (!answer.allowed)
        return refused(
          answer.message ?? `${call.tool} wasn't approved, so it didn't run.`,
        );
      if (signal.aborted)
        return refused('This call was stopped before it was approved.');
      restartDeadline?.();
      return fitResult(await tools.call(call, signal));
    },
    timeoutMs: (call) =>
      isOwn(call) || typeof delegation?.timeoutMs !== 'number'
        ? undefined
        : delegation.timeoutMs,
    limits: (tool) => (own.has(tool) ? CODEX_TURN_TOOL_LIMITS : undefined),
    maxCalls: CODEX_TURN_TOOL_MAX_CALLS,
    allowsChild: (call) => isOwn(call) && isChild(call),
  };
}

export function codexTurnToolsTurn(
  turn: Pick<
    CodexTurnToolsTurn,
    | 'turnRunId'
    | 'scope'
    | 'cwd'
    | 'model'
    | 'approvalMode'
    | 'signal'
    | 'waits'
    | 'hide'
    | 'stop'
  >,
  launch: WorkerAgentTurnLaunch,
): CodexTurnToolsTurn {
  return {
    ...turn,
    personal:
      launch.surface === 'worktree' &&
      (launch.executionContext === null ||
        launch.executionContext === 'personal'),
    cwdRootId: launch.cwdRootId,
    messageId: launch.prompt.messageId,
    thinkingLevel: launch.model.thinkingLevel,
    planMode: launch.mode.planMode === true,
  };
}
