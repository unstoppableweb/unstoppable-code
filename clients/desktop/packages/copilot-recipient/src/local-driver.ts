import type {
  GitHubTokenProvider,
  SessionEvent,
  ToolResultObject,
} from '@github/copilot-sdk';
import { randomUUID } from 'node:crypto';
import {
  COPILOT_RECIPIENT_REASONING_EFFORTS,
  COPILOT_RECIPIENT_LIMITS,
  CopilotAssistantPatchSchema,
  CopilotToolObservationSchema,
  type CopilotCallbackReply,
  type CopilotCallbackRequest,
  type CopilotRecipientResult,
} from '@canopy/protocol/copilot-recipient';
import {
  startCopilotRuntime,
  type CopilotRuntimeOptions,
  type OwnedCopilotRuntime,
} from './runtime';
import type { CopilotLocalExecution, CopilotLocalRuntime } from './local-host';
import type { CopilotSessionPolicy } from './session-policy';
import { runCopilotTurn, type CopilotTurnOptions } from './turn-driver';
import { parseCopilotWire } from './failure';
import {
  COPILOT_WIRE_BOUNDS,
  COPILOT_WIRE_BYTES,
  COPILOT_WIRE_TEXT,
  copilotWireId,
  fitsCopilotWireText,
  offeredCopilotChoices,
  splitCopilotWireText,
} from './wire-bounds';
import { copilotToolOutput, cutText } from './shortened-text';
import { isCopilotRecord } from './tool-input';
import {
  CopilotObservationTextRedactor,
  redactCopilotTextParts,
  redactCopilotToolValue,
} from './text-redaction';

