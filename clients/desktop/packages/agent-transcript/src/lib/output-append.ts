export interface OutputAppendStep {
  readonly baseLength: number;
  readonly keep: number;
  readonly from: number;
  readonly text: string;
}

export type OutputAppend = OutputAppendStep & AppendRevisions;

export type OutputEncoding = AppendEncoding<OutputAppendStep>;

export type OutputReassembly = AppendReassembly<string>;

const SLIDE_ANCHOR_CHARS = 64;
const SLIDE_ANCHOR_ATTEMPTS = 4;
const DEFAULT_MAX_KEYS = 256;

export function clampOutputTail(
  output: string,
  maxChars: number,
  notice: string,
): string {
  if (output.length <= maxChars) return output;
  return `${notice}${output.slice(-maxChars)}`;
}

export function applyOutputAppend(
  base: string,
  append: OutputAppendStep,
): string | undefined {
  const { baseLength, keep, from, text } = append;
  if (
    base.length !== baseLength ||
    !Number.isSafeInteger(keep) ||
    !Number.isSafeInteger(from) ||
    keep < 0 ||
    from < keep ||
    from > base.length
  ) {
    return undefined;
  }
  return `${base.slice(0, keep)}${base.slice(from)}${text}`;
}

function verified(
  previous: string,
  next: string,
  step: Omit<OutputAppendStep, 'baseLength'>,
): Omit<OutputAppendStep, 'baseLength'> | undefined {
  return applyOutputAppend(previous, {
    ...step,
    baseLength: previous.length,
  }) === next
    ? step
    : undefined;
}

function findSlide(
  previous: string,
  next: string,
  head: string,
): Omit<OutputAppendStep, 'baseLength'> | undefined {
  const keep = head.length;
  const previousBody = previous.slice(keep);
  const nextBody = next.slice(keep);
  const anchorLength = Math.min(
    SLIDE_ANCHOR_CHARS,
    Math.ceil(previousBody.length / 4),
  );
  if (anchorLength === 0) {
    return verified(previous, next, {
      keep,
      from: previous.length,
      text: nextBody,
    });
  }
  const anchor = previousBody.slice(-anchorLength);
  let position = nextBody.lastIndexOf(anchor);
  for (
    let attempt = 0;
    attempt < SLIDE_ANCHOR_ATTEMPTS && position >= 0;
    attempt += 1
  ) {
    const end = position + anchorLength;
    const from = previous.length - end;
    const step =
      from >= keep
        ? verified(previous, next, { keep, from, text: nextBody.slice(end) })
        : undefined;
    if (step) return step;
    position = position > 0 ? nextBody.lastIndexOf(anchor, position - 1) : -1;
  }
  return undefined;
}

export function findOutputAppend(
  previous: string,
  next: string,
  heads: readonly string[],
): Omit<OutputAppendStep, 'baseLength'> | undefined {
  if (next.startsWith(previous)) {
    return { keep: 0, from: 0, text: next.slice(previous.length) };
  }
  for (const head of heads) {
    if (!head || !previous.startsWith(head) || !next.startsWith(head)) {
      continue;
    }
    const step = findSlide(previous, next, head);
    if (step) return step;
  }
  return undefined;
}

export interface AppendCodec<Value, Step> {
  find(previous: Value, next: Value): Step | undefined;
  apply(base: Value, step: Step): Value | undefined;
}

export interface AppendRevisions {
  readonly rev: number;
  readonly baseRev: number;
}

export type AppendEncoding<Step> =
  | { readonly kind: 'full'; readonly rev: number }
  | { readonly kind: 'append'; readonly append: Step & AppendRevisions };

export type AppendReassembly<Value> =
  | { readonly status: 'applied'; readonly value: Value }
  | { readonly status: 'duplicate' }
  | { readonly status: 'gap' };

interface AppendEncoderOptions {
  nextRev(): number;
  maxKeys?: number;
}

class RecentMap<Key, Entry> {
  private readonly entries = new Map<Key, Entry>();

  constructor(private readonly maxKeys: number) {}

  get(key: Key): Entry | undefined {
    return this.entries.get(key);
  }

  set(key: Key, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: Key): void {
    this.entries.delete(key);
  }

