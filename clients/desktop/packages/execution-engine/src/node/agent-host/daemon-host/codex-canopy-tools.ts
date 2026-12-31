import { CANOPY_INJECTED_TOOL_REGISTRY } from '../../../lib/canopy-injected-tools';
import { buildLedgerPlanModeInstruction } from '../../../lib/ledger-tools/prompt';
import { watchCommandSchema } from '../../canopy-tools/input-schemas';
import type {
  CanopyToolKey,
  CanopyToolListing,
  CanopyToolServerRegistration,
  CanopyToolUiPort,
} from '../../canopy-tools/tool-server';
import type { DynamicToolCallParams } from '../../codex-runtime/generated/v2/DynamicToolCallParams';
import type { DynamicToolCallResponse } from '../../codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '../../codex-runtime/generated/v2/DynamicToolSpec';
import { isJsonValue } from '../../codex-runtime/rollout-seed';
import type {
  LedgerChatSettings,
  LedgerChatToolsSession,
} from '../../ledger-tools/runtime';
import type {
  CodexTurnTools,
  CodexTurnToolsTurn,
  OpenCodexTurnTools,
} from './codex-turn-tools';
import { questionAnswers } from './turn-questions';

export interface CodexTurnToolRoute extends Pick<
  CanopyToolServerRegistration,
  'local' | 'close'
> {
  readonly protection?: CodexTurnTools['protection'];
  readonly approved: (
    key: CanopyToolKey,
    input: unknown,
    toolUseId: string,
  ) => void;
  readonly ledger?: {
    mayExpose(): boolean;
    open(options: {
      readonly readSettings: () => LedgerChatSettings;
    }): Promise<LedgerChatToolsSession | null>;
  };
}

export type RegisterCodexTurnTools = (
  turn: Pick<
    CodexTurnToolsTurn,
    | 'turnRunId'
    | 'scope'
    | 'cwdRootId'
    | 'cwd'
    | 'messageId'
    | 'approvalMode'
    | 'personal'
    | 'model'
    | 'stop'
  >,
  signal: AbortSignal,
  ui: Pick<CanopyToolUiPort, 'requestUserAnswers'>,
) => Promise<CodexTurnToolRoute>;

const codexNameOf = (key: CanopyToolKey): string =>
  CANOPY_INJECTED_TOOL_REGISTRY[key].codexToolName;

function specOf({
  key,
  description,
  inputSchema,
}: CanopyToolListing): DynamicToolSpec {
  if (!isJsonValue(inputSchema))
    throw new Error(`The input schema of ${key} is not JSON.`);
  return { type: 'function', name: codexNameOf(key), description, inputSchema };
}

async function callTool(
  route: CodexTurnToolRoute,
  key: CanopyToolKey,
  { threadId, turnId, callId, arguments: input }: DynamicToolCallParams,
  signal: AbortSignal,
): Promise<DynamicToolCallResponse> {
  const toolUseId = `codex-${callId}`;
  route.approved(key, input, toolUseId);
  const { text, isError, imageDataUrl } = await route.local.call(key, input, {
    toolUseId,
    toolUseIdStable: true,
    codexCallId: callId,
    invocationId: `codex:${threadId}:${turnId}:${callId}`,
    signal,
  });
  const output = route.protection ? route.protection.hide(text)?.value : text;
  if (typeof output !== 'string')
    return {
      success: false,
      contentItems: [
        { type: 'inputText', text: 'The result could not be shown safely.' },
      ],
    };
  return {
    success: isError !== true,
    contentItems: [
      { type: 'inputText', text: output },
      ...(imageDataUrl
        ? [{ type: 'inputImage' as const, imageUrl: imageDataUrl }]
        : []),
    ],
  };
}

export function createCodexTurnTools(
  register: RegisterCodexTurnTools,
): OpenCodexTurnTools {
  return async (turn): Promise<CodexTurnTools> => {
    const ended = new AbortController();
    const route = await register(
      turn,
      AbortSignal.any([turn.signal, ended.signal]),
      {
        requestUserAnswers: questionAnswers(turn.waits, (value) => {
          const hidden = turn.hide(value);
          return hidden && protection ? protection.hide(hidden.value) : hidden;
        }),
      },
    );
    const protection = route.protection;
    const close = (): void => {
      ended.abort();
      route.close();
    };
    try {
      const feed = route.ledger?.mayExpose()
        ? await route.ledger.open({
            readSettings: () => ({
              model: turn.model,
              thinkingEffort: turn.thinkingLevel,
              planMode: turn.planMode,
            }),
          })
        : null;
      const listed = await route.local.list();
      const keys = new Map(listed.map(({ key }) => [codexNameOf(key), key]));
      return {
        ...(protection && { protection }),
        specs: listed.map(specOf),
        guidance: feed?.systemPrompt() ?? null,
        planGuidance: feed ? buildLedgerPlanModeInstruction('codex') : null,
        commandOf: ({ tool, arguments: input }) =>
          keys.get(tool) === 'watch_command'
            ? watchCommandSchema.safeParse(input).data?.command
            : undefined,
        call: (call, signal) => {
          const key = keys.get(call.tool);
          if (key === undefined)
            throw new Error(`${call.tool} is not a tool of this turn.`);
          return callTool(route, key, call, signal);
        },
        close: () => {
          feed?.dispose();
          close();
        },
      };
    } catch (error) {
      close();
      throw error;
    }
  };
}