function boundedToolText(value: string): string {
  return fitsCopilotWireText(value) ? value : cutText(value, 16_384);
}
function withWireIds(event: SessionEvent): unknown {
  const ids = (record: object, keys: readonly string[]): object => ({
    ...record,
    ...Object.fromEntries(
      Object.entries(record).flatMap(([key, value]: [string, unknown]) =>
        keys.includes(key) && typeof value === 'string'
          ? [[key, copilotWireId(value)]]
          : [],
      ),
    ),
  });
  return {
    ...ids(event, ['id', 'parentId', 'agentId']),
    data: ids(event.data, ['toolCallId', 'parentToolCallId']),
  };
}
function toolObservation(
  event: SessionEvent,
  redactor: CopilotObservationTextRedactor,
  maskOutput: (toolCallId: string, output: string) => void,
):
  | Extract<CopilotCallbackRequest, { kind: 'observation' }>['event']
  | undefined {
  try {
    if (event.type === 'tool.execution_complete') {
      const result = event.data.result;
      const output = copilotToolOutput(event.data);
      redactor.beginEvent();
      event = {
        ...event,
        data: {
          ...event.data,
          ...(result
            ? {
                result: {
                  ...result,
                  content: redactor.redact(result.content),
                  ...(result.detailedContent === undefined
                    ? {}
                    : {
                        detailedContent: redactor.redact(
                          result.detailedContent,
                        ),
                      }),
                  ...(result.contents === undefined
                    ? {}
                    : {
                        contents: result.contents.map((block) =>
                          block.type === 'text'
                            ? {
                                ...block,
                                text: redactor.redact(block.text),
                              }
                            : block,
                        ),
                      }),
                },
              }
            : {}),
          ...(event.data.error
            ? {
                error: {
                  ...event.data.error,
                  message: redactor.redact(event.data.error.message),
                },
              }
            : {}),
        },
      };
      const maskedOutput = copilotToolOutput(event.data);
      if (maskedOutput !== output)
        maskOutput(event.data.toolCallId, maskedOutput);
    }
    let candidate: SessionEvent = event;
    if (event.type === 'tool.execution_complete' && event.data.result) {
      const result = event.data.result;
      const bounded = {
        ...event,
        data: {
          ...event.data,
          result: { content: cutText(result.content, 16_384) },
        },
      };
      if (
        result.content.length > 65_536 ||
        (result.detailedContent?.length ?? 0) > 65_536 ||
        (result.contents?.length ?? 0) > 256 ||
        result.contents?.some(
          (block) => block.type === 'text' && block.text.length > 65_536,
        )
      )
        candidate = bounded;
      else {
        candidate = {
          ...event,
          data: {
            ...event.data,
            result: {
              ...result,
              contents: result.contents?.some((block) => block.type !== 'text')
                ? undefined
                : result.contents,
            },
          },
        };
        if (
          Buffer.byteLength(JSON.stringify(candidate), 'utf8') >
          COPILOT_WIRE_BYTES
        )
          candidate = bounded;
      }
    }
    const projected = CopilotToolObservationSchema.safeParse(
      withWireIds(candidate),
    );
    if (
      !projected.success ||
      Buffer.byteLength(JSON.stringify(projected.data), 'utf8') >
        COPILOT_WIRE_BYTES
    )
      return undefined;
    return projected.data;
  } catch {
    return undefined;
  }
}
function wirePatches(
  patch: unknown,
  observedOutputs: ReadonlyMap<string, string>,
): unknown[] {
  if (!isCopilotRecord(patch)) return [patch];
  const { index, block, appendText } = patch;
  if (typeof appendText === 'string')
    return splitCopilotWireText(appendText).map((part) => ({
      index,
      appendText: part,
    }));
  if (!isCopilotRecord(block)) return [patch];
  if (
    (block.type === 'text' || block.type === 'thinking') &&
    typeof block.text === 'string'
  ) {
    const [first, ...rest] = splitCopilotWireText(block.text);
    return [
      { ...patch, block: { ...block, text: first } },
      ...rest.map((part) => ({ index, appendText: part })),
    ];
  }
  if (block.type === 'tool_use' && wireBytes(patch) > COPILOT_WIRE_BYTES)
    return [{ ...patch, block: { ...block, display: undefined } }];
  if (block.type !== 'tool_result' || typeof block.output !== 'string')
    return [patch];
  const output =
    typeof block.toolUseId === 'string'
      ? (observedOutputs.get(block.toolUseId) ?? block.output)
      : block.output;
  return [{ ...patch, block: { ...block, output: boundedToolText(output) } }];
}
function wireBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
function wirePatchGroups(
  patches: readonly unknown[],
  observedOutputs: ReadonlyMap<string, string>,
): unknown[][] {
  const groups: unknown[][] = [];
  let bytes = 0;
  for (const patch of patches.flatMap((entry) =>
    wirePatches(entry, observedOutputs),
  )) {
    const added = wireBytes(patch);
    const group = groups[groups.length - 1];
    if (group && group.length < 256 && bytes + added <= COPILOT_WIRE_BYTES) {
      group.push(patch);
      bytes += added;
    } else {
      groups.push([patch]);
      bytes = added;
    }
  }
  return groups;
}

export interface CopilotLocalPolicy extends Pick<
  CopilotTurnOptions,
  | 'workingDirectory'
  | 'configDirectory'
  | 'systemPrompt'
  | 'mcpServers'
  | 'skillDirectories'
  | 'secretValues'
  | 'timeoutMs'
> {
  readonly tools?: CopilotSessionPolicy['tools'];
}
function unavailable(): never {
  throw new Error('Copilot recipient unavailable.');
}
const TURN_STEP_CALLBACKS: ReadonlySet<CopilotCallbackRequest['kind']> =
  new Set(['history', 'notice', 'observation']);
