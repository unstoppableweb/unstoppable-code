import type {
  SharedBotDocument,
  SharedBotRoutine,
} from '@canopy/protocol/bots';
import {
  getShareablePluginRefKey,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';

/**
 * What Publish update would change for people who added a shared Bot
 * (CAN-10655): the cloud copy they have against the copy Publish sends.
 * Every part of the document is compared, so whenever the two differ at
 * least one entry says so (`other` catches what no named part covers).
 */
export interface BotPublishChanges {
  readonly name: { readonly before: string; readonly after: string } | null;
  /** Description or icon. */
  readonly details: boolean;
  readonly instructions: BotInstructionsDiff | null;
  readonly plugins: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    /** Same plugin, another pinned version or setting. */
    readonly updated: readonly string[];
  };
  readonly routines: {
    readonly added: readonly string[];
    readonly changed: readonly string[];
    readonly removed: readonly string[];
  };
  /** A part no entry above names (for example the document's version). */
  readonly other: boolean;
}

export interface BotInstructionsDiff {
  readonly added: number;
  readonly removed: number;
  /** A unified patch of the instructions, for `UnifiedDiffView`. */
  readonly patch: string;
}

/** Above this many compared cells the middle is shown replaced whole. */
const LINE_DIFF_MAX_CELLS = 1_000_000;
const CONTEXT_LINES = 3;

type LineOp = {
  readonly kind: 'context' | 'add' | 'del';
  readonly text: string;
};

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r\n|\r|\n/);
}

/** The changed middle of two line lists, as deletions and additions. */
function middleOps(
  before: readonly string[],
  after: readonly string[],
): LineOp[] {
  const n = before.length;
  const m = after.length;
  if (n === 0 || m === 0 || n * m > LINE_DIFF_MAX_CELLS)
    return [
      ...before.map((text): LineOp => ({ kind: 'del', text })),
      ...after.map((text): LineOp => ({ kind: 'add', text })),
    ];
  // Longest common subsequence, suffix table: lcs[i][j] for before[i..],
  // after[j..].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1)
    for (let j = m - 1; j >= 0; j -= 1)
      lcs[i * width + j] =
        before[i] === after[j]
          ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(
              lcs[(i + 1) * width + j] ?? 0,
              lcs[i * width + j + 1] ?? 0,
            );
  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const left = before[i] ?? '';
    const right = after[j] ?? '';
    if (left === right) {
      ops.push({ kind: 'context', text: left });
      i += 1;
      j += 1;
    } else if (
      (lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0)
    ) {
      ops.push({ kind: 'del', text: left });
      i += 1;
    } else {
      ops.push({ kind: 'add', text: right });
      j += 1;
    }
  }
  for (; i < n; i += 1) ops.push({ kind: 'del', text: before[i] ?? '' });
  for (; j < m; j += 1) ops.push({ kind: 'add', text: after[j] ?? '' });
  return ops;
}

/** Unified hunks with three lines of context, joined as a patch. */
function unifiedPatch(ops: readonly LineOp[]): string {
  const changed = ops.flatMap((op, index) =>
    op.kind === 'context' ? [] : [index],
  );
  if (changed.length === 0) return '';
  // Group changes whose context windows touch.
  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changed) {
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(ops.length, index + CONTEXT_LINES + 1);
    const last = ranges[ranges.length - 1];
    if (last !== undefined && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  // Line numbers before each op.
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    oldAt.push(oldLine);
    newAt.push(newLine);
    if (op.kind !== 'add') oldLine += 1;
    if (op.kind !== 'del') newLine += 1;
  }
  const out: string[] = [];
  for (const { start, end } of ranges) {
    const slice = ops.slice(start, end);
    const oldCount = slice.filter((op) => op.kind !== 'add').length;
    const newCount = slice.filter((op) => op.kind !== 'del').length;
    // An empty side starts at the line before it, as `diff -u` writes it.
    const oldStart = (oldAt[start] ?? 1) - (oldCount === 0 ? 1 : 0);
    const newStart = (newAt[start] ?? 1) - (newCount === 0 ? 1 : 0);
    out.push(
      `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`,
    );
    for (const op of slice)
      out.push(
        `${op.kind === 'add' ? '+' : op.kind === 'del' ? '-' : ' '}${op.text}`,
      );
  }
  return `${out.join('\n')}\n`;
}

