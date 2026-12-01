import { createHash } from 'node:crypto';
import { AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER } from '@canopy/protocol';
import type { GatewayWireApi } from './cost-extractor';

const SAFETY_IDENTIFIER_NAMESPACE = 'canopy:llm-proxy:safety-identifier:v1:';
const MAX_KEY_BYTES = 1024;
const MAX_PROVIDER_OPTIONS_BYTES = 64 * 1024;

function envSwitchEnabled(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return !(
    value === 'false' ||
    value === '0' ||
    value === 'off' ||
    value === 'no'
  );
}

/** On unless `LLM_PROXY_SAFETY_IDENTIFIER_ENABLED` is false. */
function isSafetyIdentifierInjectionEnabled(): boolean {
  return envSwitchEnabled(process.env.LLM_PROXY_SAFETY_IDENTIFIER_ENABLED);
}

/** On unless `LLM_PROXY_CODEX_OPENAI_ONLY_ENABLED` is false. */
function isCodexOpenAiOnlyEnabled(): boolean {
  return envSwitchEnabled(process.env.LLM_PROXY_CODEX_OPENAI_ONLY_ENABLED);
}

/**
 * OpenAI blocks abusive end users by safety identifier, and blocks the whole
 * account when none is sent. The value is per user, never per organization,
 * so one member's block cannot reach the rest of their organization. It is a
 * hash of the user's random external id: stable across a session's parent and
 * child requests, opaque to the provider, and 64 hex characters, which is the
 * Gateway's and OpenAI's limit.
 */
export function openAiSafetyIdentifier(userExternalId: string): string {
  return createHash('sha256')
    .update(`${SAFETY_IDENTIFIER_NAMESPACE}${userExternalId}`)
    .digest('hex');
}

export interface OpenAiRoutingEdits {
  /** Added as top-level `safety_identifier` unless the caller sent one. */
  safetyIdentifier: string | null;
  /** Merge `providerOptions.gateway.only: ['openai']`. */
  openAiOnly: boolean;
}

function isOpenAiGatewayModel(modelId: string | undefined): boolean {
  return modelId?.startsWith('openai/') ?? false;
}

function headerIsSet(value: string | null): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/** The body edits an `openai/*` Responses request gets, or null for none. */
export function planOpenAiRoutingEdits(options: {
  request: Request;
  wireApi: GatewayWireApi;
  modelId: string | undefined;
  userExternalId: string | undefined;
}): OpenAiRoutingEdits | null {
  if (options.wireApi !== 'responses' || !isOpenAiGatewayModel(options.modelId))
    return null;
  const safetyIdentifier =
    options.userExternalId && isSafetyIdentifierInjectionEnabled()
      ? openAiSafetyIdentifier(options.userExternalId)
      : null;
  // A Gateway fallback to another provider would drop the encrypted task a
  // Codex v2 child receives, starting it empty; restricting the request to
  // OpenAI turns that into a visible error instead.
  const openAiOnly =
    isCodexOpenAiOnlyEnabled() &&
    headerIsSet(
      options.request.headers.get(AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER),
    );
  return safetyIdentifier !== null || openAiOnly
    ? { safetyIdentifier, openAiOnly }
    : null;
}

