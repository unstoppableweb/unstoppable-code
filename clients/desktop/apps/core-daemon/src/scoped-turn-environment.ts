import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CLAUDE_WORKER_ROUTED_MODEL_ENV } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import { CLAUDE_PROVIDER_ENV } from '@canopy/core-runtime/user-environment';
import {
  proxiesWithoutSignIn,
  proxiesWithoutSignInOf,
  withOwnNetwork,
} from './agent-turn-environment';
import { agentHostEnvironment } from './execution-hosts';

export function scopedTurnEnvironment(
  own: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
  alsoKept: readonly string[],
): Record<string, string> | undefined {
  const short = agentHostEnvironment(own, os);
  if (!short.ok) return undefined;
  const network = withOwnNetwork(own, undefined);
  const kept = {
    ...Object.fromEntries(Object.entries(short.env)),
    ...network,
    ...proxiesWithoutSignIn(network),
  };
  for (const name of alsoKept) {
    const value = own[name];
    if (value) kept[name] = value;
  }
  return kept;
}

const NEEDED_BY_CLAUDE: ReadonlySet<string> = new Set([
  'SHELL',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'NODE_USE_SYSTEM_CA',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_MODEL',
  ...CLAUDE_WORKER_ROUTED_MODEL_ENV,
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

const KEYS_NO_CLOUD_PAYS_WITH: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

const CLOUDS: readonly {
  readonly turnedOnBy: readonly string[];
  readonly names: RegExp;
}[] = [
  {
    turnedOnBy: [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    ],
    names:
      /^(?:AWS_\w+|BEDROCK_\w+|ANTHROPIC_(?:AWS|BEDROCK)_\w+|ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION|CLAUDE_CODE_SKIP_(?:BEDROCK|MANTLE|ANTHROPIC_AWS)_AUTH)$/,
  },
  {
    turnedOnBy: [
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    ],
    names:
      /^(?:VERTEX_\w+|CLOUD_ML_\w+|GOOGLE_CLOUD_\w+|ANTHROPIC_(?:VERTEX|GOOGLE_CLOUD)_\w+|GOOGLE_APPLICATION_CREDENTIALS|GCLOUD_PROJECT|CLOUDSDK_CONFIG|CLAUDE_CODE_SKIP_(?:VERTEX|ANTHROPIC_GOOGLE_CLOUD)_AUTH)$/,
  },
  {
    turnedOnBy: ['CLAUDE_CODE_USE_FOUNDRY'],
    names:
      /^(?:AZURE_\w+|ANTHROPIC_FOUNDRY_\w+|CLAUDE_CODE_SKIP_FOUNDRY_AUTH)$/,
  },
];

export function scopedClaudeSettingsEnvironment(
  lowestFirst: readonly Readonly<Record<string, string>>[],
  {
    os,
    paysItself,
  }: {
    readonly os: PlatformOperatingSystem | null;
    readonly paysItself: boolean;
  },
): Record<string, string> {
  const nameOf = (name: string): string =>
    os === 'win32' ? name.toUpperCase() : name;
  const used = new Map(
    lowestFirst.flatMap((each) =>
      Object.entries(each).map(([name, value]): [string, string] => [
        nameOf(name),
        value,
      ]),
    ),
  );
  const isOn = (name: string): boolean =>
    /^(?:1|true|yes|on)$/i.test(used.get(name)?.trim() ?? '');
  const paying = paysItself
    ? CLOUDS.filter(({ turnedOnBy }) => turnedOnBy.some(isOn))
    : [];
  const isNeeded = (given: string): boolean => {
    const name = nameOf(given);
    const alone = { [name]: 'set' };
    const short = agentHostEnvironment(alone, os ?? 'linux');
    return (
      NEEDED_BY_CLAUDE.has(name) ||
      (short.ok && short.env[name] !== undefined) ||
      withOwnNetwork(alone, undefined)[name] !== undefined ||
      (CLAUDE_PROVIDER_ENV.has(name) &&
        !(paying.length > 0 && KEYS_NO_CLOUD_PAYS_WITH.has(name))) ||
      paying.some(({ names }) => names.test(name))
    );
  };
  const blank = lowestFirst
    .flatMap((each) => Object.keys(each))
    .filter((name) => !isNeeded(name));
  return {
    ...Object.fromEntries(blank.map((name): [string, string] => [name, ''])),
    ...proxiesWithoutSignInOf(lowestFirst),
  };
}