  deleteWhere(predicate: (key: Key) => boolean): void {
    for (const key of Array.from(this.entries.keys())) {
      if (predicate(key)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export class AppendEncoder<Key, Value, Step> {
  private readonly values: RecentMap<Key, { rev: number; value: Value }>;

  constructor(
    private readonly codec: AppendCodec<Value, Step>,
    private readonly options: AppendEncoderOptions,
  ) {
    this.values = new RecentMap(
      Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS),
    );
  }

  encode(key: Key, value: Value): AppendEncoding<Step> {
    const previous = this.values.get(key);
    const rev = this.options.nextRev();
    const step =
      previous === undefined
        ? undefined
        : this.codec.find(previous.value, value);
    this.values.set(key, { rev, value });
    if (previous === undefined || step === undefined) {
      return { kind: 'full', rev };
    }
    return { kind: 'append', append: { ...step, rev, baseRev: previous.rev } };
  }

  forget(key: Key): void {
    this.values.delete(key);
  }

  forgetWhere(predicate: (key: Key) => boolean): void {
    this.values.deleteWhere(predicate);
  }

  clear(): void {
    this.values.clear();
  }
}

export class AppendReassembler<Key, Value, Step> {
  private readonly values: RecentMap<
    Key,
    { rev: number | undefined; value: Value }
  >;

  constructor(
    private readonly codec: AppendCodec<Value, Step>,
    options: { maxKeys?: number } = {},
  ) {
    this.values = new RecentMap(
      Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS),
    );
  }

  full(key: Key, value: Value, rev?: number): void {
    this.values.set(key, { rev, value });
  }

  apply(key: Key, append: Step & AppendRevisions): AppendReassembly<Value> {
    const current = this.values.get(key);
    if (current === undefined || current.rev === undefined) {
      return { status: 'gap' };
    }
    if (append.rev <= current.rev) return { status: 'duplicate' };
    if (append.baseRev !== current.rev) return { status: 'gap' };
    const value = this.codec.apply(current.value, append);
    if (value === undefined) return { status: 'gap' };
    this.values.set(key, { rev: append.rev, value });
    return { status: 'applied', value };
  }

  value(key: Key): Value | undefined {
    return this.values.get(key)?.value;
  }

  forget(key: Key): void {
    this.values.delete(key);
  }

  forgetWhere(predicate: (key: Key) => boolean): void {
    this.values.deleteWhere(predicate);
  }
}

export function outputAppendCodec(
  heads: readonly string[] = [],
): AppendCodec<string, OutputAppendStep> {
  return {
    find: (previous, next): OutputAppendStep | undefined => {
      const step = findOutputAppend(previous, next, heads);
      return step === undefined
        ? undefined
        : { ...step, baseLength: previous.length };
    },
    apply: applyOutputAppend,
  };
}

export class OutputAppendEncoder<Key> extends AppendEncoder<
  Key,
  string,
  OutputAppendStep
> {
  constructor(options: AppendEncoderOptions & { heads?: readonly string[] }) {
    super(outputAppendCodec(options.heads), options);
  }
}

export class OutputReassembler<Key> extends AppendReassembler<
  Key,
  string,
  OutputAppendStep
> {
  constructor(options: { maxKeys?: number } = {}) {
    super(outputAppendCodec(), options);
  }
}

export interface ListAppendStep<Item> {
  readonly baseLength: number;
  readonly keep: number;
  readonly items: readonly Item[];
}

export function listAppendCodec<Item>(
  same: (left: Item, right: Item) => boolean,
  copy: (item: Item) => Item,
): AppendCodec<readonly Item[], ListAppendStep<Item>> {
  return {
    find: (previous, next): ListAppendStep<Item> | undefined => {
      let keep = 0;
      const limit = Math.min(previous.length, next.length);
      while (keep < limit) {
        const left = previous[keep];
        const right = next[keep];
        if (left === undefined || right === undefined || !same(left, right))
          break;
        keep += 1;
      }
      if (keep === 0) return undefined;
      return { baseLength: previous.length, keep, items: next.slice(keep) };
    },
    apply: (base, step): readonly Item[] | undefined => {
      const { baseLength, keep, items } = step;
      if (
        base.length !== baseLength ||
        !Number.isSafeInteger(keep) ||
        keep < 0 ||
        keep > base.length
      ) {
        return undefined;
      }
      return [...base.slice(0, keep).map(copy), ...items];
    },
  };
}