export interface OpenAiRoutingReport {
  safetyIdentifier: 'injected' | 'caller' | 'skipped' | 'off';
  openAiOnly: 'applied' | 'skipped' | 'off';
  /** Why an edit was skipped, when one was. */
  skipReason?:
    | 'not-an-object'
    | 'provider-options-unreadable'
    | 'gateway-options-not-an-object';
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function callerSafetyIdentifier(
  providerOptions: Record<string, unknown>,
): boolean {
  const { gateway, openai } = providerOptions;
  return (
    (isRecord(gateway) && gateway['safetyIdentifier'] !== undefined) ||
    (isRecord(openai) && openai['safetyIdentifier'] !== undefined)
  );
}

type Phase = 'start' | 'key' | 'colon' | 'value' | 'after' | 'done' | 'skip';
type ValueKind = 'none' | 'string' | 'nested' | 'scalar';

interface ChunkCursor {
  chunk: Uint8Array;
  controller: TransformStreamDefaultController<Uint8Array>;
  emitFrom: number;
  captureFrom: number;
  nextQuote: number;
  nextBackslash: number;
}

function indexOrEnd(chunk: Uint8Array, byte: number, from: number): number {
  const index = chunk.indexOf(byte, from);
  return index === -1 ? chunk.byteLength : index;
}

class OpenAiRoutingBodyEditor {
  private readonly encoder = new TextEncoder();
  private phase: Phase = 'start';
  private depth = 0;
  private inString = false;
  private escaped = false;
  private members = 0;
  private valueKind: ValueKind = 'none';
  private keyParts: Uint8Array[] = [];
  private keyBytes = 0;
  private key = '';
  private capture: Uint8Array[] | null = null;
  private captureBytes = 0;
  private sawTopLevelSafetyIdentifier = false;
  private sawProviderOptions = false;
  private callerSetSafetyIdentifier = false;
  private gateApplied = false;
  private skipReason: OpenAiRoutingReport['skipReason'];

  private readonly edits: OpenAiRoutingEdits;

  constructor(edits: OpenAiRoutingEdits) {
    this.edits = edits;
  }

  transform(
    chunk: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (!this.editing()) {
      controller.enqueue(chunk);
      return;
    }
    const cursor: ChunkCursor = {
      chunk,
      controller,
      emitFrom: 0,
      captureFrom: 0,
      nextQuote: -1,
      nextBackslash: -1,
    };
    for (let index = 0; index < chunk.byteLength; index += 1) {
      if (!this.editing()) break;
      index = this.skipStringContent(cursor, index);
      if (index < chunk.byteLength) this.step(cursor, chunk[index] ?? 0, index);
    }
    this.finishChunk(cursor);
  }

  flush(controller: TransformStreamDefaultController<Uint8Array>): void {
    for (const held of this.capture ?? []) controller.enqueue(held);
    this.capture = null;
  }

  report(): OpenAiRoutingReport {
    const { safetyIdentifier, openAiOnly } = this.edits;
    const callerSent =
      this.sawTopLevelSafetyIdentifier || this.callerSetSafetyIdentifier;
    const injected = this.phase === 'done' && this.injectsSafetyIdentifier();
    return {
      safetyIdentifier:
        safetyIdentifier === null
          ? 'off'
          : callerSent
            ? 'caller'
            : injected
              ? 'injected'
              : 'skipped',
      openAiOnly: !openAiOnly
        ? 'off'
        : this.gateApplied
          ? 'applied'
          : 'skipped',
      ...(this.skipReason ? { skipReason: this.skipReason } : {}),
    };
  }

  private editing(): boolean {
    return this.phase !== 'done' && this.phase !== 'skip';
  }

  private injectsSafetyIdentifier(): boolean {
    return (
      this.edits.safetyIdentifier !== null &&
      !this.sawTopLevelSafetyIdentifier &&
      !this.callerSetSafetyIdentifier &&
      this.skipReason !== 'provider-options-unreadable'
    );
  }

  /** Jumps over string content, which is nearly all of a body's bytes. */
  private skipStringContent(cursor: ChunkCursor, index: number): number {
    if (!this.inString || this.escaped || this.readingKey()) return index;
    const end = cursor.chunk.byteLength;
    let at = index;
    for (;;) {
      if (cursor.nextQuote < at && cursor.nextQuote !== end)
        cursor.nextQuote = indexOrEnd(cursor.chunk, QUOTE, at);
      if (cursor.nextBackslash < at && cursor.nextBackslash !== end)
        cursor.nextBackslash = indexOrEnd(cursor.chunk, BACKSLASH, at);
      at = Math.min(cursor.nextQuote, cursor.nextBackslash);
      if (at === end || at === cursor.nextQuote || at + 1 >= end) return at;
      at += 2;
    }
  }

