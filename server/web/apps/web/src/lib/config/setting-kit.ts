import { z } from 'zod';

export const PROFILES = ['hosted', 'selfhost'] as const;
export type Profile = (typeof PROFILES)[number];

export type HostedRequirement = 'required' | 'optional';
export type SelfhostRequirement = 'required' | 'optional' | 'hosted-only';

export type SettingKind = 'config' | 'runtime' | 'e2e' | 'build';

export type SettingConsumer =
  | 'apm-tracer'
  | 'backend-logging'
  | 'helm'
  | 'dev-tooling'
  | 'next';

export interface SettingDefinition<G extends string> {
  readonly group: G;
  readonly description: string;
  readonly secret: boolean;
  readonly secretFile: boolean;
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
  readonly reserved?: boolean;
}

export interface SettingPatternDefinition<G extends string> extends Omit<
  SettingDefinition<G>,
  'profiles'
> {
  readonly pattern: RegExp;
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
