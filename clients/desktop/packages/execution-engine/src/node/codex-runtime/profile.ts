import { createHash } from 'node:crypto';
import { codexProfileDigest } from './profile-digest-key';

export type CodexSpawnEnvironmentPolicy = 'inherit' | 'restricted' | 'agent';

export interface CodexSpawnProfileRequest {
  environmentPolicy?: CodexSpawnEnvironmentPolicy;
  commandDirectories?: readonly string[];
  binaryVersion?: string;
  environment?: Record<string, string>;
  logicalWorkspaceEnvironmentId?: string;
  secretVersionFingerprint?: string;
  signedInAccount?: string;
  commandSecrets?: {
    readonly signal: AbortSignal;
    readonly read: () => Readonly<Record<string, string>>;
  };
  mockProviderId?: string;
  experimentalSwitches?: Record<string, boolean | number | string>;
  configArgs?: string[];
  includeCanopySecrets?: boolean;
  threadOnlyProviderBaseUrl?: boolean;
}

export interface CodexResolvedSpawnProfile {
  environmentPolicy: CodexSpawnEnvironmentPolicy;
  commandLifetime?: AbortSignal;
  id: string;
  label: string;
  environment: Record<string, string>;
  configArgs: string[];
  includeCanopySecrets: boolean;
  oneAccount: boolean;
}

function stableRecord(
  value: Record<string, boolean | number | string> | undefined,
): Record<string, boolean | number | string> {
  return Object.fromEntries(
    Object.entries(value ?? {}).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

const FORBIDDEN_CODEX_SPAWN_ENVIRONMENT_KEYS = new Set([
  'HOME',
  'CODEX_HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
]);

export function isForbiddenCodexSpawnEnvironmentKey(key: string): boolean {
  return FORBIDDEN_CODEX_SPAWN_ENVIRONMENT_KEYS.has(key.toUpperCase());
}

export function sanitizeCodexSpawnEnvironment(
  environment: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => !isForbiddenCodexSpawnEnvironmentKey(key),
    ),
  );
}

const RESTRICTED_RUNTIME_ENVIRONMENT_KEYS = new Set([
  ...Array.from(FORBIDDEN_CODEX_SPAWN_ENVIRONMENT_KEYS),
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SYSTEMROOT',
  'WINDIR',
]);

function hostHomeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && isForbiddenCodexSpawnEnvironmentKey(entry[0]),
    ),
  );
}

function restrictedEnvironment(
  overrides: Record<string, string>,
): Record<string, string> {
  for (const key of Object.keys(overrides)) {
    if (
      !RESTRICTED_RUNTIME_ENVIRONMENT_KEYS.has(key.toUpperCase()) ||
      key.toUpperCase() === 'SYSTEMROOT' ||
      key.toUpperCase() === 'WINDIR'
    ) {
      throw new Error(
        `${key} is not allowed in a restricted Codex runtime environment`,
      );
    }
  }
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          RESTRICTED_RUNTIME_ENVIRONMENT_KEYS.has(entry[0].toUpperCase()),
      ),
    ),
    ...overrides,
    PATH: '',
  };
}

export function resolveCodexSpawnProfile(
  request: CodexSpawnProfileRequest = {},
): CodexResolvedSpawnProfile {
  for (const key of Object.keys(request.environment ?? {})) {
    if (isForbiddenCodexSpawnEnvironmentKey(key)) {
      throw new Error(
        `${key} cannot be overridden by a Codex runtime spawn profile`,
      );
    }
  }
  const environmentPolicy = request.environmentPolicy ?? 'inherit';
  if (
    environmentPolicy !== 'inherit' &&
    environmentPolicy !== 'restricted' &&
    environmentPolicy !== 'agent'
  ) {
    throw new Error('Unsupported Codex runtime environment policy');
  }
  if (
    environmentPolicy !== 'inherit' &&
    request.includeCanopySecrets === true
  ) {
    throw new Error('Restricted Codex workers cannot inherit managed secrets');
  }
  const commands = request.commandSecrets;
  commands?.signal.throwIfAborted();
  if (
    commands &&
    (environmentPolicy !== 'agent' || !request.secretVersionFingerprint)
  )
    throw new Error('Saved secrets need a private chat worker.');
  const includeCanopySecrets =
    environmentPolicy === 'inherit' && request.includeCanopySecrets !== false;
  const environment = Object.fromEntries(
    Object.entries(
      environmentPolicy === 'restricted'
        ? restrictedEnvironment(request.environment ?? {})
        : environmentPolicy === 'agent'
          ? {
              ...hostHomeEnvironment(),
              ...request.environment,
              ...commands?.read(),
            }
          : (request.environment ?? {}),
    ).sort(([left], [right]) => left.localeCompare(right)),
  );
  const environmentDigest = codexProfileDigest(JSON.stringify(environment));
  const identity = {
    ...(environmentPolicy !== 'inherit' ? { environmentPolicy } : {}),
    ...(commands && { privateCommands: true }),
    binaryVersion: request.binaryVersion ?? 'bundled',
    logicalWorkspaceEnvironmentId:
      request.logicalWorkspaceEnvironmentId ?? 'default',
    environmentDigest,
    secretVersionFingerprint: request.secretVersionFingerprint ?? 'none',
    ...(request.signedInAccount !== undefined && {
      signedInAccount: request.signedInAccount,
    }),
    mockProviderId: request.mockProviderId ?? 'none',
    experimentalSwitches: stableRecord(request.experimentalSwitches),
    configArgsDigest: createHash('sha256')
      .update(JSON.stringify(request.configArgs ?? []))
      .digest('hex'),
    includeCanopySecrets,
  };
  const id = createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('hex');

  return {
    id,
    ...(commands && { commandLifetime: commands.signal }),
    environmentPolicy,
    label: `Codex profile ${id.slice(0, 8)}`,
    environment,
    configArgs: [...(request.configArgs ?? [])],
    includeCanopySecrets,
    oneAccount: request.signedInAccount !== undefined,
  };
}
