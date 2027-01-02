import { types } from 'node:util';
import { isStringOneByteRepresentation } from 'node:v8';

const OBJECT_BYTES = 8;
const VIEW_BYTES = 24;
const NUMBER_BYTES = 9;
const TEXT_OVERHEAD_BYTES = 7;
const SHORT_TEXT_LENGTH = 64;
const MAX_BLANK_SLOTS = 1_000;
const QUICK_PASS_OBJECTS = 2_000_000;
const MAX_REMEMBERED_OBJECTS = 2 ** 23;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function builtInContents(holder: object): readonly unknown[] | undefined {
  if (types.isMap(holder)) return [...holder.keys(), ...holder.values()];
  if (types.isSet(holder)) return [...holder];
  if (types.isNativeError(holder))
    return [
      holder.message,
      holder.stack,
      'cause' in holder ? holder.cause : undefined,
    ];
  if (types.isRegExp(holder)) return [holder.source, holder.flags];
  if (types.isBoxedPrimitive(holder)) return [holder.valueOf()];
  return undefined;
}

class ReplyWalk {
  private bytes = OBJECT_BYTES;
  private visited = 0;
  private readonly pending: object[] = [];

  constructor(
    private readonly limitBytes: number,
    private readonly seen?: Set<object>,
  ) {}

  run(reply: unknown): number {
    this.add(reply);
    for (
      let holder = this.pending.pop();
      holder !== undefined && this.bytes <= this.limitBytes;
      holder = this.pending.pop()
    )
      this.addContents(holder);
    return this.bytes;
  }

  private add(value: unknown): void {
    if (typeof value === 'string') this.addText(value);
    else if (typeof value === 'number') this.bytes += NUMBER_BYTES;
    else if (typeof value === 'object' && value !== null) {
      this.bytes += OBJECT_BYTES;
      if (this.isNew(value)) this.pending.push(value);
    } else if (typeof value === 'bigint')
      this.bytes += NUMBER_BYTES + value.toString(16).length;
    else this.bytes += 1;
  }

  private addText(text: string): void {
    const { length } = text;
    const oneByte =
      (this.seen !== undefined || length > SHORT_TEXT_LENGTH) &&
      isStringOneByteRepresentation(text);
    this.bytes += TEXT_OVERHEAD_BYTES + (oneByte ? length : 2 * length);
  }

  private isNew(value: object): boolean {
    if (this.seen === undefined) {
      this.visited += 1;
      if (this.visited > QUICK_PASS_OBJECTS) this.bytes = Infinity;
      return true;
    }
    if (this.seen.has(value)) return false;
    if (this.seen.size >= MAX_REMEMBERED_OBJECTS) this.seen.clear();
    this.seen.add(value);
    return true;
  }

  private addContents(holder: object): void {
    if (types.isProxy(holder)) return;
    if (Array.isArray(holder)) {
      this.addList(holder);
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(holder);
    if (prototype === Object.prototype || prototype === null) {
      this.addProperties(holder);
      return;
    }
    if (types.isDate(holder)) this.bytes += NUMBER_BYTES;
    else if (types.isAnyArrayBuffer(holder)) this.bytes += holder.byteLength;
    else if (ArrayBuffer.isView(holder)) {
      this.bytes += VIEW_BYTES;
      this.add(holder.buffer);
    } else {
      const contents = builtInContents(holder);
      if (contents === undefined) this.addProperties(holder, true);
      else this.pending.push(contents);
    }
  }

  private addList(list: readonly unknown[]): void {
    let blanks = 0;
    let index = 0;
    for (; index < list.length && blanks < MAX_BLANK_SLOTS; index += 1) {
      const item = list[index];
      if (item === undefined) blanks += 1;
      this.add(item);
      if (this.bytes > this.limitBytes) return;
    }
    if (
      index < list.length ||
      'input' in list ||
      Object.getPrototypeOf(list) !== Array.prototype
    )
      this.addProperties(list, true, index);
  }

  private addProperties(
    holder: object,
    mayInherit = false,
    firstSlot = 0,
  ): void {
    if (!isRecord(holder)) return;
    for (const key in holder) {
      if (firstSlot > 0 && Number(key) < firstSlot) continue;
      if (mayInherit && !Object.prototype.hasOwnProperty.call(holder, key))
        continue;
      this.addText(key);
      this.add(holder[key]);
      if (this.bytes > this.limitBytes) return;
    }
  }
}

export function estimateIpcReplyBytes(
  reply: unknown,
  limitBytes: number,
): number {
  const quick = new ReplyWalk(limitBytes).run(reply);
  return quick <= limitBytes
    ? quick
    : new ReplyWalk(limitBytes, new Set()).run(reply);
}
