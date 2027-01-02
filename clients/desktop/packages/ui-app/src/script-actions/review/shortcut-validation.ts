import type { ScriptAction } from '@canopy/protocol/script-actions';
import { SCRIPT_ACTION_RESERVED_SHORTCUTS } from '@canopy/protocol/script-actions/reserved-shortcuts';
import {
  normalizeAccelerator,
  parseAccelerator,
  validateGlobalShortcut,
  acceleratorSignature,
  type ShortcutPlatform,
} from '@canopy/protocol/shortcuts';

export interface ReservedScriptShortcut {
  readonly accelerator: string;
  readonly title: string;
}

export type ScriptShortcutValidation =
  | { readonly ok: true; readonly accelerator: string }
  | { readonly ok: false; readonly message: string };

export interface ValidateScriptShortcutOptions {
  readonly accelerator: string;
  readonly actionId: string;
  readonly actions: readonly ScriptAction[];
  readonly platforms: readonly ShortcutPlatform[];
  readonly reserved?: readonly ReservedScriptShortcut[];
}

const PRIMARY_MODIFIERS: ReadonlySet<string> = new Set([
  'CommandOrControl',
  'Command',
  'Control',
  'Alt',
]);

export const SHORTCUT_NEEDS_MODIFIER_MESSAGE = 'Add Command, Control or Alt';
export const SHORTCUT_SYSTEM_RESERVED_MESSAGE =
  'Reserved by your system. Choose another shortcut';
export const SHORTCUT_INVALID_MESSAGE = 'Choose another shortcut';

export function scriptShortcutSignature(
  accelerator: string,
  platform: ShortcutPlatform,
): string | null {
  return acceleratorSignature(accelerator, platform);
}

function sameChord(
  left: string,
  right: string,
  platform: ShortcutPlatform,
): boolean {
  const a = scriptShortcutSignature(left, platform);
  return a !== null && a === scriptShortcutSignature(right, platform);
}

function reservedFor(
  platform: ShortcutPlatform,
  extra: readonly ReservedScriptShortcut[],
): ReservedScriptShortcut[] {
  return [
    ...SCRIPT_ACTION_RESERVED_SHORTCUTS.map((binding) => ({
      accelerator: platform === 'darwin' ? binding.darwin : binding.other,
      title: binding.title,
    })),
    ...extra,
  ];
}

export function validateScriptActionShortcut({
  accelerator,
  actionId,
  actions,
  platforms,
  reserved = [],
}: ValidateScriptShortcutOptions): ScriptShortcutValidation {
  const parsed = parseAccelerator(accelerator);
  const normalized = normalizeAccelerator(accelerator);
  if (parsed === null || normalized === null)
    return { ok: false, message: SHORTCUT_INVALID_MESSAGE };
  if (!parsed.modifiers.some((modifier) => PRIMARY_MODIFIERS.has(modifier)))
    return { ok: false, message: SHORTCUT_NEEDS_MODIFIER_MESSAGE };
  for (const platform of platforms) {
    const system = validateGlobalShortcut(normalized, platform);
    if (
      !system.ok &&
      !(system.reason === 'needs-modifier' && parsed.modifiers.includes('Alt'))
    )
      return {
        ok: false,
        message:
          system.reason === 'reserved'
            ? SHORTCUT_SYSTEM_RESERVED_MESSAGE
            : SHORTCUT_INVALID_MESSAGE,
      };
  }
  for (const platform of platforms) {
    const binding = reservedFor(platform, reserved).find((entry) =>
      sameChord(entry.accelerator, normalized, platform),
    );
    if (binding !== undefined)
      return { ok: false, message: `Already used by ${binding.title}` };
    const duplicate = actions.find(
      (action) =>
        action.id !== actionId &&
        action.status === 'approved' &&
        action.unavailableReason === undefined &&
        action.shortcut !== null &&
        sameChord(action.shortcut, normalized, platform),
    );
    if (duplicate !== undefined)
      return { ok: false, message: `Already used by ${duplicate.name}` };
  }
  return { ok: true, accelerator: normalized };
}
