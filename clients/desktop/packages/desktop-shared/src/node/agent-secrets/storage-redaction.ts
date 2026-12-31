import { randomUUID } from 'node:crypto';
import {
  agentSecretRedactionPlaceholder,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import {
  CUT_TEXT_MARK,
  hideCutSecretText,
  type ChatSecretPresenceScope,
  type ChatSecretValueSource,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  CompiledSecretGroups,
  MergedSecretRedactor,
} from '@canopy/core-runtime/node/agent/secrets/merged-redactor';
import { refusedProjection } from './refused-projection';

export type ChatSecretBackstopRefusal =
  | 'values_unreadable'
  | 'store_unread'
  | 'delegation_unredactable';

export interface ChatSecretBackstopResult {
  readonly events: readonly unknown[];
  readonly refused?: ChatSecretBackstopRefusal;
}

const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  'type',
  'subtype',
  'role',
  'kind',
  'method',
  'status',
  'stop_reason',
  'terminal_reason',
  'provider',
  'phase',
]);
const PROTOCOL_TOKEN = /^[a-z][a-z0-9_.-]{0,40}$/;

const ENUM_KEY =
  /^(?:state|event|source)$|[a-z](?:Mode|Store|Status|Kind|State|Phase|Type|Source)$/;

function isProtocolKey(key: string): boolean {
  return PROTOCOL_KEYS.has(key) || ENUM_KEY.test(key);
}

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'input',
  'tool_input',
  'arguments',
  'params',
  'result',
  'output',
  'structuredContent',
  'aggregated_output',
  'changes',
  'tool_use_result',
  'toolUseResult',
]);

const ID_KEY = /^(?:id|uuid|generation)$|_id$|[a-z]Id$/;

const ID_LIST_KEY = /_ids$|[a-z]Ids$/;

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === 'string')
  );
}

const CLAUDE_DELTA_FIELDS: Readonly<Record<string, string>> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
};

const CODEX_CUMULATIVE_FIELDS = ['text', 'aggregated_output', 'summary_text'];

type Groups = Array<Record<string, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function fingerprint(groups: Groups): string {
  return JSON.stringify(groups.map((group) => Object.entries(group).sort()));
}

interface Stream {
  kind: 'delta' | 'cumulative';
  redactor: MergedSecretRedactor;
  version: string;
  template: Record<string, unknown>;
  release?: (rest: string) => Record<string, unknown> | undefined;
  thread?: string;
  field: string;
  parent: string;
  withheld?: true;
}

function codexItemStream(itemId: unknown): string {
  return `codex-item\0${typeof itemId === 'string' ? itemId : ''}`;
}

function deltaStreamOf(
  data: unknown,
): { key: string; parent: string; thread?: string } | undefined {
  if (!isRecord(data) || !isRecord(data.event)) return undefined;
  const event = data.event;
  if (data.type === 'stream_event' && event.type === 'content_block_delta') {
    const parent =
      typeof data.parent_tool_use_id === 'string'
        ? data.parent_tool_use_id
        : '';
    return { key: `${parent}\0${String(event.index)}`, parent };
  }
  if (data.type === 'codex' && typeof event.delta === 'string') {
    const key = codexPlanStream(event.item_id ?? event.itemId);
    return {
      key,
      parent: key,
      thread: typeof event.thread_id === 'string' ? event.thread_id : '',
    };
  }
  return undefined;
}

interface Skip {
  readonly target: object;
  readonly keys: readonly string[];
}

export class ChatSecretStorageBackstop {
  private readonly streams = new Map<string, Stream>();
  private version = '';
  private compiled = new CompiledSecretGroups([]);
  private whole: MergedSecretRedactor | null = null;
  private wholeForms = new Map<string, string>();

  constructor(
    private readonly source: ChatSecretValueSource,
    private readonly scope: ChatSecretPresenceScope,
    private readonly root?: string,
  ) {}

  private values(): Groups | ChatSecretBackstopRefusal {
    if (!this.source.isLoaded()) return 'store_unread';
    try {
      return this.source.valuesToHide(this.scope, this.root);
    } catch {
      return 'values_unreadable';
    }
  }

