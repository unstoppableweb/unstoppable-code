import { types } from 'node:util';
import { isStringOneByteRepresentation } from 'node:v8';

/** A tag, a length and an entry count, or a repeated object's reference. */
const OBJECT_BYTES = 8;
/** A view's kind, offset, length and flags, beside the buffer it shows. */
const VIEW_BYTES = 24;
/** A tag and a double. */
const NUMBER_BYTES = 9;
/** A tag, the longest length prefix and one byte of alignment. */
const TEXT_OVERHEAD_BYTES = 7;
/** Up to this length, text counts as two-byte without asking V8. */
const SHORT_TEXT_LENGTH = 64;
/** Blank slots read in a list before only its filled ones are visited. */
const MAX_BLANK_SLOTS = 1_000;
/** Objects the quick pass visits before the exact pass takes over. */
const QUICK_PASS_OBJECTS = 2_000_000;
/** Below the most entries a V8 Set holds (2^24). */
const MAX_REMEMBERED_OBJECTS = 2 ** 23;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * What V8 writes for an object that isn't sent as its properties, or
 * `undefined` for one that is.
 */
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

/**
 * One walk over a reply, without recursion, that stops once the count passes
 * `limitBytes`.
 *
 * The quick pass has no `seen`: a repeated object counts every time, so its
 * count is never under the exact pass's, and past {@link QUICK_PASS_OBJECTS}
 * it gives up with `Infinity`, which also ends a cycle. The exact pass counts
 * an object once and later references as references, as V8 does.
 */
class ReplyWalk {
  // The message's own header.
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
    // Booleans and blanks. Electron refuses functions and symbols.
    else this.bytes += 1;
  }

  /**
   * V8 writes a string by how it is stored, not by its characters: a line cut
   * from a two-byte file takes two bytes a character even when it is ASCII.
   */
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
    // Forgetting only counts a repeated object again, and the count still
    // grows with every visit, so the walk ends at the limit.
    if (this.seen.size >= MAX_REMEMBERED_OBJECTS) this.seen.clear();
    this.seen.add(value);
    return true;
  }

  private addContents(holder: object): void {
    // Electron refuses a proxy, so its traps are left alone.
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
      // The whole buffer is sent, however little of it the view shows.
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
    // A long sparse list is sent as its filled slots, and a RegExp match
    // carries its whole input as a property.
    if (
      index < list.length ||
      'input' in list ||
      Object.getPrototypeOf(list) !== Array.prototype
    )
      this.addProperties(list, true, index);
  }

  /** Counts enumerable properties, leaving out list slots below `firstSlot`. */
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

/**
 * About how many bytes Electron needs to send `reply` to a window. It mostly
 * runs high. A result over `limitBytes` is where the count stopped, so the
 * reply is at least about that large.
 *
 * It runs low for a list with holes, or a frozen one: V8 also writes each
 * index, which this leaves out. Such a list of decimals takes about 1.3 times
 * the estimate, and one of only booleans or nulls up to 6 times.
 *
 * Nearly every reply needs only the quick pass. The exact pass runs when that
 * one can't show that the reply fits. Remembering every object from the start
 * would double the cost of a large list. Each pass runs a getter once, and
 * the send runs it again. Named properties on a list are counted only for a
 * RegExp match or a list subclass: finding them on every list would mean
 * listing all its indexes.
 */
export function estimateIpcReplyBytes(
  reply: unknown,
  limitBytes: number,
): number {
  const quick = new ReplyWalk(limitBytes).run(reply);
  return quick <= limitBytes
    ? quick
    : new ReplyWalk(limitBytes, new Set()).run(reply);
}
