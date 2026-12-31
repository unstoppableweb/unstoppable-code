import { randomUUID } from 'node:crypto';
import type { SessionNotification } from '@agentclientprotocol/sdk/unstable';
import type { PersistedChatBlock } from '../../types';
import { extractProposedPlan } from '@canopy/execution-engine/codex-plan-mode';
import { OverlapMatcher } from '@canopy/execution-engine/lib/overlap-matcher';
import {
  normalizeSingleLine,
  redactNormalizedPreservingFormat,
  redactStructuredValue,
  withJsonEscapedVariants,
} from '@canopy/execution-engine/lib/redaction';
import { cursorToolDisplay, cursorToolOutputIsError } from './tool-display';

const MAX_TURN_BYTES = 64 * 1024 * 1024;
const MAX_NON_TOOL_BYTES = 8 * 1024 * 1024;

const TERMINAL_ERROR =
  /^\n\nError: (?:RetriableError|NonRetriableError|ConnectError): \[(resource_exhausted|unavailable|deadline_exceeded|internal|unauthenticated|permission_denied)\] [^\r\n]+$/;

const HTTP2_STREAM_CANCEL =
  '\n\nError: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)';

export type CursorTerminalAction = 'login' | 'upgrade' | 'payment' | 'config';

export interface CursorToolInvocation {
  toolUseId: string;
  title: string;
  rawInput: unknown;
  kind?: string;
  status?: string;
}

const TERMINAL_ACTIONS = new Map<string, CursorTerminalAction>([
  ['\n\nPlease sign in to continue', 'login'],
  ['\n\nUpgrade your plan to continue', 'upgrade'],
  ['\n\nAdd a payment method to continue', 'payment'],
  ['\n\nCheck your settings to continue', 'config'],
]);

const TERMINAL_ACTION_MESSAGES: Record<CursorTerminalAction, string> = {
  login: 'Reconnect Cursor in Settings and try again.',
  upgrade:
    "Your Cursor plan doesn't include this request. Upgrade your plan or choose another model.",
  payment: 'Add a payment method to your Cursor account, then try again.',
  config:
    "Your Cursor account settings don't allow this request. Check them in your Cursor dashboard, then try again, or choose another model.",
};

interface AssistantMessage {
  id: string;
  timestamp: number;
  kind: 'response' | 'activity' | 'notice';
  blocks: PersistedChatBlock[];
  toolBlockIndex: Map<string, number>;
}

interface BlockRef {
  message: AssistantMessage;
  index: number;
}

function sameBlock(left: BlockRef, right: BlockRef): boolean {
  return left.message === right.message && left.index === right.index;
}

interface Released {
  target: BlockRef;
  text: string;
}

interface TextStream {
  matcher: OverlapMatcher;
  held: Released[][];
  heldHead: number;
  inSpace: boolean;
  run?: { matcher: OverlapMatcher; targets: BlockRef[]; head: number };
  released: Released[];
}

export const CURSOR_CHAT_LIMIT_MESSAGE =
  'Cursor response exceeded the local chat limit.';

export class CursorProjectionLimitError extends Error {}

function isEmptyToolOutput(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.every(isEmptyToolOutput);
  if (typeof value === 'object')
    return Object.values(value).every(isEmptyToolOutput);
  return false;
}

export class CursorEventProjection {
  private readonly secretValues: readonly string[];
  private readonly streamValues: readonly string[];
  private readonly runValues: readonly string[];

  constructor(
    private readonly limitMessage = CURSOR_CHAT_LIMIT_MESSAGE,
    private readonly options: {
      secretValues?: readonly string[];
      onToolInvocation?: (invocation: CursorToolInvocation) => void;
      toolDisplay?: typeof cursorToolDisplay;
      recognizeCursorErrors?: boolean;
      toolResultOverride?: (toolCallId: string) => string | undefined;
    } = {},
  ) {
    this.onToolInvocation = options.onToolInvocation;
    this.secretValues = Array.from(
      new Set(
        (options.secretValues ?? []).filter((value) => value.length >= 6),
      ),
    );
    this.streamValues = Array.from(
      new Set(
        withJsonEscapedVariants(this.secretValues)
          .map((value) => normalizeSingleLine(value))
          .filter((value) => value.length > 0),
      ),
    ).sort((left, right) => right.length - left.length);
    this.runValues = this.secretValues
      .filter((value) => normalizeSingleLine(value).length === 0)
      .sort((left, right) => right.length - left.length);
  }