  private refresh(groups: Groups): void {
    const version = fingerprint(groups);
    if (version === this.version && this.whole) return;
    this.version = version;
    this.compiled = new CompiledSecretGroups(groups);
    this.whole = new MergedSecretRedactor(this.compiled);
    this.wholeForms = new Map(
      groups.flatMap((group) =>
        Object.entries(group).flatMap(([name, value]) =>
          agentSecretValueForms(value).map((form): [string, string] => [
            form,
            name,
          ]),
        ),
      ),
    );
  }

  apply(data: unknown): ChatSecretBackstopResult {
    const values = this.values();
    if (typeof values === 'string') {
      this.quarantine(data);
      const settling = refusedProjection(data);
      return {
        events: settling === undefined ? [] : [settling],
        refused: values,
      };
    }
    if (values.length === 0 && this.streams.size === 0)
      return { events: [data] };
    this.refresh(values);
    const events: unknown[] = [];
    const ended = isRecord(data) ? endedStreams(data) : undefined;
    if (ended) this.flushWhere(ended, events);
    if (isRecord(data) && data.type === 'stream_event' && isRecord(data.event))
      this.applyClaudeStream(data, data.event, events);
    else if (
      isRecord(data) &&
      data.type === 'codex' &&
      isRecord(data.event) &&
      typeof data.event.delta === 'string'
    )
      this.applyCodexPlanDelta(data, data.event, events);
    else if (
      isRecord(data) &&
      data.type === 'codex' &&
      isRecord(data.event) &&
      isRecord(data.event.item)
    )
      this.applyCodexItem(data, data.event, data.event.item, events);
    else if (isRecord(data) && data.type === 'canopy_delegation') {
      const delegation = this.redactDelegation(data);
      if (delegation === undefined)
        return { events, refused: 'delegation_unredactable' };
      events.push(delegation);
    } else events.push(this.withoutCutValues(this.redactWhole(data), values));
    return { events };
  }

  private applyClaudeStream(
    data: Record<string, unknown>,
    event: Record<string, unknown>,
    events: unknown[],
  ): void {
    const parent =
      typeof data.parent_tool_use_id === 'string'
        ? data.parent_tool_use_id
        : '';
    const key = `${parent}\0${String(event.index)}`;
    const delta = event.delta;
    const deltaType = isRecord(delta) ? delta.type : undefined;
    const field =
      typeof deltaType === 'string'
        ? CLAUDE_DELTA_FIELDS[deltaType]
        : undefined;
    const text = isRecord(delta) && field ? delta[field] : undefined;
    if (
      event.type === 'content_block_delta' &&
      isRecord(delta) &&
      field &&
      typeof text === 'string'
    ) {
      const released = this.push(key, parent, field, text);
      const nextDelta =
        released === text ? delta : { ...delta, [field]: released };
      const candidate =
        nextDelta === delta
          ? data
          : { ...data, event: { ...event, delta: nextDelta } };
      const out = this.redactWhole(candidate, {
        target: nextDelta,
        keys: [field],
      });
      const stream = this.streams.get(key);
      if (stream && isRecord(out)) stream.template = out;
      events.push(out);
      return;
    }
    events.push(this.redactWhole(data));
  }

  private push(
    key: string,
    parent: string,
    field: string,
    text: string,
  ): string {
    let stream = this.streams.get(key);
    if (stream?.withheld) return '';
    let carried = '';
    if (stream && stream.version !== this.version) {
      if (stream.redactor.heldOverflowed) {
        const placeholder = stream.redactor.takeHeld();
        this.streams.set(key, {
          ...stream,
          redactor: new MergedSecretRedactor(this.compiled),
          version: this.version,
          withheld: true,
        });
        return placeholder;
      }
      carried = stream.redactor.takeHeld();
      stream = undefined;
    }
    if (!stream) {
      stream = {
        kind: 'delta',
        redactor: new MergedSecretRedactor(this.compiled),
        version: this.version,
        template: {},
        field,
        parent,
      };
      this.streams.set(key, stream);
    }
    return stream.redactor.push(carried + text);
  }

