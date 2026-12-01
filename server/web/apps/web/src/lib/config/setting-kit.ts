// ---------------------------------------------------------------------------
// The setting kit (CAN-8099): the declaration types, parsers and builders the
// environment schema (`env-schema.ts`) and the hosted settings entry
// (`src/hosted/registry.env.ts`) both use. Generic over the group key, so
// each declares settings in its own groups.
//
// Pure data and zod only: the esbuild boot bundle and the reference
// generator load it outside Next.
// ---------------------------------------------------------------------------

import { z } from 'zod';

/** A deployment profile. Unset `CANOPY_WEB_PROFILE` means `hosted`. */
export const PROFILES = ['hosted', 'selfhost'] as const;
export type Profile = (typeof PROFILES)[number];

export type HostedRequirement = 'required' | 'optional';
/** `hosted-only`: an integration with our hosted services; self-host leaves it unset. */
export type SelfhostRequirement = 'required' | 'optional' | 'hosted-only';

/**
 * `config`: operator configuration. `runtime`: set by Node, Next or the
 * platform. `e2e`: the hermetic test harness. `build`: read when the image is
 * built, not when it runs. Only `config` and `build` entries are documented.
 */
export type SettingKind = 'config' | 'runtime' | 'e2e' | 'build';

/**
 * Something other than this app's source reads the setting (the Datadog
 * tracer, the shared logger package, Helm templates, dev tooling). The census
 * cannot see those reads, so it does not require one in `apps/web`.
 */
export type SettingConsumer =
  | 'apm-tracer'
  | 'backend-logging'
  | 'helm'
  | 'dev-tooling'
  | 'next';

export interface SettingDefinition<G extends string> {
  readonly group: G;
  readonly description: string;
  /** Never printed: not its value, not its default. */
  readonly secret: boolean;
  /** The Docker entrypoint can load it from a mounted secret file. */
  readonly secretFile: boolean;
  /** Validates a set, non-empty value (after trimming). */
  readonly parse: z.ZodType;
  readonly default?:
    | string
    | { readonly hosted?: string; readonly selfhost?: string };
  readonly profiles: {
    readonly hosted: HostedRequirement;
    readonly selfhost: SelfhostRequirement;
  };
  readonly kind: SettingKind;
  readonly consumer?: SettingConsumer;
  /** Declared ahead of its first reader, which a sibling ticket owns. */
  readonly reserved?: boolean;
}

/** A family of settings whose names follow a pattern. */
export interface SettingPatternDefinition<G extends string> extends Omit<
  SettingDefinition<G>,
  'profiles'
> {
  readonly pattern: RegExp;
  /** How the reference writes the name, e.g. `SECRET_ENCRYPTION_KEY_V<n>`. */
  readonly display: string;
  readonly profiles: {
    readonly hosted: HostedRequirement;
    readonly selfhost: SelfhostRequirement;
  };
}

type SettingOptions<G extends string> = Partial<
  Omit<SettingDefinition<G>, 'group' | 'description'>
>;

export const OPTIONAL = { hosted: 'optional', selfhost: 'optional' } as const;
export const HOSTED_ONLY = {
  hosted: 'optional',
  selfhost: 'hosted-only',
} as const;
export const REQUIRED_BOTH = {
  hosted: 'required',
  selfhost: 'required',
} as const;
export const REQUIRED_HOSTED = {
  hosted: 'required',
  selfhost: 'optional',
} as const;
export const REQUIRED_HOSTED_ONLY = {
  hosted: 'required',
  selfhost: 'hosted-only',
} as const;

export const text = z.string().min(1);
export const absoluteHttpUrl = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'must be an absolute http(s) URL');
const integer = z.string().regex(/^-?\d+$/, 'must be an integer');
const numeric = z
  .string()
  .refine((value) => Number.isFinite(Number(value)), 'must be a number');
const boolean = z
  .string()
  .regex(
    /^(?:1|0|true|false|yes|no|on|off)$/i,
    'must be one of 1, 0, true, false, yes, no, on, off',
  );

export function oneOf(values: readonly string[]): z.ZodType {
  return z
    .string()
    .refine(
      (value) => values.includes(value),
      `must be one of ${values.join(', ')}`,
    );
}

export function integerBetween(min: number, max: number): z.ZodType {
  return z.string().refine((value) => {
    if (!/^\d+$/.test(value)) return false;
    const parsed = Number(value);
    return parsed >= min && parsed <= max;
  }, `must be an integer from ${min} to ${max}`);
}

/** The declaration builders, bound to one module's group keys. */
export function settingBuilders<G extends string>() {
  function setting(
    group: G,
    description: string,
    options: SettingOptions<G> = {},
  ): SettingDefinition<G> {
    return {
      group,
      description,
      secret: false,
      secretFile: false,
      parse: text,
      profiles: OPTIONAL,
      kind: 'config',
      ...options,
    };
  }

  function secret(
    group: G,
    description: string,
    options: SettingOptions<G> = {},
  ): SettingDefinition<G> {
    return setting(group, description, { secret: true, ...options });
  }

  function flagSetting(
    group: G,
    description: string,
    options: SettingOptions<G> = {},
  ): SettingDefinition<G> {
    return setting(group, description, { parse: boolean, ...options });
  }

  function intSetting(
    group: G,
    description: string,
    options: SettingOptions<G> = {},
  ): SettingDefinition<G> {
    return setting(group, description, { parse: integer, ...options });
  }

  function numSetting(
    group: G,
    description: string,
    options: SettingOptions<G> = {},
  ): SettingDefinition<G> {
    return setting(group, description, { parse: numeric, ...options });
  }

  return { setting, secret, flagSetting, intSetting, numSetting };
}