  private readonly streams = new Map<'text' | 'thinking', TextStream>();
  private readonly onToolInvocation?: (
    invocation: CursorToolInvocation,
  ) => void;
  private readonly flushed: Record<string, unknown>[] = [];

  private currentMessage: AssistantMessage | undefined;
  private readonly toolMessages = new Map<
    string,
    { message: AssistantMessage; toolUseId: string }
  >();
  private blockCount = 0;
  private readonly tools = new Map<
    string,
    { name: string; input: unknown; kind?: string }
  >();
  private readonly unfinishedInvocations = new Set<string>();
  private continuationOffset?: number;
  private revision = 0;
  private bytes = 0;
  private nonToolBytes = 0;
  private terminalError:
    | {
        message: string;
        action?: CursorTerminalAction;
        interruptedStream?: true;
      }
    | undefined;
  private responseText = '';
  private finalResponseText = '';
  private plan: { message: AssistantMessage; toolUseId: string } | undefined;
  private mode: string | undefined;
  private admitBlock(): void {
    if (this.blockCount >= 4096)
      throw new CursorProjectionLimitError(this.limitMessage);
    this.blockCount += 1;
  }

  private admitBytes(bytes: number, tool = false): void {
    this.bytes += bytes;
    if (!tool) this.nonToolBytes += bytes;
    if (this.bytes > MAX_TURN_BYTES || this.nonToolBytes > MAX_NON_TOOL_BYTES)
      throw new CursorProjectionLimitError(this.limitMessage);
  }