  private quarantine(data: unknown): void {
    for (const [key, stream] of [...this.streams]) {
      if (stream.kind !== 'delta') {
        this.streams.delete(key);
        continue;
      }
      stream.redactor.takeHeld();
      stream.withheld = true;
      delete stream.release;
    }
    const opened = deltaStreamOf(data);
    if (opened && !this.streams.has(opened.key))
      this.streams.set(opened.key, {
        kind: 'delta',
        redactor: new MergedSecretRedactor([]),
        version: '',
        template: {},
        field: '',
        parent: opened.parent,
        ...(opened.thread !== undefined ? { thread: opened.thread } : {}),
        withheld: true,
      });
    const ended = isRecord(data) ? endedStreams(data) : undefined;
    if (ended)
      for (const [key, stream] of [...this.streams])
        if (ended(stream, key)) this.streams.delete(key);
  }

  private flushWhere(match: StreamMatch, events: unknown[]): void {
    for (const [key, stream] of [...this.streams]) {
      if (!match(stream, key)) continue;
      this.streams.delete(key);
      if (stream.withheld) continue;
      const rest =
        stream.version === this.version || !this.whole
          ? stream.redactor.flush()
          : this.whole.redact(stream.redactor.takeHeld());
      const flush = stream.release
        ? stream.release(rest)
        : rest && isRecord(stream.template.event)
          ? withDeltaText(stream.template, stream.field, rest)
          : undefined;
      if (!flush) continue;
      events.push(
        typeof flush.uuid === 'string'
          ? { ...flush, uuid: randomUUID() }
          : flush,
      );
    }
  }

  private applyCodexPlanDelta(
    data: Record<string, unknown>,
    event: Record<string, unknown>,
    events: unknown[],
  ): void {
    const stream = codexPlanStream(event.item_id ?? event.itemId);
    const delta =
      typeof event.delta === 'string'
        ? this.push(stream, stream, 'delta', event.delta)
        : event.delta;
    const text =
      typeof event.text === 'string'
        ? new MergedSecretRedactor(this.compiled).push(event.text)
        : event.text;
    const next = { ...event, delta, text };
    events.push(
      this.redactWhole(
        { ...data, event: next },
        { target: next, keys: ['delta', 'text'] },
      ),
    );
    const plan = this.streams.get(stream);
    if (plan)
      plan.thread ??=
        typeof event.thread_id === 'string' ? event.thread_id : '';
    if (plan)
      plan.release = (rest: string): Record<string, unknown> | undefined => {
        if (!rest) return undefined;
        const last = {
          ...event,
          delta: rest,
          ...(typeof event.text === 'string'
            ? { text: this.whole?.redact(event.text) ?? '' }
            : {}),
        };
        const out = this.redactWhole(
          { ...data, event: last },
          { target: last, keys: ['delta', 'text'] },
        );
        return isRecord(out) ? out : undefined;
      };
  }