  private readingKey(): boolean {
    return this.depth === 1 && this.phase === 'key';
  }

  private step(cursor: ChunkCursor, byte: number, index: number): void {
    if (this.inString) this.stepInString(cursor, byte, index);
    else if (this.phase === 'start') this.stepStart(byte);
    else if (this.depth > 1) this.stepNested(cursor, byte, index);
    else this.stepTopLevel(cursor, byte, index);
  }

  private stepStart(byte: number): void {
    if (isJsonWhitespace(byte)) return;
    if (byte === OPEN_BRACE) {
      this.depth = 1;
      this.phase = 'key';
      return;
    }
    this.phase = 'skip';
    this.skipReason = 'not-an-object';
  }

  private stepInString(cursor: ChunkCursor, byte: number, index: number): void {
    const readingKey = this.readingKey();
    if (readingKey && this.keyBytes <= MAX_KEY_BYTES) {
      this.keyParts.push(cursor.chunk.subarray(index, index + 1));
      this.keyBytes += 1;
    }
    if (this.escaped) {
      this.escaped = false;
      return;
    }
    if (byte === BACKSLASH) {
      this.escaped = true;
      return;
    }
    if (byte !== QUOTE) return;
    this.inString = false;
    if (readingKey) this.endKey();
    else if (this.depth === 1) this.endValue(cursor, index + 1);
  }