  update(
    notification: SessionNotification,
  ): Record<string, unknown> | undefined {
    const update = notification.update;
    if (update.sessionUpdate === 'prompt_suggestions_update') return undefined;
    this.admitBytes(
      Buffer.byteLength(JSON.stringify(update)),
      update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update',
    );
    let message: AssistantMessage;
    const patches: {
      index: number;
      block?: PersistedChatBlock;
      appendText?: string;
    }[] = [];
    if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk'
    ) {
      this.terminalError = undefined;
      if (update.content.type !== 'text') return undefined;
      if (
        this.options.recognizeCursorErrors !== false &&
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.text.length <= 4096
      ) {
        const code = TERMINAL_ERROR.exec(update.content.text)?.[1];
        const action = TERMINAL_ACTIONS.get(update.content.text);
        if (update.content.text === HTTP2_STREAM_CANCEL) {
          this.terminalError = {
            interruptedStream: true,
            message:
              "Cursor's connection was interrupted. Check the partial response and try again.",
          };
        } else if (code) {
          const recovery =
            code === 'unauthenticated'
              ? 'Reconnect Cursor in Settings and try again.'
              : 'Try again shortly.';
          this.terminalError = {
            message: `Cursor could not complete the request (${code}). ${recovery}`,
          };
        } else if (action) {
          this.terminalError = {
            message: TERMINAL_ACTION_MESSAGES[action],
            action,
          };
        }
      }
      const type =
        update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking';
      message = this.messageFor(type === 'text' ? 'response' : 'activity');
      const lastIndex = message.blocks.length - 1;
      const last = message.blocks[lastIndex];
      const opens = last?.type !== type;
      const block: PersistedChatBlock = { type, text: update.content.text };
      if (opens) {
        this.admitBlock();
        message.blocks.push(block);
      }
      const target = {
        message,
        index: opens ? message.blocks.length - 1 : lastIndex,
      };
      let text = '';
      for (const released of this.maskStreamed(
        type,
        target,
        update.content.text,
      )) {
        if (sameBlock(released.target, target)) text += released.text;
        else if (released.target.message === message)
          patches.push({
            index: released.target.index,
            appendText: released.text,
          });
        else this.flush([released]);
      }
      patches.push(
        opens
          ? {
              index: target.index,
              block: text === update.content.text ? block : { type, text },
            }
          : { index: target.index, appendText: text },
      );
      if (update.sessionUpdate === 'agent_message_chunk') {
        this.responseText += update.content.text;
        this.finalResponseText += update.content.text;
      }
    } else if (
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update'
    ) {
      this.terminalError = undefined;
      if (update.sessionUpdate === 'tool_call') this.finalResponseText = '';
      const previous = this.tools.get(update.toolCallId);
      const name = update.title ?? previous?.name ?? 'Cursor tool';
      const input = update.rawInput ?? previous?.input ?? {};
      const tool = {
        name,
        input,
        kind: update.kind ?? previous?.kind,
      };
      this.tools.set(update.toolCallId, tool);
      const display = (this.options.toolDisplay ?? cursorToolDisplay)(tool);
      let invocation =
        update.sessionUpdate === 'tool_call_update'
          ? this.toolMessages.get(update.toolCallId)
          : undefined;
      if (!invocation) {
        invocation = {
          message: this.messageFor('activity'),
          toolUseId: randomUUID(),
        };
        this.toolMessages.set(update.toolCallId, invocation);
        this.unfinishedInvocations.add(invocation.toolUseId);
      }
      message = invocation.message;
      const toolUseId = invocation.toolUseId;
      const upsert = (
        block: PersistedChatBlock,
        type: 'tool_use' | 'tool_result',
      ): void => {
        const key = `${type}:${toolUseId}`;
        const index = message.toolBlockIndex.get(key) ?? message.blocks.length;
        if (index === message.blocks.length) this.admitBlock();
        message.toolBlockIndex.set(key, index);
        message.blocks[index] = block;
        patches.push({ index, block });
      };
      upsert(
        {
          type: 'tool_use',
          toolUseId,
          toolName: name,
          input: JSON.stringify(this.maskToolValue(input)),
          display: {
            toolName: display.name,
            input: JSON.stringify(this.maskToolValue(display.input)),
          },
        },
        'tool_use',
      );
      if (update.status === 'completed' || update.status === 'failed') {
        this.unfinishedInvocations.delete(toolUseId);
        const reported = update.rawOutput ?? update.content ?? [];
        const override =
          update.status === 'failed' && isEmptyToolOutput(reported)
            ? this.options.toolResultOverride?.(update.toolCallId)
            : undefined;
        upsert(
          {
            type: 'tool_result',
            toolUseId,
            toolName: name,
            output:
              override === undefined
                ? JSON.stringify(this.maskToolValue(reported))
                : String(this.maskToolValue(override)),
            isError:
              update.status === 'failed' ||
              cursorToolOutputIsError(update.rawOutput),
          },
          'tool_result',
        );
      }
      this.onToolInvocation?.({
        toolUseId,
        title: name,
        rawInput: input,
        kind: tool.kind,
        status: update.status ?? undefined,
      });
    } else if (update.sessionUpdate === 'plan') {
      this.terminalError = undefined;
      const entries = update.entries.filter(
        (entry) =>
          typeof entry.content === 'string' && entry.content.trim().length > 0,
      );
      if (entries.length > 0) this.finalResponseText = '';
      this.plan ??= {
        message: this.messageFor('activity'),
        toolUseId: randomUUID(),
      };
      message = this.plan.message;
      const input = JSON.stringify(
        this.maskToolValue({
          todos: entries.map((entry) => ({
            content: entry.content,
            activeForm: entry.content,
            status: entry.status,
          })),
        }),
      );
      const blocks: PersistedChatBlock[] = [
        {
          type: 'tool_use',
          toolUseId: this.plan.toolUseId,
          toolName: 'TodoWrite',
          input,
        },
        {
          type: 'tool_result',
          toolUseId: this.plan.toolUseId,
          toolName: 'TodoWrite',
          output: '',
          isError: false,
        },
      ];
      for (const block of blocks) {
        const key: string = `${block.type}:${this.plan.toolUseId}`;
        const index = message.toolBlockIndex.get(key) ?? message.blocks.length;
        if (index === message.blocks.length) this.admitBlock();
        message.toolBlockIndex.set(key, index);
        message.blocks[index] = block;
        patches.push({ index, block });
      }
    } else if (update.sessionUpdate === 'current_mode_update') {
      const previous = this.mode;
      this.mode = update.currentModeId;
      return previous === undefined || previous === update.currentModeId
        ? undefined
        : this.notice(`Switched to ${update.currentModeId} mode.`);
    } else return undefined;
    this.revision += 1;
    return {
      type: 'canopy_assistant_patch',
      provider: 'cursor',
      messageId: message.id,
      timestamp: message.timestamp,
      revision: this.revision,
      patches,
    };
  }

  observeMode(modeId: string): void {
    this.mode = modeId;
  }

  notice(text: string): Record<string, unknown> {
    this.admitBytes(Buffer.byteLength(text));
    this.admitBlock();
    this.currentMessage = undefined;
    const message = this.messageFor('notice');
    const block: PersistedChatBlock = { type: 'text', text };
    message.blocks.push(block);
    return {
      type: 'canopy_assistant_patch',
      provider: 'cursor',
      role: 'system',
      messageId: message.id,
      timestamp: message.timestamp,
      revision: ++this.revision,
      patches: [{ index: 0, block }],
    };
  }

  takeFlushed(): Record<string, unknown>[] {
    return this.flushed.splice(0, this.flushed.length);
  }

  finish(): Record<string, unknown>[] {
    this.streams.forEach((stream) => {
      this.closeRun(stream);
      stream.matcher.end();
      this.flush(stream.released.splice(0, stream.released.length));
    });
    this.streams.clear();
    return this.takeFlushed();
  }

  private maskStreamed(
    kind: 'text' | 'thinking',
    target: BlockRef,
    text: string,
  ): Released[] {
    if (this.streamValues.length === 0 && this.runValues.length === 0)
      return [{ target, text }];
    let stream = this.streams.get(kind);
    if (!stream) {
      const opened: TextStream = {
        held: [],
        heldHead: 0,
        inSpace: false,
        released: [],
        matcher: new OverlapMatcher(
          this.streamValues,
          (piece, consumed) => {
            if (consumed === 0) {
              const first = opened.held[opened.heldHead]?.[0];
              if (first) this.release(opened, first.target, piece);
              return;
            }
            for (const pieces of this.takeHeld(opened, consumed))
              for (const one of pieces)
                this.release(opened, one.target, one.text);
          },
          undefined,
          (consumed) => {
            this.takeHeld(opened, consumed);
          },
        ),
      };
      stream = opened;
      this.streams.set(kind, opened);
    }
    for (let unit = 0; unit < text.length; unit += 1) {
      const character = text.charAt(unit);
      if (/\s/.test(character)) {
        if (!stream.inSpace) {
          stream.inSpace = true;
          stream.held.push([{ target, text: '' }]);
          stream.matcher.push(' ', '');
          if (this.runValues.length > 0) stream.run = this.openRun(stream);
        }
        const run = stream.run;
        if (run) {
          run.targets.push(target);
          run.matcher.push(character, character);
        } else this.extendRun(stream, target, character);
        continue;
      }
      this.closeRun(stream);
      stream.inSpace = false;
      stream.held.push([{ target, text: character }]);
      stream.matcher.push(character, character);
    }
    return stream.released.splice(0, stream.released.length);
  }

  private extendRun(stream: TextStream, target: BlockRef, text: string): void {
    if (!stream.matcher.extendLast(text)) {
      this.release(stream, target, text);
      return;
    }
    const pieces = stream.held[stream.held.length - 1] ?? [];
    const last = pieces[pieces.length - 1];
    if (last && sameBlock(last.target, target)) last.text += text;
    else pieces.push({ target, text });
  }

  private openRun(stream: TextStream): NonNullable<TextStream['run']> {
    const run: NonNullable<TextStream['run']> = {
      targets: [],
      head: 0,
      matcher: new OverlapMatcher(
        this.runValues,
        (piece, consumed) => {
          if (consumed === 0) {
            const target = run.targets[run.head];
            if (target) this.extendRun(stream, target, piece);
            return;
          }
          for (let at = 0; at < consumed; at += 1) {
            const target = run.targets[run.head];
            run.head += 1;
            if (target) this.extendRun(stream, target, piece.charAt(at));
          }
        },
        undefined,
        (consumed) => {
          run.head += consumed;
        },
      ),
    };
    return run;
  }

  private closeRun(stream: TextStream): void {
    const run = stream.run;
    if (!run) return;
    stream.run = undefined;
    run.matcher.end();
  }

  private takeHeld(stream: TextStream, count: number): Released[][] {
    const taken = stream.held.slice(stream.heldHead, stream.heldHead + count);
    stream.heldHead += count;
    if (stream.heldHead >= 4096 && stream.heldHead * 2 >= stream.held.length) {
      stream.held = stream.held.slice(stream.heldHead);
      stream.heldHead = 0;
    }
    return taken;
  }

  private release(stream: TextStream, target: BlockRef, text: string): void {
    const last = stream.released[stream.released.length - 1];
    if (last && sameBlock(last.target, target)) last.text += text;
    else stream.released.push({ target, text });
  }

  private flush(released: readonly Released[]): void {
    for (const { target, text } of released) {
      if (text.length === 0) continue;
      const previous = this.flushed[this.flushed.length - 1];
      const patch = { index: target.index, appendText: text };
      if (
        previous?.messageId === target.message.id &&
        Array.isArray(previous.patches)
      )
        previous.patches.push(patch);
      else
        this.flushed.push({
          type: 'canopy_assistant_patch',
          provider: 'cursor',
          messageId: target.message.id,
          timestamp: target.message.timestamp,
          revision: ++this.revision,
          patches: [patch],
        });
    }
  }

  private maskToolValue(value: unknown): unknown {
    if (this.secretValues.length === 0) return value;
    const reflowed = (node: unknown): unknown => {
      if (typeof node === 'string')
        return redactNormalizedPreservingFormat(node, this.secretValues);
      if (Array.isArray(node)) return node.map(reflowed);
      if (node !== null && typeof node === 'object')
        return Object.fromEntries(
          Object.entries(node).map(([key, entry]) => [key, reflowed(entry)]),
        );
      return node;
    };
    return reflowed(redactStructuredValue(value, this.secretValues));
  }

  private messageFor(kind: AssistantMessage['kind']): AssistantMessage {
    if (this.currentMessage?.kind !== kind) {
      this.currentMessage = {
        id: randomUUID(),
        timestamp: Date.now(),
        kind,
        blocks: [],
        toolBlockIndex: new Map(),
      };
    }
    return this.currentMessage;
  }

  getTool(
    id: string,
  ): { name: string; input: unknown; kind?: string } | undefined {
    return this.tools.get(id);
  }

  hasUnfinishedInvocations(): boolean {
    return this.unfinishedInvocations.size > 0;
  }

  prepareInterruptedChatContinuation(): boolean {
    if (!this.terminalError?.interruptedStream) return false;
    this.continuationOffset = this.responseText.length;
    this.tools.clear();
    this.toolMessages.clear();
    return true;
  }

  recoveredPlanText(): string | undefined {
    if (this.continuationOffset === undefined) return undefined;
    const continuation = this.responseText.slice(this.continuationOffset);
    if (extractProposedPlan(continuation)) return continuation;
    const prior = this.responseText.slice(
      0,
      this.continuationOffset - HTTP2_STREAM_CANCEL.length,
    );
    let afterLastClose = 0;
    for (const match of prior.matchAll(/<\/proposed_plan>/gi)) {
      afterLastClose = match.index + match[0].length;
    }
    if (afterLastClose > 0) {
      const tail = prior.slice(afterLastClose) + continuation;
      if (extractProposedPlan(tail)) return tail;
    }
    return prior + continuation;
  }

  getTerminalError(interruptionDetail?: string): string | undefined {
    if (this.terminalError?.interruptedStream && interruptionDetail)
      return 'The Cursor connection was interrupted. ' + interruptionDetail;
    return this.terminalError?.message;
  }

  getTerminalAction(): CursorTerminalAction | undefined {
    return this.terminalError?.action;
  }

  getResponseText(): string {
    return this.responseText;
  }

  getFinalResponseText(): string {
    return this.finalResponseText;
  }
}