  private applyCodexItem(
    data: Record<string, unknown>,
    event: Record<string, unknown>,
    item: Record<string, unknown>,
    events: unknown[],
  ): void {
    const inProgress = event.type !== 'item.completed';
    if (!inProgress) {
      this.streams.delete(codexPlanStream(item.id));
      this.streams.delete(codexItemStream(item.id));
    } else if (CODEX_CUMULATIVE_FIELDS.some((field) => item[field])) {
      this.streams.set(codexItemStream(item.id), {
        kind: 'cumulative',
        redactor: new MergedSecretRedactor([]),
        version: this.version,
        template: {},
        field: '',
        parent: codexItemStream(item.id),
        thread: typeof event.thread_id === 'string' ? event.thread_id : '',
        release: (): Record<string, unknown> | undefined => {
          const whole = this.whole;
          if (!whole) return undefined;
          let last: Record<string, unknown> = item;
          for (const field of CODEX_CUMULATIVE_FIELDS) {
            const text = item[field];
            if (typeof text === 'string' && text)
              last = { ...last, [field]: whole.redact(text) };
          }
          const out = this.redactWhole(
            { ...data, event: { ...event, item: last } },
            { target: last, keys: CODEX_CUMULATIVE_FIELDS },
          );
          return isRecord(out) ? out : undefined;
        },
      });
    }
    let next: Record<string, unknown> = item;
    for (const field of CODEX_CUMULATIVE_FIELDS) {
      const text = item[field];
      if (typeof text !== 'string' || !text) continue;
      const redactor = new MergedSecretRedactor(this.compiled);
      const redacted = inProgress ? redactor.push(text) : redactor.redact(text);
      if (redacted !== text) next = { ...next, [field]: redacted };
    }
    const candidate =
      next === item ? data : { ...data, event: { ...event, item: next } };
    events.push(
      this.redactWhole(candidate, {
        target: next,
        keys: CODEX_CUMULATIVE_FIELDS,
      }),
    );
  }

  private redactDelegation(data: Record<string, unknown>): unknown {
    const valid = (event: unknown): boolean =>
      isRecord(event) && isAgentDelegationTranscript(event.delegation);
    const out = this.redactWhole(data);
    if (!isAgentDelegationTranscript(data.delegation) || valid(out)) return out;
    if (!isRecord(out)) return undefined;
    const clamped = {
      ...out,
      delegation: clampDelegation(
        withProtocolNumbers(data.delegation, out.delegation),
      ),
    };
    if (valid(clamped)) return clamped;
    const refused = this.redactWhole(refusedProjection(data));
    const restored = isRecord(refused)
      ? {
          ...refused,
          delegation: withProtocolNumbers(data.delegation, refused.delegation),
        }
      : undefined;
    return valid(restored) ? restored : undefined;
  }

  private withoutCutValues(event: unknown, groups: Groups): unknown {
    return isRecord(event) &&
      event.provider === 'copilot' &&
      JSON.stringify(event).includes(CUT_TEXT_MARK)
      ? hideCutSecretText(event, groups)
      : event;
  }

  private redactWhole(value: unknown, skip?: Skip): unknown {
    const redactor = this.whole;
    if (!redactor) return value;
    return redactDeep(
      value,
      {
        redactString: (text) => redactor.redact(text),
        wholeForm: (text) => {
          const name = this.wholeForms.get(text);
          return name === undefined
            ? null
            : agentSecretRedactionPlaceholder(name);
        },
        skip,
      },
      false,
      0,
    );
  }
}

export type ChatSecretHiding = (
  value: unknown,
  options?: {
    readonly mayBeCut?: boolean;
    readonly also?: ReadonlyArray<Record<string, string>>;
  },
) => { readonly value: unknown } | undefined;

function withAlso(
  source: ChatSecretValueSource,
  also: ReadonlyArray<Record<string, string>> = [],
): ChatSecretValueSource {
  return also.length === 0
    ? source
    : {
        isLoaded: () => source.isLoaded(),
        valuesToHide: (scope, root) => [
          ...source.valuesToHide(scope, root),
          ...also,
        ],
      };
}

export function chatSecretHiding(
  saved: ChatSecretValueSource,
  chat: ChatSecretPresenceScope,
  root?: string,
): ChatSecretHiding {
  return (value, options) => {
    const source = withAlso(saved, options?.also);
    const { events, refused } = new ChatSecretStorageBackstop(
      source,
      chat,
      root,
    ).apply({ input: value });
    const [hidden] = events;
    if (
      refused !== undefined ||
      typeof hidden !== 'object' ||
      hidden === null ||
      !('input' in hidden)
    )
      return undefined;
    if (!options?.mayBeCut) return { value: hidden.input };
    try {
      return {
        value: hideCutSecretText(hidden.input, source.valuesToHide(chat, root)),
      };
    } catch {
      return undefined;
    }
  };
}

