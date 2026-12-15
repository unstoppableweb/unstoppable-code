/**
 * Canonical thinking levels shared by every host and UI surface.
 *
 * Model-aware controls preserve a declared `low` tier. Legacy UI helpers
 * retain the Low-to-Medium alias for hosts without canonical capabilities.
 * Legacy persisted `auto` values migrate to `high`.
 */
export const THINKING_LEVELS = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

// Defaults, workflows, delegation and gateways use the ordinary effort ladder.
export type StandardThinkingLevel = (typeof THINKING_LEVELS)[number];
export const CHAT_THINKING_LEVELS = [...THINKING_LEVELS, 'persistent'] as const;
export type ThinkingLevel = (typeof CHAT_THINKING_LEVELS)[number];
export type ThinkingUiLevel = Exclude<StandardThinkingLevel, 'low'>;
/** UI state for a concrete override or the model/provider default. */
export type ThinkingSetting = 'default' | ThinkingLevel;
export type ThinkingUiSetting = 'default' | ThinkingUiLevel;
/** Wire update: `null` clears a sticky override; omission preserves it. */
export type ThinkingUpdate = ThinkingLevel | null;

export const THINKING_UI_LEVELS: readonly ThinkingUiLevel[] = [
  'off',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

export const THINKING_LEVEL_LABELS: Readonly<Record<ThinkingUiLevel, string>> =
  {
    off: 'None',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
    max: 'Max',
    ultra: 'Ultra',
  };

export function isChatThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'persistent' || isThinkingLevel(value);
}

export function isThinkingLevel(
  value: unknown,
): value is StandardThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}

/**
 * The concrete thinking levels Core accepts. `null` is the separate reset
 * operation and omission means preserve, so neither is a capability value.
 */
export type CoreThinkingLevel = Exclude<StandardThinkingLevel, 'ultra'>;

const CORE_THINKING_LEVELS: readonly CoreThinkingLevel[] =
  THINKING_LEVELS.filter(
    (level): level is CoreThinkingLevel => level !== 'ultra',
  );

export function isCoreThinkingLevel(
  value: unknown,
): value is CoreThinkingLevel {
  return CORE_THINKING_LEVELS.some((level) => level === value);
}

export function isThinkingSetting(value: unknown): value is ThinkingSetting {
  return value === 'default' || isThinkingLevel(value);
}

export function encodeThinkingSetting(
  setting: ThinkingSetting,
): ThinkingUpdate {
  return setting === 'default' ? null : setting;
}

export function normalizePersistedThinkingLevel<T extends ThinkingLevel>(
  value: unknown,
  fallback: T,
): T | StandardThinkingLevel {
  if (typeof value !== 'string') return fallback;
  if (value === 'auto') return 'high';
  return isThinkingLevel(value) ? value : fallback;
}

export function normalizePersistedChatThinkingLevel(
  value: unknown,
  fallback: ThinkingLevel,
): ThinkingLevel {
  return value === 'persistent'
    ? value
    : normalizePersistedThinkingLevel(value, fallback);
}

export function normalizeThinkingForUi(level: ThinkingLevel): ThinkingUiLevel {
  if (level === 'low') return 'medium';
  if (level === 'persistent') return 'high';
  return level;
}

/** Permanent cycle fallback for legacy hosts without model capability data. */
export function providerFallbackThinkingLevels(
  providerHint: string | undefined,
): readonly ThinkingLevel[] {
  if (
    providerHint === 'unknown' ||
    providerHint === 'cursor' ||
    providerHint === 'copilot' ||
    providerHint === 'opencode'
  )
    return [];
  return providerHint === 'codex'
    ? ['off', 'medium', 'high', 'xhigh']
    : ['off', 'medium', 'high', 'xhigh', 'max'];
}

export function clampThinkingLevel(
  level: ThinkingLevel,
  supported: readonly ThinkingLevel[],
): StandardThinkingLevel {
  if (supported.length === 0) return 'off';
  const ui = normalizeThinkingForUi(level);
  if (supported.includes(ui)) return ui;
  for (let i = THINKING_LEVELS.indexOf(ui); i >= 0; i -= 1) {
    const candidate = THINKING_LEVELS[i];
    if (
      candidate !== undefined &&
      candidate !== 'low' &&
      supported.includes(candidate)
    ) {
      return candidate;
    }
  }
  const first = supported.find(
    (entry) => entry !== 'low' && entry !== 'persistent',
  );
  return first ?? 'off';
}

