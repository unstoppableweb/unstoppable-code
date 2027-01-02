import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CopilotLaunchProjectionSchema,
  CopilotPolicyProjectionSchema,
  type CopilotLaunchProjection,
  type CopilotPolicyProjection,
  type CoreAgentCopilotRecipientFrameItem,
} from '@canopy/protocol/canopy-core';
import {
  COPILOT_RECIPIENT_LIMITS,
  CopilotLocalFrameSchema,
  CopilotToolReplyResultSchema,
  type CopilotAssistantPatch,
  type CopilotCallbackRequest,
  type CopilotCallbackReply,
  type CopilotRecipientAudience,
  type CopilotRecipientCommand,
  type CopilotRecipientOutcome,
  type CopilotRecipientPurpose,
  type CopilotRecipientRefusal,
  type CopilotRecipientResult,
  type CopilotSdkErrorType,
} from '@canopy/protocol/copilot-recipient';
import type { CopilotProcessOwner } from '@canopy/copilot-recipient/runtime';
import type { CopilotTurnRequest } from '@canopy/copilot-recipient/turn-driver';
import { CUT_MARK, cutText } from '@canopy/copilot-recipient/shortened-text';
import { redactCopilotTextParts } from '@canopy/copilot-recipient/text-redaction';
import {
  COPILOT_WIRE_TEXT,
  copilotPromptParts,
  copilotWireId,
  fitsCopilotWireText,
  splitCopilotWireText,
} from '@canopy/copilot-recipient/wire-bounds';
import type { CopilotRecipientHandle } from './recipient-handle';
import { copilotModelsFromSdk } from '@canopy/execution-engine/lib/copilot-models';