function withDeltaText(
  template: Record<string, unknown>,
  field: string,
  text: string,
): Record<string, unknown> {
  const event = isRecord(template.event) ? template.event : {};
  const delta = isRecord(event.delta) ? event.delta : {};
  return {
    ...template,
    event: { ...event, delta: { ...delta, [field]: text } },
  };
}

const REDACT_MAX_DEPTH = 64;

interface DeepOptions {
  redactString: (text: string) => string;
  wholeForm: (text: string) => string | null;
  skip: Skip | undefined;
}

function redactDeep(
  value: unknown,
  options: DeepOptions,
  inPayload: boolean,
  depth: number,
): unknown {
  if (typeof value === 'string') return options.redactString(value);
  if (typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value);
    const redacted = inPayload
      ? options.redactString(text)
      : options.wholeForm(text);
    return redacted !== null && redacted !== text ? redacted : value;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (depth > REDACT_MAX_DEPTH) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item: unknown) => {
      const next = redactDeep(item, options, inPayload, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (!isPlainObject(value)) return value;
  const skipped = options.skip?.target === value ? options.skip.keys : [];
  let changed = false;
  const result: Record<string, unknown> = {};
  const names = new Set<string>();
  for (const [key, item] of Object.entries(value)) {
    let name = inPayload ? options.redactString(key) : key;
    if (name !== key) {
      changed = true;
      for (let index = 2; names.has(name); index++) name = `${name}#${index}`;
    }
    let next: unknown;
    if (skipped.includes(key)) next = item;
    else if (
      !inPayload &&
      isProtocolKey(key) &&
      typeof item === 'string' &&
      PROTOCOL_TOKEN.test(item)
    )
      next = options.wholeForm(item) ?? item;
    else if (!inPayload && ID_KEY.test(key) && typeof item === 'string')
      next = options.wholeForm(item) ?? item;
    else if (!inPayload && ID_LIST_KEY.test(key) && isStringList(item)) {
      const ids = item.map((id) => options.wholeForm(id) ?? id);
      next = ids.some((id, index) => id !== item[index]) ? ids : item;
    } else
      next = redactDeep(
        item,
        options,
        inPayload || PAYLOAD_KEYS.has(key),
        depth + 1,
      );
    if (next !== item) changed = true;
    names.add(name);
    result[name] = next;
  }
  return changed ? result : value;
}

function codexPlanStream(itemId: unknown): string {
  return `codex-plan\0${typeof itemId === 'string' ? itemId : ''}`;
}

type StreamMatch = (stream: Stream, key: string) => boolean;

function endedStreams(data: Record<string, unknown>): StreamMatch | undefined {
  const parent =
    typeof data.parent_tool_use_id === 'string' ? data.parent_tool_use_id : '';
  if (data.type === 'stream_event' && isRecord(data.event)) {
    const event = data.event;
    if (event.type === 'content_block_stop') {
      const key = `${parent}\0${String(event.index)}`;
      return (_stream, streamKey) => streamKey === key;
    }
    if (event.type === 'message_stop')
      return (stream) => stream.parent === parent;
    return undefined;
  }
  if (
    (data.type === 'assistant' || data.type === 'user') &&
    'parent_tool_use_id' in data
  )
    return (stream) => stream.parent === parent;
  if (data.type === 'result')
    return data.canopy_session_continues === true
      ? undefined
      : (stream) =>
          stream.thread === undefined
            ? stream.parent === ''
            : stream.thread === '';
  if (
    data.type === 'codex' &&
    isRecord(data.event) &&
    (data.event.type === 'turn.completed' ||
      data.event.type === 'turn.failed' ||
      data.event.type === 'turn.cancelled')
  ) {
    const thread = data.event.thread_id;
    return typeof thread === 'string' && thread
      ? (stream) => stream.thread === thread
      : () => true;
  }
  return undefined;
}

const DELEGATION_NUMBERS = {
  transcript: ['runGeneration', 'sequence', 'createdAt'],
  snapshot: ['depth', 'runGeneration', 'resultIndex'],
  usage: [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheCreationInputTokens',
    'costUsd',
  ],
  queue: ['position', 'running', 'waiting', 'limit'],
  item: ['sequence', 'occurredAt'],
  author: ['depth'],
} as const;

function keepNumbers(
  from: unknown,
  into: unknown,
  keys: readonly string[],
): unknown {
  if (!isRecord(from) || !isRecord(into)) return into;
  const out: Record<string, unknown> = { ...into };
  for (const key of keys)
    if (typeof from[key] === 'number' && key in out) out[key] = from[key];
  return out;
}

function withProtocolNumbers(original: unknown, redacted: unknown): unknown {
  if (!isRecord(original) || !isRecord(redacted)) return redacted;
  const out = keepNumbers(original, redacted, DELEGATION_NUMBERS.transcript);
  if (!isRecord(out)) return out;
  const before = original.snapshot;
  if (isRecord(before) && isRecord(out.snapshot)) {
    const snapshot = keepNumbers(
      before,
      out.snapshot,
      DELEGATION_NUMBERS.snapshot,
    );
    if (isRecord(snapshot)) {
      for (const [field, keys] of [
        ['usage', DELEGATION_NUMBERS.usage],
        ['queue', DELEGATION_NUMBERS.queue],
        ['stoppedBy', DELEGATION_NUMBERS.author],
      ] as const)
        if (field in snapshot)
          snapshot[field] = keepNumbers(before[field], snapshot[field], keys);
      out.snapshot = snapshot;
    }
  }
  const items = original.transcript;
  if (Array.isArray(items) && Array.isArray(out.transcript))
    out.transcript = out.transcript.map((item: unknown, index: number) => {
      const kept = keepNumbers(items[index], item, DELEGATION_NUMBERS.item);
      const author: unknown = isRecord(items[index])
        ? items[index].author
        : undefined;
      return isRecord(kept) && 'author' in kept
        ? {
            ...kept,
            author: keepNumbers(author, kept.author, DELEGATION_NUMBERS.author),
          }
        : kept;
    });
  return out;
}

const DELEGATION_TEXT_LIMITS = {
  description: 200,
  prompt: 32768,
  parentDescription: 200,
  errorMessage: 4096,
  commandError: 512,
} as const;

function cutToLimit(text: unknown, limit: number): unknown {
  if (typeof text !== 'string' || text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const open = cut.lastIndexOf('[secret:');
  return open !== -1 && !cut.slice(open).includes(']')
    ? cut.slice(0, open)
    : cut;
}

function clampDelegation(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const task = isRecord(value.task)
    ? {
        ...value.task,
        description: cutToLimit(
          value.task.description,
          DELEGATION_TEXT_LIMITS.description,
        ),
        prompt: cutToLimit(value.task.prompt, DELEGATION_TEXT_LIMITS.prompt),
      }
    : value.task;
  if (!isRecord(value.snapshot)) return { ...value, task };
  const snapshot: Record<string, unknown> = { ...value.snapshot };
  if ('parentDescription' in snapshot)
    snapshot.parentDescription = cutToLimit(
      snapshot.parentDescription,
      DELEGATION_TEXT_LIMITS.parentDescription,
    );
  if (isRecord(snapshot.error))
    snapshot.error = {
      ...snapshot.error,
      message: cutToLimit(
        snapshot.error.message,
        DELEGATION_TEXT_LIMITS.errorMessage,
      ),
    };
  if (isRecord(snapshot.stoppedBy) && 'description' in snapshot.stoppedBy)
    snapshot.stoppedBy = {
      ...snapshot.stoppedBy,
      description: cutToLimit(
        snapshot.stoppedBy.description,
        DELEGATION_TEXT_LIMITS.description,
      ),
    };
  for (const field of ['control', 'stopRequested'] as const) {
    const command = snapshot[field];
    if (isRecord(command) && 'error' in command)
      snapshot[field] = {
        ...command,
        error: cutToLimit(command.error, DELEGATION_TEXT_LIMITS.commandError),
      };
  }
  return { ...value, task, snapshot };
}
