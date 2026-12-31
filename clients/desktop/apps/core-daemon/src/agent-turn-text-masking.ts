import { MergedSecretRedactor } from '@canopy/core-runtime/node/agent/secrets/merged-redactor';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export type TurnEvent = Readonly<Record<string, unknown>>;

type SecretGroups = ReadonlyArray<Readonly<Record<string, string>>>;

export const MASKED_TEXT_PIECE_CHARS = 128 * 1024;

const PATCH = 'canopy_assistant_patch';

interface TextBlock {
  readonly from: TurnEvent;
  readonly index: unknown;
  readonly fields: TurnEvent;
  raw: string;
  shown: string;
  masked: string;
  redactor?: MergedSecretRedactor;
  isOpen: boolean;
  showsNoSecret: boolean;
}

interface TextChange {
  readonly replaces: boolean;
  readonly text: string;
}

const keyOf = ({ messageId }: TurnEvent, index: unknown): string =>
  JSON.stringify([messageId, index]);

export const endsTurn = ({ type }: TurnEvent): boolean =>
  type === 'result' || type === 'error';

function piecesOf(text: string): string[] {
  const pieces: string[] = [];
  for (let at = 0; at < text.length; at += MASKED_TEXT_PIECE_CHARS)
    pieces.push(text.slice(at, at + MASKED_TEXT_PIECE_CHARS));
  return pieces;
}

export class MaskedTurnText {
  private readonly blocks = new Map<string, TextBlock>();
  private readonly seenKeys = new Set<string>();
  private readonly growing = new Set<TextBlock>();
  private readonly knownGroups = new Set<string>();
  private groups: SecretGroups = [];
  private lastGroups: SecretGroups | undefined;
  private readonly revisions = new Map<unknown, number>();
  private isMasking = false;

  learn(groups: SecretGroups): void {
    if (groups === this.lastGroups) return;
    this.lastGroups = groups;
    const known = JSON.stringify(groups);
    if (groups.length === 0 || this.knownGroups.has(known)) return;
    this.knownGroups.add(known);
    this.groups = [...this.groups, ...groups];
    this.isMasking = true;
    for (const block of this.blocks.values()) delete block.redactor;
  }

  withhold(event: TurnEvent): void {
    this.isMasking = true;
    for (const patch of this.patchesOf(event))
      delete this.take(event, patch)?.block.redactor;
  }

  next(event: TurnEvent): TurnEvent[] {
    if (endsTurn(event)) return [...this.finish(), event];
    const patches = this.patchesOf(event);
    if (patches.length === 0) return [event];
    const opensBlock = patches.some(
      (patch) =>
        isRecord(patch) && !this.seenKeys.has(keyOf(event, patch.index)),
    );
    const finished = opensBlock ? this.finish() : [];
    const taken = patches.map((patch) => ({
      patch,
      text: this.take(event, patch),
    }));
    if (!this.isMasking) {
      for (const { text } of taken)
        if (text) {
          text.block.shown = text.block.raw;
          text.block.isOpen = true;
        }
      return [this.stamped(event)];
    }
    if (taken.every(({ text }) => !text))
      return [...finished, this.stamped(event)];
    const frames: unknown[][] = [];
    let room = 0;
    const add = (patch: unknown, size: number): void => {
      const frame = frames[frames.length - 1];
      if (frame && size <= room) {
        frame.push(patch);
        room -= size;
        return;
      }
      frames.push([patch]);
      room = MASKED_TEXT_PIECE_CHARS - size;
    };
    for (const { patch, text } of taken)
      if (!text) add(patch, MASKED_TEXT_PIECE_CHARS);
      else
        for (const part of this.patchesFor(
          text.block,
          this.grow(text.block, text.added),
        ))
          add(part.patch, part.size);
    return [
      ...finished,
      ...frames.map((frame) => this.stamped({ ...event, patches: frame })),
    ];
  }

  private patchesOf({ type, patches }: TurnEvent): readonly unknown[] {
    return type === PATCH && Array.isArray(patches) ? patches : [];
  }

  private stamped(event: TurnEvent): TurnEvent {
    const { messageId } = event;
    const given = typeof event.revision === 'number' ? event.revision : 0;
    const revision = Math.max(given, (this.revisions.get(messageId) ?? 0) + 1);
    this.revisions.set(messageId, revision);
    return given === revision ? event : { ...event, revision };
  }

  private take(
    event: TurnEvent,
    patch: unknown,
  ): { readonly block: TextBlock; readonly added: string } | undefined {
    if (!isRecord(patch)) return undefined;
    const { index, block: given, appendText } = patch;
    const key = keyOf(event, index);
    this.seenKeys.add(key);
    const isAdded = typeof appendText === 'string';
    const text = isAdded
      ? appendText
      : isRecord(given) && typeof given.text === 'string'
        ? given.text
        : undefined;
    if (text === undefined) return undefined;
    let block = isAdded ? this.blocks.get(key) : undefined;
    if (!block) {
      block = {
        from: event,
        index,
        fields: isRecord(given) ? given : { type: 'text' },
        raw: '',
        shown: '',
        masked: '',
        isOpen: isAdded,
        showsNoSecret: true,
      };
      this.blocks.set(key, block);
    }
    block.raw += text;
    this.growing.add(block);
    return { block, added: text };
  }

  private grow(block: TextBlock, added: string): TextChange | undefined {
    if (block.redactor) block.masked += block.redactor.push(added);
    else {
      block.redactor = new MergedSecretRedactor(this.groups);
      block.masked = block.redactor.push(block.raw);
      block.showsNoSecret =
        new MergedSecretRedactor(this.groups).redact(block.shown) ===
        block.shown;
    }
    return this.changeOf(block);
  }

  private changeOf(block: TextBlock): TextChange | undefined {
    const { masked, shown } = block;
    if (block.isOpen && masked === shown) return undefined;
    if (block.isOpen && masked.startsWith(shown)) {
      block.shown = masked;
      return { replaces: false, text: masked.slice(shown.length) };
    }
    if (block.isOpen && block.showsNoSecret && shown.startsWith(masked))
      return undefined;
    block.shown = masked;
    block.isOpen = true;
    block.showsNoSecret = true;
    return { replaces: true, text: masked };
  }

  private patchesFor(
    { index, fields }: TextBlock,
    change: TextChange | undefined,
  ): { readonly patch: TurnEvent; readonly size: number }[] {
    if (!change) return [];
    const [first = '', ...rest] = piecesOf(change.text);
    return [
      {
        patch: change.replaces
          ? { index, block: { ...fields, text: first } }
          : { index, appendText: first },
        size: first.length,
      },
      ...rest.map((text) => ({
        patch: { index, appendText: text },
        size: text.length,
      })),
    ];
  }

  finish(): TurnEvent[] {
    const blocks = [...this.growing];
    this.growing.clear();
    if (!this.isMasking) return [];
    return blocks.flatMap((block) => {
      const grown = this.grow(block, '');
      block.masked += block.redactor?.flush() ?? '';
      delete block.redactor;
      block.showsNoSecret = false;
      return [grown, this.changeOf(block)].flatMap((change) =>
        this.patchesFor(block, change).map(({ patch }) =>
          this.stamped({ ...block.from, patches: [patch] }),
        ),
      );
    });
  }
}