function callbackQueue(
  callback: CopilotLocalExecution['callback'],
): CopilotLocalExecution['callback'] {
  let free = COPILOT_RECIPIENT_LIMITS.callbacks - 2;
  const waiting: (() => void)[] = [];
  return async (request) => {
    if (TURN_STEP_CALLBACKS.has(request.kind)) return callback(request);
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await callback(request);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
async function notice(
  callback: CopilotLocalExecution['callback'],
  request: Extract<CopilotCallbackRequest, { kind: 'notice' }>,
): Promise<void> {
  const reply = await callback(request);
  if (reply.kind !== 'notice' || !reply.accepted) unavailable();
}
function boundedJson(value: unknown): string | undefined {
  const encoded = JSON.stringify(value);
  if (!encoded) unavailable();
  return Buffer.byteLength(encoded, 'utf8') <= COPILOT_WIRE_TEXT
    ? encoded
    : undefined;
}
const INPUT_TOO_LARGE =
  'This tool input is too large (over 64 KB). Split it into smaller calls and try again.';
function allowed(
  reply: CopilotCallbackReply,
  kind: 'approval' | 'permission',
): boolean {
  return reply.kind === kind && reply.allow;
}

type DriverRuntime = Pick<
  OwnedCopilotRuntime,
  'identity' | 'exited' | 'isClosed' | 'close'
> & {
  client: CopilotTurnOptions['runtime']['client'] & {
    rpc: {
      models: Pick<OwnedCopilotRuntime['client']['rpc']['models'], 'list'>;
      account: Pick<
        OwnedCopilotRuntime['client']['rpc']['account'],
        'getQuota'
      >;
    };
  };
};
export function bindCopilotLocalRuntime(
  owned: DriverRuntime,
  policy: CopilotLocalPolicy,
): CopilotLocalRuntime {
  return {
    identity: owned.identity,
    exited: owned.exited,
    isClosed: () => owned.isClosed(),
    close: () => owned.close(),
    async execute(purpose, context) {
      context.signal.throwIfAborted();
      if (purpose === 'models' || purpose === 'setup-probe') {
        const gitHubToken = await context.token();
        context.admit();
        context.signal.throwIfAborted();
        const response = await owned.client.rpc.models.list({ gitHubToken });
        context.signal.throwIfAborted();
        if (purpose === 'setup-probe')
          return { kind: 'setup-probe', available: true };
        if (response.models.length > 256) unavailable();
        return {
          kind: 'models',
          models: response.models
            .filter((model) => model.policy?.state === 'enabled')
            .map(
              (
                model,
              ): Extract<
                CopilotRecipientResult,
                { kind: 'models' }
              >['models'][number] => {
                const contextWindow =
                  model.capabilities.limits?.max_context_window_tokens;
                return {
                  id: model.id,
                  name: model.name,
                  supportsVision: model.capabilities.supports?.vision === true,
                  reasoningEfforts: (
                    ['none', ...COPILOT_RECIPIENT_REASONING_EFFORTS] as const
                  ).filter(
                    (effort) =>
                      model.capabilities.supports?.reasoningEffort === true &&
                      model.supportedReasoningEfforts?.includes(effort),
                  ),
                  ...(typeof contextWindow === 'number' &&
                  Number.isSafeInteger(contextWindow) &&
                  contextWindow > 0
                    ? { contextWindow }
                    : {}),
                };
              },
            ),
        };
      }
      if (purpose === 'quota') {
        const gitHubToken = await context.token();
        context.admit();
        context.signal.throwIfAborted();
        const response = await owned.client.rpc.account.getQuota({
          gitHubToken,
        });
        context.signal.throwIfAborted();
        return {
          kind: 'quota',
          snapshots: Object.entries(response.quotaSnapshots)
            .slice(0, 16)
            .flatMap(([id, quota]) =>
              quota
                ? [
                    {
                      id,
                      unlimited: quota.isUnlimitedEntitlement === true,
                      ...(Number.isFinite(quota.remainingPercentage) &&
                      quota.remainingPercentage >= 0 &&
                      quota.remainingPercentage <= 100
                        ? { remainingPercentage: quota.remainingPercentage }
                        : {}),
                      ...(quota.resetDate &&
                      Number.isFinite(Date.parse(quota.resetDate))
                        ? { resetsAt: new Date(quota.resetDate).toISOString() }
                        : {}),
                    },
                  ]
                : [],
            ),
        };
      }
      const turn = context.turn;
      if (!turn) unavailable();
      const token = await context.token();
      context.admit();
      context.signal.throwIfAborted();
      const secretValues = [...(policy.secretValues ?? []), token];
      const observationRedactor = new CopilotObservationTextRedactor(
        secretValues,
      );
      const observedOutputs = new Map<string, string>();
      const callbackAbort = new AbortController();
      const queued = callbackQueue((request) => context.callback(request));
      const callback: CopilotLocalExecution['callback'] = (request) => {
        const decoded: unknown =
          'argumentsJson' in request
            ? JSON.parse(request.argumentsJson)
            : 'requestJson' in request
              ? JSON.parse(request.requestJson)
              : request;
        const payload = [request, decoded];
        if (
          JSON.stringify(redactCopilotToolValue(payload, secretValues)) !==
          JSON.stringify(payload)
        ) {
          callbackAbort.abort();
          unavailable();
        }
        return queued(request);
      };
      const turnId = copilotWireId(context.audience.operationId);
      let revision = 0;
      let observations = Promise.resolve();
      const result = await runCopilotTurn({
        ...policy,
        deferSuccessfulClose: true,
        model: turn.model,
        reasoningEffort: turn.reasoningEffort,
        prompt: turn.prompt,
        turnId,
        bounds: COPILOT_WIRE_BOUNDS,
        sessionId:
          context.audience.kind === 'resume'
            ? context.audience.sessionId
            : undefined,
        signal: AbortSignal.any([context.signal, callbackAbort.signal]),
        secretValues,
        runtime: {
          ...owned,
          failed: (error) => context.failed?.(error),
          finished: () => context.finished?.(),
          tokenProviderForSession: (sessionId): GitHubTokenProvider => {
            if (
              context.audience.kind === 'resume' &&
              sessionId !== context.audience.sessionId
            )
              unavailable();
            return async ({ host, sessionId: requested }) => {
              if (
                !requested ||
                (sessionId !== undefined && requested !== sessionId)
              )
                unavailable();
              return context.sessionToken(host, requested);
            };
          },
        },
        tools: policy.tools?.map((tool) => ({
          ...tool,
          handler: async (
            args,
            invocation,
          ): Promise<string | ToolResultObject> => {
            const argumentsJson = boundedJson(args);
            if (argumentsJson === undefined)
              return {
                textResultForLlm: INPUT_TOO_LARGE,
                resultType: 'failure',
              };
            const reply = await callback({
              kind: 'tool',
              toolCallId: copilotWireId(invocation.toolCallId),
              toolName: tool.name,
              argumentsJson,
            });
            if (reply.kind !== 'tool') unavailable();
            return reply.structured ?? reply.result;
          },
        })),
        onEvent: (event) => {
          if (
            !turn.observeTools ||
            (event.type !== 'tool.execution_start' &&
              event.type !== 'tool.execution_complete')
          )
            return;
          const projected = toolObservation(
            event,
            observationRedactor,
            (toolCallId, output) => {
              observedOutputs.set(
                `${turnId}:${copilotWireId(toolCallId)}`,
                boundedToolText(output),
              );
            },
          );
          if (!projected) return;
          observations = observations.then(async () => {
            const reply = await callback({
              kind: 'observation',
              event: projected,
            });
            if (reply.kind !== 'observation' || !reply.accepted) unavailable();
          });
          void observations.catch(() => undefined);
        },
        authorize: async (input) => {
          await observations;
          const argumentsJson = boundedJson(input.toolArgs);
          if (argumentsJson === undefined)
            return { decision: 'deny', message: INPUT_TOO_LARGE };
          const reply = await callback({
            kind: 'approval',
            toolCallId: randomUUID(),
            toolName: input.toolName,
            argumentsJson,
          });
          if (reply.kind !== 'approval') return { decision: 'deny' };
          const message =
            reply.message === undefined
              ? undefined
              : redactCopilotTextParts(
                  [reply.message],
                  [
                    ...secretValues,
                    policy.workingDirectory,
                    policy.configDirectory,
                  ],
                )[0];
          if (!reply.allow) return { decision: 'deny', message };
          const modifiedArgs: unknown =
            reply.modifiedArgumentsJson === undefined
              ? undefined
              : JSON.parse(reply.modifiedArgumentsJson);
          return {
            decision: 'allow',
            message,
            ...(modifiedArgs === undefined ? {} : { modifiedArgs }),
          };
        },
        requestManagedPermission: async (request) => {
          const requestJson = boundedJson(request);
          return {
            kind:
              requestJson !== undefined &&
              allowed(
                await callback({ kind: 'permission', requestJson }),
                'permission',
              )
                ? 'approved'
                : 'reject',
          };
        },
        onUserInputRequest: async (
          request,
        ): Promise<{ answer: string; wasFreeform: boolean }> => {
          await observations;
          const offered = offeredCopilotChoices(request.choices ?? []);
          const reply = await callback({
            kind: 'input',
            question: request.question,
            choices: offered.labels,
            allowFreeform: request.allowFreeform !== false || !offered.all,
          });
          if (reply.kind !== 'input') unavailable();
          return {
            answer: reply.wasFreeform
              ? reply.answer
              : offered.answer(reply.answer),
            wasFreeform: reply.wasFreeform,
          };
        },
        onSession: (sessionId) =>
          notice(callback, { kind: 'notice', name: 'session', sessionId }),
        onPromptAccepted: (sessionId) =>
          notice(callback, {
            kind: 'notice',
            name: 'prompt-accepted',
            sessionId,
          }),
        onToolsReady: (snapshot, servers) =>
          notice(callback, {
            kind: 'notice',
            name: 'tools-ready',
            digest: snapshot.digest,
            servers: servers.map((server) => ({
              name: server.name,
              status: server.status,
            })),
          }),
        beforePrompt: () =>
          notice(callback, { kind: 'notice', name: 'before-prompt' }),
        preparePrompt: async (sessionId) => {
          const parts: string[] = [];
          for (;;) {
            const reply = await callback({
              kind: 'history',
              sessionId,
              ...(parts.length > 0 && { part: parts.length }),
            });
            if (reply.kind !== 'history') unavailable();
            parts.push(reply.prompt);
            if (reply.more !== true) return parts.join('');
          }
        },
        onSessionUnavailable: turn.recoverMissingSession
          ? async (): Promise<never> => {
              await notice(callback, {
                kind: 'notice',
                name: 'session-unavailable',
              });
              unavailable();
            }
          : undefined,
        emit: (event): void => {
          if (context.signal.aborted) return;
          if (!Array.isArray(event.patches)) unavailable();
          for (const patches of wirePatchGroups(event.patches, observedOutputs))
            context.emit({
              kind: 'patch',
              patch: parseCopilotWire(CopilotAssistantPatchSchema, {
                ...event,
                revision: ++revision,
                patches,
              }),
            });
        },
      });
      await observations;
      return {
        kind: 'turn',
        ...result,
        text: fitsCopilotWireText(result.text)
          ? result.text
          : splitCopilotWireText(result.text)[0],
      };
    },
  };
}

export async function startCopilotLocalRuntime(
  options: CopilotRuntimeOptions,
  policy: CopilotLocalPolicy,
): Promise<CopilotLocalRuntime> {
  if (options.workingDirectory !== policy.workingDirectory) unavailable();
  return bindCopilotLocalRuntime(await startCopilotRuntime(options), policy);
}