  private stepNested(cursor: ChunkCursor, byte: number, index: number): void {
    if (byte === QUOTE) this.inString = true;
    else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) this.depth += 1;
    else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
      this.depth -= 1;
      if (this.depth === 1) this.endValue(cursor, index + 1);
    }
  }

  private stepTopLevel(cursor: ChunkCursor, byte: number, index: number): void {
    if (this.valueKind === 'scalar') {
      if (!isJsonWhitespace(byte) && byte !== COMMA && byte !== CLOSE_BRACE)
        return;
      this.endValue(cursor, index);
    }
    if (isJsonWhitespace(byte)) return;
    if (this.phase === 'colon') {
      if (byte === COLON) this.phase = 'value';
    } else if (this.phase === 'value') this.startValue(cursor, byte, index);
    else if (this.phase === 'key' && byte === QUOTE)
      this.startKey(cursor, index);
    else if (byte === COMMA) this.phase = 'key';
    else if (byte === CLOSE_BRACE) this.close(cursor, index);
  }

  private startKey(cursor: ChunkCursor, index: number): void {
    this.inString = true;
    this.keyParts = [cursor.chunk.subarray(index, index + 1)];
    this.keyBytes = 1;
  }

  private endKey(): void {
    let parsed: unknown;
    try {
      parsed =
        this.keyBytes > MAX_KEY_BYTES
          ? undefined
          : JSON.parse(new TextDecoder().decode(concatBytes(this.keyParts)));
    } catch {
      parsed = undefined;
    }
    this.key = typeof parsed === 'string' ? parsed : '';
    this.keyParts = [];
    this.keyBytes = 0;
    this.phase = 'colon';
    if (this.key === 'safety_identifier')
      this.sawTopLevelSafetyIdentifier = true;
    if (this.key === 'providerOptions') this.sawProviderOptions = true;
  }

  private startValue(cursor: ChunkCursor, byte: number, index: number): void {
    if (this.key === 'providerOptions') {
      this.emit(cursor, index);
      this.capture = [];
      cursor.captureFrom = index;
    }
    if (byte === QUOTE) {
      this.valueKind = 'string';
      this.inString = true;
    } else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      this.valueKind = 'nested';
      this.depth += 1;
    } else this.valueKind = 'scalar';
  }

  private endValue(cursor: ChunkCursor, end: number): void {
    this.members += 1;
    this.valueKind = 'none';
    this.phase = 'after';
    if (this.capture === null) return;
    this.capture.push(cursor.chunk.subarray(cursor.captureFrom, end));
    const raw = concatBytes(this.capture);
    this.capture = null;
    this.captureBytes = 0;
    if (raw.byteLength > MAX_PROVIDER_OPTIONS_BYTES) {
      this.skipReason = 'provider-options-unreadable';
      cursor.controller.enqueue(raw);
    } else cursor.controller.enqueue(this.mergedProviderOptions(raw));
    cursor.emitFrom = end;
  }

  private close(cursor: ChunkCursor, index: number): void {
    this.emit(cursor, index);
    cursor.emitFrom = index;
    const added = this.additions();
    if (added) cursor.controller.enqueue(added);
    this.depth = 0;
    this.phase = 'done';
  }

  private emit(cursor: ChunkCursor, end: number): void {
    if (end <= cursor.emitFrom) return;
    cursor.controller.enqueue(
      cursor.emitFrom === 0 && end === cursor.chunk.byteLength
        ? cursor.chunk
        : cursor.chunk.subarray(cursor.emitFrom, end),
    );
  }

  private finishChunk(cursor: ChunkCursor): void {
    if (this.capture === null) {
      this.emit(cursor, cursor.chunk.byteLength);
      return;
    }
    const part = cursor.chunk.subarray(cursor.captureFrom);
    this.captureBytes += part.byteLength;
    if (this.captureBytes <= MAX_PROVIDER_OPTIONS_BYTES) {
      this.capture.push(part);
      return;
    }
    for (const held of this.capture) cursor.controller.enqueue(held);
    cursor.controller.enqueue(part);
    this.capture = null;
    this.skipReason = 'provider-options-unreadable';
  }

  private mergedProviderOptions(raw: Uint8Array): Uint8Array {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) {
      this.skipReason = 'provider-options-unreadable';
      return raw;
    }
    if (callerSafetyIdentifier(parsed)) this.callerSetSafetyIdentifier = true;
    if (!this.edits.openAiOnly) return raw;
    const gateway = parsed['gateway'];
    if (gateway !== undefined && !isRecord(gateway)) {
      this.skipReason = 'gateway-options-not-an-object';
      return raw;
    }
    this.gateApplied = true;
    return this.encoder.encode(
      JSON.stringify({ ...parsed, gateway: { ...gateway, only: ['openai'] } }),
    );
  }

  private additions(): Uint8Array | null {
    const fields: string[] = [];
    if (this.edits.safetyIdentifier !== null && this.injectsSafetyIdentifier())
      fields.push(
        `"safety_identifier":${JSON.stringify(this.edits.safetyIdentifier)}`,
      );
    if (this.edits.openAiOnly && !this.sawProviderOptions) {
      fields.push('"providerOptions":{"gateway":{"only":["openai"]}}');
      this.gateApplied = true;
    }
    if (fields.length === 0) return null;
    return this.encoder.encode(
      `${this.members > 0 ? ',' : ''}${fields.join(',')}`,
    );
  }
}

/**
 * Applies {@link OpenAiRoutingEdits} to a streamed JSON request body without
 * buffering it. Only the top-level object's structure is tracked, byte by
 * byte: JSON's structural characters are ASCII and never occur inside a UTF-8
 * multi-byte sequence. Bytes are forwarded as they arrive, except a top-level
 * `providerOptions` value, which is held back until it ends so it can be
 * merged. New members are written just before the closing brace, once the
 * whole body has shown whether the caller already set them. A body that is
 * not a JSON object passes through unchanged.
 */
export function createOpenAiRoutingBodyEditor(
  edits: OpenAiRoutingEdits,
  onComplete: (report: OpenAiRoutingReport) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const editor = new OpenAiRoutingBodyEditor(edits);
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      editor.transform(chunk, controller);
    },
    flush(controller) {
      editor.flush(controller);
      onComplete(editor.report());
    },
  });
}