/** The instructions' line diff, or null when they are the same. */
export function botInstructionsDiff(
  before: string,
  after: string,
): BotInstructionsDiff | null {
  if (before === after) return null;
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
    prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix += 1;
  const ops: LineOp[] = [
    ...a.slice(0, prefix).map((text): LineOp => ({ kind: 'context', text })),
    ...middleOps(
      a.slice(prefix, a.length - suffix),
      b.slice(prefix, b.length - suffix),
    ),
    ...a
      .slice(a.length - suffix)
      .map((text): LineOp => ({ kind: 'context', text })),
  ];
  const added = ops.filter((op) => op.kind === 'add').length;
  const removed = ops.filter((op) => op.kind === 'del').length;
  // Only line endings differ: no line to show (`other` lists it).
  if (added + removed === 0) return null;
  return { added, removed, patch: unifiedPatch(ops) };
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pluginName(plugin: PinnedShareablePluginRef): string {
  return plugin.type === 'skill' ? plugin.skill_name : plugin.plugin_name;
}

function compareByKey<Item>(
  before: readonly Item[],
  after: readonly Item[],
  key: (item: Item) => string,
  label: (item: Item) => string,
): {
  readonly added: string[];
  readonly changed: string[];
  readonly removed: string[];
} {
  const old = new Map(before.map((item) => [key(item), item]));
  const next = new Map(after.map((item) => [key(item), item]));
  return {
    added: after.filter((item) => !old.has(key(item))).map(label),
    changed: after
      .filter((item) => {
        const was = old.get(key(item));
        return was !== undefined && !sameJson(was, item);
      })
      .map(label),
    removed: before.filter((item) => !next.has(key(item))).map(label),
  };
}

/** What changed from `published` (what people have) to `current`. */
export function botPublishChanges(
  published: SharedBotDocument,
  current: SharedBotDocument,
): BotPublishChanges {
  const plugins = compareByKey(
    published.plugins,
    current.plugins,
    // Its identity without the pinned revision: a new pin is an update.
    getShareablePluginRefKey,
    pluginName,
  );
  const routines = compareByKey<SharedBotRoutine>(
    published.routines,
    current.routines,
    (routine) => routine.id,
    (routine) => routine.name,
  );
  // The document's other fields (its version and the creator's Bot id).
  const instructions = botInstructionsDiff(
    published.instructions,
    current.instructions,
  );
  const otherField =
    published.version !== current.version ||
    published.id !== current.id ||
    (instructions === null && published.instructions !== current.instructions);
  // Order alone (same items, moved) changes the copy too.
  const pluginsReordered =
    plugins.added.length + plugins.removed.length + plugins.changed.length ===
      0 && !sameJson(published.plugins, current.plugins);
  const routinesReordered =
    routines.added.length +
      routines.removed.length +
      routines.changed.length ===
      0 && !sameJson(published.routines, current.routines);
  return {
    name:
      published.name === current.name
        ? null
        : { before: published.name, after: current.name },
    details:
      published.description !== current.description ||
      !sameJson(published.glyph, current.glyph),
    instructions,
    plugins: {
      added: plugins.added,
      removed: plugins.removed,
      updated: plugins.changed,
    },
    routines,
    other: otherField || pluginsReordered || routinesReordered,
  };
}

/** Whether `botPublishChanges` found anything to list. */
export function botPublishHasChanges(changes: BotPublishChanges): boolean {
  return (
    changes.name !== null ||
    changes.details ||
    changes.instructions !== null ||
    changes.plugins.added.length > 0 ||
    changes.plugins.removed.length > 0 ||
    changes.plugins.updated.length > 0 ||
    changes.routines.added.length > 0 ||
    changes.routines.changed.length > 0 ||
    changes.routines.removed.length > 0 ||
    changes.other
  );
}