/**
 * Wire-level clamp: always returns a member of the model's DECLARED set (or
 * `off` for an empty set, which callers treat as "omit the override").
 *
 * {@link clampThinkingLevel} is a UI clamp — it never returns `low` (which
 * displays as Medium), so for a set whose only member is `low` it falls back
 * to `off`, a level the host never declared. Payload builders must use this
 * variant instead. An exactly declared level passes through unchanged, so a
 * Low the composer showed runs at Low. Off on a model without Off runs the
 * weakest declared level, so the least thinking never becomes more than the
 * model's least. Otherwise it reuses the UI clamp over the declared levels in
 * their own order (never the order a model lists them in), and when that
 * result is not in the declared set it returns the weakest declared level —
 * preserving `low` when it is the only declared option.
 *
 * Pinned to fixtures/thinking-effort-clamp-cases.json, a copy of Agentic
 * Core's table for its own clamp (CAN-6855).
 */
export function clampThinkingLevelToDeclared<T extends ThinkingLevel>(
  level: T,
  declared: readonly ThinkingLevel[],
): T | StandardThinkingLevel {
  if (declared.includes(level)) return level;
  const ordered = THINKING_LEVELS.filter((candidate) =>
    declared.includes(candidate),
  );
  if (level === 'off' && ordered[0] !== undefined) return ordered[0];
  const clamped = clampThinkingLevel(level, ordered);
  if (declared.includes(clamped)) return clamped;
  // The UI clamp only leaves the set via its terminal `off` fallback, which is
  // reachable exactly when the declared set has no non-`low` member.
  const weakest = THINKING_LEVELS.find((candidate) =>
    declared.includes(candidate),
  );
  return weakest ?? 'off';
}

export function advanceThinkingLevel(
  level: ThinkingLevel,
  supported: readonly ThinkingLevel[],
): ThinkingLevel {
  const cycle = supported.filter(
    (entry): entry is ThinkingUiLevel =>
      entry !== 'low' && entry !== 'persistent',
  );
  if (cycle.length === 0) return 'off';
  const current = clampThinkingLevel(level, cycle);
  const index = cycle.indexOf(normalizeThinkingForUi(current));
  return cycle[(index + 1) % cycle.length] ?? 'off';
}

export function thinkingDotCount(
  level: ThinkingLevel,
  supported: readonly ThinkingLevel[],
  providerHint: string | undefined,
): 0 | 1 | 2 | 3 {
  const clamped = clampThinkingLevel(level, supported);
  if (providerHint === 'codex') {
    return clamped === 'medium'
      ? 1
      : clamped === 'high'
        ? 2
        : clamped === 'off' || clamped === 'low'
          ? 0
          : 3;
  }
  return clamped === 'high'
    ? 1
    : clamped === 'xhigh'
      ? 2
      : clamped === 'max' || clamped === 'ultra'
        ? 3
        : 0;
}

/**
 * Model-aware clamp used by desktop: preserve every declared canonical tier,
 * including Low. An unsupported Low retains the legacy Medium fallback.
 * Legacy UI-only clamps above intentionally keep their existing semantics.
 */
export function clampModelThinkingLevel<T extends ThinkingLevel>(
  level: T,
  supported: readonly ThinkingLevel[],
): T | StandardThinkingLevel {
  if (supported.includes(level)) {
    return level;
  }
  // When a model omits Low, preserve the legacy Medium alias before finding
  // a supported fallback instead of falling straight through to Off.
  const requested = normalizeThinkingForUi(level);
  if (supported.includes(requested)) {
    return requested;
  }
  // THINKING_LEVELS is ordered ascending with 'off' first; walk down from the
  // requested level to the highest supported level below it.
  for (let i = THINKING_LEVELS.indexOf(requested) - 1; i >= 1; i--) {
    const candidate = THINKING_LEVELS[i];
    if (candidate && supported.includes(candidate)) {
      return candidate;
    }
  }
  return (
    THINKING_LEVELS.find((candidate) => supported.includes(candidate)) ?? 'off'
  );
}