export interface CopilotConsumerChannel {
  opened: CopilotRecipientOutcome;
  receive(encoded: string): Promise<void>;
  disconnect(): void;
}
export interface CopilotConsumerLaunchOptions {
  owner: CopilotProcessOwner;
  cwd?: string;
  workspaceId?: string;
  executionKind?: 'agent' | 'pipeline';
  restrictedEnvironment?: boolean;
  environment?: Record<string, string>;
}
export interface CopilotConsumerPort {
  projectPolicy(
    request: CopilotTurnRequest | undefined,
    launch?: CopilotConsumerLaunchOptions,
  ): Promise<string>;
  releasePolicy(key: string): void;
  open(
    purpose: CopilotRecipientPurpose,
    audience: CopilotRecipientAudience,
    policyKey: string | undefined,
    write: (encoded: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<CopilotConsumerChannel>;
}
type Refused = Extract<CopilotRecipientOutcome, { kind: 'refused' }>;
class CopilotConsumerUnavailableError extends Error {
  readonly code = 'unavailable';
  readonly reason?: CopilotRecipientRefusal;
  readonly errorType?: CopilotSdkErrorType;
  constructor(refusal?: Refused) {
    super('Copilot runtime is unavailable.');
    this.name = 'CopilotConsumerUnavailableError';
    if (refusal) {
      this.reason = refusal.reason;
      if (refusal.errorType) this.errorType = refusal.errorType;
    }
  }
}
const failed = (refusal?: Refused): CopilotConsumerUnavailableError =>
  new CopilotConsumerUnavailableError(refusal);

type CopilotNoticeName = Extract<
  CopilotCallbackRequest,
  { kind: 'notice' }
>['name'];
export interface CopilotTurnFailure {
  readonly stage:
    | Exclude<CopilotCallbackRequest['kind'], 'notice'>
    | `notice:${CopilotNoticeName}`
    | 'frame'
    | 'renew'
    | 'run';
  readonly name: string;
  readonly code?: string;
}

const ERROR_NAME = /^(?:[A-Z][A-Za-z0-9]{0,63})?(?:Error|Exception|Failure)$/;
const ERROR_CODE =
  /^(?:-?\d{1,5}|E[A-Z0-9]{1,20}|ERR_[A-Z0-9_]{1,60}|[A-Z]{1,20}(?:_[A-Z]{1,20}){0,5}|[a-z]{1,20}(?:[A-Z][a-z]{1,20}){0,5}(?:[_.-][a-z]{1,20}(?:[A-Z][a-z]{1,20}){0,5}){0,7})$/;

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

function describeTurnError(
  error: unknown,
  secrets: readonly string[],
): Pick<CopilotTurnFailure, 'name' | 'code'> {
  const listed = (value: unknown, shape: RegExp): string => {
    const text = typeof value === 'number' ? String(value) : value;
    return typeof text === 'string' &&
      shape.test(text) &&
      !secrets.some((secret) => secret.length > 0 && text.includes(secret))
      ? text
      : 'other';
  };
  if (typeof error !== 'object' || error === null) return { name: 'other' };
  try {
    const payload = field(error, 'payload');
    const code =
      field(error, 'code') ??
      field(payload, 'code') ??
      field(payload, 'kind') ??
      field(error, 'reason');
    return {
      name: listed(field(error, 'name'), ERROR_NAME),
      ...(code === undefined ? {} : { code: listed(code, ERROR_CODE) }),
    };
  } catch {
    return { name: 'unreadable' };
  }
}

function collectAnswer(
  answers: Map<string, string>,
  { messageId, patches }: CopilotAssistantPatch,
): void {
  for (const patch of patches) {
    const prior = answers.get(messageId);
    if ('appendText' in patch) {
      if (prior !== undefined) answers.set(messageId, prior + patch.appendText);
    } else if (patch.block.type === 'text')
      answers.set(messageId, patch.block.text);
  }
}

function wholeAnswer(
  text: string,
  answers: ReadonlyMap<string, string>,
): string {
  const whole = Array.from(answers.values()).join('');
  return text && whole.startsWith(text) ? whole : text;
}

function boundedToolResult(text: string): string {
  return fitsCopilotWireText(text)
    ? text
    : `${splitCopilotWireText(text)[0]}${CUT_MARK}\n[Shortened: this result has ${text.length} characters. Ask for a smaller part.]`;
}

export type CopilotVaultRenewalCase =
  | 'slow-open'
  | 'callback-crossing-expiry'
  | 'completion-race';
export interface CopilotVaultFieldCoverage {
  renewalCases?: readonly CopilotVaultRenewalCase[];
  importAdmission?: 'published';
  disposition:
    | 'parity'
    | 'bounded'
    | 'tool-observations'
    | 'buffered-revisions'
    | 'unavailable';
  accepts?(value: unknown): boolean;
}

export const COPILOT_VAULT_TURN_FIELDS = {
  workingDirectory: { importAdmission: 'published', disposition: 'parity' },
  configDirectory: { importAdmission: 'published', disposition: 'parity' },
  model: { importAdmission: 'published', disposition: 'bounded' },
  reasoningEffort: { importAdmission: 'published', disposition: 'bounded' },
  signal: { importAdmission: 'published', disposition: 'parity' },
  authorize: {
    importAdmission: 'published',
    disposition: 'bounded',
    renewalCases: ['callback-crossing-expiry'],
  },
  requestManagedPermission: {
    importAdmission: 'published',
    disposition: 'unavailable',
  },
  systemPrompt: { importAdmission: 'published', disposition: 'parity' },
  tools: { importAdmission: 'published', disposition: 'bounded' },
  mcpServers: { importAdmission: 'published', disposition: 'parity' },
  skillDirectories: { importAdmission: 'published', disposition: 'parity' },
  onUserInputRequest: { importAdmission: 'published', disposition: 'bounded' },
  onEvent: { importAdmission: 'published', disposition: 'tool-observations' },
  turnId: { importAdmission: 'published', disposition: 'bounded' },
  sessionId: { importAdmission: 'published', disposition: 'bounded' },
  prompt: { importAdmission: 'published', disposition: 'bounded' },
  preparePrompt: { importAdmission: 'published', disposition: 'bounded' },
  onPromptAccepted: { importAdmission: 'published', disposition: 'parity' },
  timeoutMs: {
    importAdmission: 'published',
    disposition: 'parity',
    renewalCases: ['completion-race'],
  },
  secretValues: { importAdmission: 'published', disposition: 'bounded' },
  emit: { importAdmission: 'published', disposition: 'buffered-revisions' },
  onSession: { importAdmission: 'published', disposition: 'parity' },
  onToolsReady: { importAdmission: 'published', disposition: 'bounded' },
  onMcpToolsReady: { importAdmission: 'published', disposition: 'unavailable' },
  onSessionUnavailable: { importAdmission: 'published', disposition: 'parity' },
  beforePrompt: { importAdmission: 'published', disposition: 'parity' },
} satisfies Record<keyof CopilotTurnRequest, CopilotVaultFieldCoverage>;

export function copilotVaultFieldsCovered(
  input: object,
  fields: Readonly<Record<string, CopilotVaultFieldCoverage>>,
): boolean {
  if (typeof input !== 'object' || input === null) return false;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return Reflect.ownKeys(input).every((key) => {
    if (
      typeof key !== 'string' ||
      !Object.prototype.hasOwnProperty.call(fields, key)
    )
      return false;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return false;
    const row = fields[key];
    const value: unknown = descriptor.value;
    return (
      value === undefined ||
      (!!row &&
        row.disposition !== 'unavailable' &&
        (!row.accepts || row.accepts(value)))
    );
  });
}
const serverStatus = z.enum([
  'connected',
  'failed',
  'needs-auth',
  'pending',
  'disabled',
  'stopped',
  'not_configured',
]);

export function createCopilotConsumerHandle(options: {
  port: CopilotConsumerPort;
  account: CopilotRecipientHandle['account'];
  generation: number;
  signal: AbortSignal;
  purpose?: 'session' | 'models' | 'quota';
  launch?: CopilotConsumerLaunchOptions;
  current(): boolean;
  reportTurnFailure(failure: CopilotTurnFailure): void;
}): CopilotRecipientHandle {
  let closed = false;
  let turnUsed = false;
  const closing = new AbortController();
  const channels = new Set<CopilotConsumerChannel>();
  function admit(): void {
    if (closed || options.signal.aborted || !options.current()) throw failed();
  }
  const close = (): Promise<void> => {
    closed = true;
    closing.abort();
    for (const channel of channels) channel.disconnect();
    channels.clear();
    options.signal.removeEventListener('abort', onAbort);
    return Promise.resolve();
  };
  const onAbort = (): void => {
    void close();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  async function run(
    purpose: CopilotRecipientPurpose,
    signal: AbortSignal,
    request?: CopilotTurnRequest,
  ): Promise<CopilotRecipientResult> {
    admit();
    signal.throwIfAborted();
    const audience: CopilotRecipientAudience = request?.sessionId
      ? {
          kind: 'resume',
          operationId: copilotWireId(request.turnId),
          sessionId: request.sessionId,
        }
      : {
          kind: 'create',
          operationId: copilotWireId(request?.turnId ?? randomUUID()),
        };
    let policyKey: string | undefined;
    let channel: CopilotConsumerChannel | undefined;
    let envelope: Omit<CopilotRecipientCommand, 'kind'> | undefined;
    let sequence = 0;
    let requestId = 0;
    const pending = new Map<
      number,
      {
        kind: 'run' | 'reply' | 'renew';
        resolve(outcome: CopilotRecipientOutcome): void;
      }
    >();
    const issued = new Set<number>();
    let completionReceived = false;
    let runResponseReceived = false;
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    let sessionId = request?.sessionId;
    let recovered = false;
    const answers = new Map<string, string>();
    let promptParts: readonly string[] = [];
    let refusal: Refused | undefined;
    let open = true;
    const acquisitionSignal = AbortSignal.any([
      signal,
      options.signal,
      closing.signal,
    ]);
    let cancelAcquisition: () => void = () => undefined;
    const cancel = (): void => {
      open = false;
      clearTimeout(renewalTimer);
      cancelAcquisition();
      channel?.disconnect();
    };
    const report = (
      stage: CopilotTurnFailure['stage'],
      error: unknown,
    ): void => {
      if (!request || !open || acquisitionSignal.aborted || !options.current())
        return;
      options.reportTurnFailure({
        stage,
        ...describeTurnError(error, request.secretValues ?? []),
      });
    };
    const check = (): void => {
      admit();
      signal.throwIfAborted();
      if (!open) throw failed();
    };
    async function send(
      command: Extract<
        CopilotRecipientCommand,
        { kind: 'run' | 'reply' | 'renew' }
      >,
    ): Promise<CopilotRecipientOutcome> {
      check();
      if (!channel || requestId >= 4096) {
        cancel();
        throw failed();
      }
      const id = ++requestId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const boundAcknowledgement = (): void => {
        timer = setTimeout(() => {
          if (command.kind === 'run' || !completionReceived) cancel();
        }, COPILOT_RECIPIENT_LIMITS.callbackMs);
        timer.unref();
      };
      const response = new Promise<CopilotRecipientOutcome>((resolve) => {
        pending.set(id, {
          kind: command.kind,
          resolve(outcome): void {
            if (command.kind === 'run') boundAcknowledgement();
            resolve(outcome);
          },
        });
      });
      issued.add(id);
      if (command.kind !== 'run') boundAcknowledgement();
      try {
        const [, outcome] = await Promise.race([
          Promise.all([
            channel
              .receive(JSON.stringify({ requestId: id, command }))
              .then(() => {
                if (pending.has(id)) throw failed();
              }),
            response,
          ]),
          cancelled,
        ]);
        return outcome;
      } catch (error) {
        if (completionReceived && command.kind !== 'run')
          return { kind: 'accepted' };
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    async function renew(): Promise<void> {
      if (runResponseReceived || !open) return;
      check();
      if (!envelope) throw failed();
      const sent = performance.now();
      await send({ ...envelope, kind: 'renew' });
      if (runResponseReceived || !open) return;
      check();
      renewalTimer = setTimeout(
        () => {
          void renew().catch((error: unknown) => {
            report('renew', error);
            cancel();
          });
        },
        Math.max(
          0,
          COPILOT_RECIPIENT_LIMITS.lifetimeMs / 2 - (performance.now() - sent),
        ),
      );
      renewalTimer.unref();
    }
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancelAcquisition = (): void => reject(failed());
    });
    void cancelled.catch(() => undefined);
    async function callback(
      ask: CopilotCallbackRequest,
    ): Promise<CopilotCallbackReply> {
      check();
      if (!request) throw failed();
      switch (ask.kind) {
        case 'approval': {
          if (!sessionId) return { kind: 'approval', allow: false };
          try {
            const args: unknown = JSON.parse(ask.argumentsJson);
            const decision = await request.authorize({
              toolName: ask.toolName,
              toolArgs: args,
              sessionId,
              workingDirectory: request.workingDirectory,
              timestamp: new Date(),
            });
            check();
            const modified =
              decision.decision === 'allow' &&
              decision.modifiedArgs !== undefined
                ? JSON.stringify(decision.modifiedArgs)
                : undefined;
            if (modified !== undefined && !fitsCopilotWireText(modified))
              return {
                kind: 'approval',
                allow: false,
                message: 'The approved tool input is too large. Split it up.',
              };
            return {
              kind: 'approval',
              allow: decision.decision === 'allow',
              ...(decision.message === undefined
                ? {}
                : {
                    message: cutText(
                      redactCopilotTextParts(
                        [decision.message],
                        [
                          ...(request.secretValues ?? []),
                          request.workingDirectory,
                          request.configDirectory,
                        ],
                      )[0],
                      COPILOT_WIRE_TEXT,
                    ),
                  }),
              ...(modified === undefined
                ? {}
                : { modifiedArgumentsJson: modified }),
            };
          } catch (error) {
            report('approval', error);
            return { kind: 'approval', allow: false };
          }
        }
        case 'permission':
          return { kind: 'permission', allow: false };
        case 'tool': {
          const tool = request.tools?.find(
            (tool) => tool.name === ask.toolName,
          );
          const handler = tool?.handler;
          if (!handler || !sessionId) throw failed();
          try {
            const args: unknown = JSON.parse(ask.argumentsJson);
            const result: unknown = await handler(args, {
              sessionId,
              toolCallId: ask.toolCallId,
              toolName: ask.toolName,
              arguments: args,
              signal,
            });
            check();
            if (typeof result === 'string')
              return { kind: 'tool', result: boundedToolResult(result) };
            const text = field(result, 'textResultForLlm');
            return {
              kind: 'tool',
              result: '',
              structured: CopilotToolReplyResultSchema.parse(
                typeof result === 'object' && typeof text === 'string'
                  ? { ...result, textResultForLlm: boundedToolResult(text) }
                  : result,
              ),
            };
          } catch (error) {
            check();
            report('tool', error);
            return {
              kind: 'tool',
              result: '',
              structured: {
                textResultForLlm: boundedToolResult(
                  redactCopilotTextParts(
                    [error instanceof Error ? error.message : 'Tool failed.'],
                    request.secretValues ?? [],
                  )[0],
                ),
                resultType: 'failure',
              },
            };
          }
        }
        case 'input': {
          if (!request.onUserInputRequest || !sessionId) throw failed();
          const answer = await request.onUserInputRequest(
            {
              question: ask.question,
              choices: ask.choices,
              allowFreeform: ask.allowFreeform,
            },
            { sessionId },
          );
          check();
          return {
            kind: 'input',
            ...answer,
            answer: boundedToolResult(answer.answer),
          };
        }
        case 'history': {
          const part = ask.part ?? 0;
          if (part === 0)
            promptParts = copilotPromptParts(
              (await request.preparePrompt?.(ask.sessionId)) ?? request.prompt,
            );
          const prompt = promptParts[part];
          if (prompt === undefined) throw failed();
          return {
            kind: 'history',
            prompt,
            ...(part + 1 < promptParts.length && { more: true as const }),
          };
        }
        case 'observation':
          request.onEvent?.(ask.event);
          return { kind: 'observation', accepted: true };
        case 'notice':
          switch (ask.name) {
            case 'session':
              if (!ask.sessionId) throw failed();
              sessionId = ask.sessionId;
              await request.onSession(sessionId);
              break;
            case 'prompt-accepted':
              if (!ask.sessionId) throw failed();
              await request.onPromptAccepted?.(ask.sessionId);
              break;
            case 'before-prompt':
              await request.beforePrompt?.();
              break;
            case 'session-unavailable':
              recovered = true;
              await request.onSessionUnavailable?.();
              break;
            case 'tools-ready':
              if (!ask.digest || !/^[a-f0-9]{64}$/.test(ask.digest))
                throw failed();
              await request.onToolsReady?.(
                { version: 1, digest: ask.digest },
                (ask.servers ?? []).map((server) => ({
                  name: server.name,
                  status: serverStatus.parse(server.status),
                })),
              );
          }
          check();
          return { kind: 'notice', accepted: true };
      }
    }
    let retry: CopilotTurnRequest | undefined;
    try {
      if (request || options.launch)
        policyKey = await options.port.projectPolicy(request, options.launch);
      check();
      acquisitionSignal.addEventListener('abort', cancel, { once: true });
      if (acquisitionSignal.aborted) cancel();
      check();
      const opening = options.port.open(
        purpose,
        audience,
        policyKey,
        AsyncResource.bind(async (encoded: string): Promise<void> => {
          try {
            if (
              Buffer.byteLength(encoded, 'utf8') >
              COPILOT_RECIPIENT_LIMITS.frameBytes
            )
              throw failed();
            const frame = CopilotLocalFrameSchema.parse(JSON.parse(encoded));
            if (completionReceived) {
              if (frame.kind === 'response' && issued.has(frame.requestId)) {
                if (!open) return;
                check();
                const waiting = pending.get(frame.requestId);
                if (
                  !waiting ||
                  waiting.kind === 'run' ||
                  (frame.outcome.kind !== 'accepted' &&
                    frame.outcome.kind !== 'refused')
                )
                  throw failed();
                pending.delete(frame.requestId);
                waiting.resolve(frame.outcome);
                return;
              }
              throw failed();
            }
            check();
            if (frame.kind === 'response') {
              const waiting = pending.get(frame.requestId);
              if (!waiting) throw failed();
              if (waiting.kind === 'run') {
                if (frame.outcome.kind === 'completed') {
                  if (frame.outcome.result.kind !== purpose) throw failed();
                  completionReceived = true;
                } else if (frame.outcome.kind !== 'refused') throw failed();
                runResponseReceived = true;
                clearTimeout(renewalTimer);
              } else if (frame.outcome.kind !== 'accepted') throw failed();
              pending.delete(frame.requestId);
              waiting.resolve(frame.outcome);
              return;
            }
            if (frame.kind !== 'message' || !envelope) throw failed();
            const message = frame.message;
            if (
              message.handle !== envelope.handle ||
              message.generation !== envelope.generation ||
              message.sequence !== ++sequence
            )
              throw failed();
            if (message.kind === 'event') {
              if (!request || message.event.kind !== 'patch') throw failed();
              collectAnswer(answers, message.event.patch);
              await request.emit(message.event.patch);
              check();
              return;
            }
            void Promise.resolve()
              .then(async () => {
                const reply = await callback(message.request);
                if (completionReceived) return;
                check();
                if (!channel || !envelope) throw failed();
                await send({
                  ...envelope,
                  kind: 'reply',
                  correlationId: message.correlationId,
                  reply,
                });
              })
              .catch((error: unknown) => {
                if (completionReceived) return;
                const { request: ask } = message;
                report(
                  ask.kind === 'notice' ? `notice:${ask.name}` : ask.kind,
                  error,
                );
                cancel();
              });
          } catch (error) {
            report('frame', error);
            cancel();
            throw error;
          }
        }),
        acquisitionSignal,
      );
      const acquired = opening.then((candidate) => {
        if (!open || acquisitionSignal.aborted) {
          candidate.disconnect();
          throw failed();
        }
        return candidate;
      });
      channel = await Promise.race([acquired, cancelled]);
      channels.add(channel);
      check();
      if (channel.opened.kind !== 'opened') {
        if (channel.opened.kind === 'refused') refusal = channel.opened;
        throw failed();
      }
      envelope = {
        version: 1,
        handle: channel.opened.handle,
        generation: channel.opened.generation,
        audience,
        purpose,
      };
      check();
      await renew();
      check();
      const outcome = await send({
        ...envelope,
        kind: 'run',
        ...(request
          ? {
              turn: {
                prompt: request.prompt.slice(0, COPILOT_WIRE_TEXT),
                model: request.model,
                reasoningEffort: request.reasoningEffort,
                recoverMissingSession: !!request.onSessionUnavailable,
                observeTools: !!request.onEvent,
              },
            }
          : {}),
      });
      if (outcome.kind === 'refused') refusal = outcome;
      check();
      if (outcome.kind !== 'completed' || outcome.result.kind !== purpose)
        throw failed();
      return outcome.result.kind === 'turn'
        ? {
            ...outcome.result,
            text: wholeAnswer(outcome.result.text, answers),
          }
        : outcome.result;
    } catch (error) {
      if (
        recovered &&
        request?.onSessionUnavailable &&
        request.sessionId &&
        open
      ) {
        retry = {
          ...request,
          sessionId: undefined,
          onSessionUnavailable: undefined,
        };
      } else {
        signal.throwIfAborted();
        options.signal.throwIfAborted();
        report(
          'run',
          refusal ? { name: failed().name, code: refusal.reason } : error,
        );
        throw failed(refusal);
      }
    } finally {
      open = false;
      clearTimeout(renewalTimer);
      pending.clear();
      cancelAcquisition();
      acquisitionSignal.removeEventListener('abort', cancel);
      channel?.disconnect();
      if (channel) channels.delete(channel);
      if (policyKey) options.port.releasePolicy(policyKey);
    }
    if (!retry) throw failed(refusal);
    return run('turn', signal, retry);
  }
  const handle: CopilotRecipientHandle = {
    account: options.account,
    generation: options.generation,
    close,
    async runTurn(request) {
      if ((options.purpose ?? 'session') !== 'session' || turnUsed)
        throw failed();
      turnUsed = true;
      try {
        if (!copilotVaultFieldsCovered(request, COPILOT_VAULT_TURN_FIELDS))
          throw failed();
        const result = await run('turn', request.signal, request);
        if (result.kind !== 'turn') throw failed();
        return {
          sessionId: result.sessionId,
          text: result.text,
          usage: result.usage,
        };
      } finally {
        await close();
      }
    },
    async listModels(signal) {
      if (options.purpose === 'quota') throw failed();
      const result = await run('models', signal);
      if (result.kind !== 'models') throw failed();
      return copilotModelsFromSdk(
        result.models.map((model) => ({
          id: model.id,
          name: model.name,
          policy: { state: 'enabled' },
          capabilities: {
            supports: { vision: model.supportsVision, reasoningEffort: true },
            limits: { max_context_window_tokens: model.contextWindow },
          },
          supportedReasoningEfforts: model.reasoningEfforts,
        })),
      );
    },
    async getQuota(signal) {
      if (options.purpose !== 'quota') throw failed();
      const result = await run('quota', signal);
      if (result.kind !== 'quota') throw failed();
      return {
        quotaSnapshots: Object.fromEntries(
          result.snapshots.map((snapshot) => [
            snapshot.id,
            {
              remainingPercentage: snapshot.remainingPercentage ?? NaN,
              isUnlimitedEntitlement: snapshot.unlimited,
              resetDate: snapshot.resetsAt,
            },
          ]),
        ),
      };
    },
  };
  return Object.freeze(handle);
}

const PROJECTED_TOOL_FIELDS = new Set([
  'name',
  'description',
  'parameters',
  'handler',
  'overridesBuiltInTool',
  'skipPermission',
  'defer',
]);

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function jsonCopy(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
}

export function copilotPolicyProjection(
  request: CopilotTurnRequest | undefined,
  launch: CopilotConsumerLaunchOptions,
): {
  readonly policy?: CopilotPolicyProjection;
  readonly launch: CopilotLaunchProjection;
} {
  const projectedLaunch = CopilotLaunchProjectionSchema.parse({
    owner: { kind: launch.owner.kind, id: launch.owner.id },
    ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
    ...(launch.workspaceId === undefined
      ? {}
      : { workspaceId: launch.workspaceId }),
    ...(launch.executionKind === undefined
      ? {}
      : { executionKind: launch.executionKind }),
    ...(launch.restrictedEnvironment === undefined
      ? {}
      : { restrictedEnvironment: launch.restrictedEnvironment }),
    ...(launch.environment === undefined
      ? {}
      : { environment: { ...launch.environment } }),
  });
  if (!request) return { launch: projectedLaunch };
  const tools = request.tools?.map((tool) => {
    if (
      !plainRecord(tool) ||
      Object.keys(tool).some((key) => !PROJECTED_TOOL_FIELDS.has(key)) ||
      (tool.parameters !== undefined && !plainRecord(tool.parameters))
    )
      throw failed();
    return {
      name: tool.name,
      ...(tool.description === undefined
        ? {}
        : { description: tool.description }),
      ...(tool.parameters === undefined
        ? {}
        : { parameters: jsonCopy(tool.parameters) }),
      ...(tool.overridesBuiltInTool === undefined
        ? {}
        : { overridesBuiltInTool: tool.overridesBuiltInTool }),
      ...(tool.skipPermission === undefined
        ? {}
        : { skipPermission: tool.skipPermission }),
      ...(tool.defer === undefined ? {} : { defer: tool.defer }),
    };
  });
  const policy = CopilotPolicyProjectionSchema.parse({
    workingDirectory: request.workingDirectory,
    configDirectory: request.configDirectory,
    ...(request.systemPrompt === undefined
      ? {}
      : { systemPrompt: request.systemPrompt }),
    ...(request.mcpServers === undefined
      ? {}
      : { mcpServers: jsonCopy(request.mcpServers) }),
    ...(request.skillDirectories === undefined
      ? {}
      : { skillDirectories: [...request.skillDirectories] }),
    ...(request.secretValues === undefined
      ? {}
      : {
          secretValues: request.secretValues.filter(
            (value) => value.length > 0,
          ),
        }),
    ...(request.timeoutMs === undefined
      ? {}
      : { timeoutMs: request.timeoutMs }),
    ...(tools === undefined ? {} : { tools }),
  });
  return { policy, launch: projectedLaunch };
}

export interface CopilotFrameChannelSink {
  write(encoded: string): Promise<void>;
  received(token: string, ok: boolean): void;
  closed(): void;
}

export interface CopilotFrameDemux {
  register(channelId: string, sink: CopilotFrameChannelSink): void;
  unregister(channelId: string): void;
  dispatch(item: CoreAgentCopilotRecipientFrameItem): void;
  closeAll(): void;
}

export function createCopilotFrameDemux(options: {
  ack(channelId: string, seq: number, ok: boolean): Promise<void>;
}): CopilotFrameDemux {
  const channels = new Map<
    string,
    { sink: CopilotFrameChannelSink; tail: Promise<void>; open: boolean }
  >();
  const ack = (channelId: string, seq: number, ok: boolean): Promise<void> =>
    options.ack(channelId, seq, ok).catch(() => undefined);
  function close(channelId: string): void {
    const channel = channels.get(channelId);
    if (!channel) return;
    channels.delete(channelId);
    channel.open = false;
    channel.sink.closed();
  }
  return {
    register(channelId, sink) {
      if (channels.has(channelId)) throw failed();
      channels.set(channelId, { sink, tail: Promise.resolve(), open: true });
    },
    unregister: close,
    dispatch(item) {
      const channel = channels.get(item.channelId);
      if (!channel) {
        if (item.kind === 'frame') void ack(item.channelId, item.seq, false);
        return;
      }
      channel.tail = channel.tail.then(async (): Promise<void> => {
        if (item.kind === 'closed') {
          close(item.channelId);
          return;
        }
        if (item.kind === 'received') {
          if (channel.open) channel.sink.received(item.token, item.ok);
          return;
        }
        let ok = false;
        if (channel.open) {
          const bytes = Buffer.from(item.encoded, 'base64');
          try {
            if (bytes.byteLength <= COPILOT_RECIPIENT_LIMITS.frameBytes) {
              await channel.sink.write(bytes.toString('utf8'));
              ok = true;
            }
          } catch {
            ok = false;
          } finally {
            bytes.fill(0);
          }
        }
        await ack(item.channelId, item.seq, ok);
        if (!ok) close(item.channelId);
      });
    },
    closeAll() {
      for (const channelId of [...channels.keys()]) close(channelId);
    },
  };
}
