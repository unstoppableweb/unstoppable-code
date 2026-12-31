import { readFile, realpath, stat } from 'node:fs/promises';
import {
  hideRanges,
  type HiddenRange,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  SecretDetector,
  redactedCut,
} from '@canopy/core-runtime/node/agent/secrets/secret-detector';
import { getChatSecretStore } from './chat-secret-store';
import type { SecretSafeView } from './secret-safe-view';

export const SECRET_VIEW_HIDDEN_NOTICE =
  'Hidden: this file contains agent secrets.';

export class SecretViewUnavailableError extends Error {
  constructor(
    message = "This may show secrets an agent was given, and they couldn't be hidden, so it is not shown.",
  ) {
    super(message);
    this.name = 'SecretViewUnavailableError';
  }
}

export class SecretViewHiddenError extends SecretViewUnavailableError {
  constructor() {
    super(SECRET_VIEW_HIDDEN_NOTICE);
    this.name = 'SecretViewHiddenError';
  }
}

const SECRET_MARKER = /\[secret:[A-Z_][A-Z0-9_]{0,63}\]/g;

const SAVE_CHECK_MAX_BYTES = 16 * 1024 * 1024;

interface SecretViewBase {
  readonly paths?: readonly string[];
}

export type SecretView =
  | (SecretViewBase & {
      readonly kind: 'text';
      readonly text: string;
      readonly cut: boolean;
    })
  | (SecretViewBase & {
      readonly kind: 'texts';
      readonly texts: readonly {
        readonly text: string;
        readonly cut: boolean;
        readonly hidden?: readonly HiddenRange[];
      }[];
    })
  | (SecretViewBase & {
      readonly kind: 'bytes' | 'decoded';
      readonly bytes: Uint8Array | string;
    })
  | (SecretViewBase & {
      readonly kind: 'diff';
      readonly paths: readonly string[];
      readonly archived?: true;
      readonly oldValue: string;
      readonly newValue: string;
      readonly truncated: boolean;
      readonly imagePreview?: {
        readonly oldDataUrl?: string;
        readonly newDataUrl?: string;
      };
    })
  | (SecretViewBase & {
      readonly kind: 'patch';
      readonly paths: readonly string[];
      readonly patch: string;
    });

export function secretSafeView<View extends SecretView>(
  view: View,
): Promise<SecretSafeView<View>>;
export async function secretSafeView<View extends SecretView>(
  view: View,
): Promise<View> {
  const store = getChatSecretStore();
  let groups: Array<Record<string, string>>;
  try {
    await store.ensureLoaded();
    groups = store.viewRedactionGroups();
  } catch {
    throw new SecretViewUnavailableError();
  }
  const archived = view.kind === 'diff' && view.archived === true;
  for (const path of view.paths ?? []) {
    const target = await realpath(path).catch(() => path);
    if (store.secretFileValuesLost(target)) throw new SecretViewHiddenError();
    if (
      (view.kind === 'diff' || view.kind === 'patch') &&
      (archived ? store.wasEverSecretFile(target) : store.isSecretFile(target))
    )
      throw new SecretViewHiddenError();
  }
  if (view.kind === 'decoded') {
    let clear: boolean;
    try {
      clear =
        !store.isDamaged() &&
        !store.hasUnredactableValues() &&
        store.viewRedactionGroups().length === 0;
    } catch {
      clear = false;
    }
    if (!clear) throw new SecretViewUnavailableError();
    return view;
  }
  if (!groups.length)
    return view.kind === 'texts'
      ? {
          ...view,
          texts: view.texts.map(({ text, cut, hidden = [] }) => ({
            text: hideRanges(text, hidden, []),
            cut,
          })),
        }
      : view;
  const detector = new SecretDetector(groups);
  switch (view.kind) {
    case 'text': {
      const text = view.cut
        ? redactedCut(view.text, detector)
        : detector.redact(view.text);
      return text === view.text ? view : { ...view, text };
    }
    case 'texts':
      return {
        ...view,
        texts: view.texts.map(({ text, cut, hidden }) => {
          const shown = hidden
            ? hideRanges(text, hidden, detector.heldRanges(text, cut))
            : text;
          return {
            text: cut ? redactedCut(shown, detector) : detector.redact(shown),
            cut,
          };
        }),
      };
    case 'bytes':
      if (detector.holdsBytes(view.bytes)) throw new SecretViewHiddenError();
      return view;
    case 'diff':
      for (const url of [
        view.imagePreview?.oldDataUrl,
        view.imagePreview?.newDataUrl,
      ])
        if (url && detector.holdsBytes(url)) throw new SecretViewHiddenError();
      if (view.truncated) throw new SecretViewHiddenError();
      if (detector.holds(view.oldValue) || detector.holds(view.newValue))
        throw new SecretViewHiddenError();
      return view;
    case 'patch': {
      const sides = patchSides(view.patch);
      if (
        detector.holds(view.patch) ||
        detector.holds(sides.old) ||
        detector.holds(sides.new)
      )
        throw new SecretViewHiddenError();
      return view;
    }
  }
}

export async function secretViewFileHoldsSecrets(
  absolutePath: string,
  saving = '',
): Promise<boolean> {
  const store = getChatSecretStore();
  let groups: Array<Record<string, string>>;
  try {
    await store.ensureLoaded();
    groups = store.viewRedactionGroups();
  } catch {
    throw new SecretViewUnavailableError();
  }
  const target = await realpath(absolutePath).catch(() => absolutePath);
  if (store.secretFileValuesLost(target)) return true;
  const markers = secretMarkers(saving);
  if (!groups.length && !markers.size) return false;
  const stats = await stat(target).catch(() => null);
  if (!stats?.isFile()) return false;
  if (stats.size > SAVE_CHECK_MAX_BYTES) return true;
  const text = await readFile(target, 'utf8').catch(() => null);
  if (text === null) return true;
  const kept = secretMarkers(text);
  for (const [marker, count] of markers)
    if (count > (kept.get(marker) ?? 0)) return true;
  return groups.length > 0 && new SecretDetector(groups).holds(text);
}

function secretMarkers(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [marker] of text.matchAll(SECRET_MARKER))
    counts.set(marker, (counts.get(marker) ?? 0) + 1);
  return counts;
}

export async function redactSecretView(text: string): Promise<string> {
  return (await secretSafeView({ kind: 'text', text, cut: false })).text;
}

export function patchSides(patch: string): { old: string; new: string } {
  const old: string[] = [];
  const next: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      old.push('');
      next.push('');
      continue;
    }
    if (line.startsWith('diff --git ')) inHunk = false;
    if (!inHunk) continue;
    if (line.startsWith(' ')) {
      old.push(line.slice(1));
      next.push(line.slice(1));
    } else if (line.startsWith('-')) old.push(line.slice(1));
    else if (line.startsWith('+')) next.push(line.slice(1));
  }
  return { old: old.join('\n'), new: next.join('\n') };
}
