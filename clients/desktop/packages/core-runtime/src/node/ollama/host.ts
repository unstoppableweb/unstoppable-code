import { delimiter } from 'node:path';
import type {
  CoreOllamaConnectionTestResult,
  CoreOllamaDiscovery,
  CoreOllamaInstallProgress,
  CoreOllamaInstallationStatus,
  CoreOllamaModelEntry,
  CoreOllamaPullProgress,
  CoreOllamaState,
} from '@canopy/protocol/canopy-core';
import type {
  OllamaRecordedProcess,
  OllamaRuntimeRecord,
} from './runtime-record';

export type OllamaState = CoreOllamaState;
export type OllamaModelEntry = CoreOllamaModelEntry;
export type OllamaInstallationStatus = CoreOllamaInstallationStatus;
export type OllamaPullProgress = CoreOllamaPullProgress;
export type OllamaInstallProgress = CoreOllamaInstallProgress;
export type OllamaConnectionTestResult = CoreOllamaConnectionTestResult;
export type OllamaConnectionMode = OllamaState['mode'];
export type OllamaInstallationSource = OllamaInstallationStatus['source'];
export type OllamaModelDetails = NonNullable<OllamaModelEntry['details']>;

export interface OllamaConnectionTestOptions {
  background?: boolean;
  includeInstalledModels?: boolean;
}

export interface OllamaConfigurationUpdate {
  mode: OllamaConnectionMode;
  port: number;
}

export interface OllamaPreferences {
  mode: OllamaConnectionMode;
  port: number;
  executablePath: string;
}

export type OllamaConnectionFailureReason =
  | 'timeout'
  | 'cancelled'
  | 'network'
  | 'authentication'
  | 'runtime_unavailable'
  | 'storage'
  | 'other';

export interface OllamaServiceBrand {
  readonly id: string;
  readonly displayName: string;
  readonly environmentPrefixes: readonly string[];
}

export interface OllamaProcessControl {
  startIdentity(pid: number): Promise<string | null>;
  end(recorded: OllamaRecordedProcess): Promise<boolean>;
  killTree(pid: number): Promise<void>;
}

export interface OllamaServiceHost {
  readonly processes: OllamaProcessControl;
  readonly runtimeRecord: OllamaRuntimeRecord;
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  readPreferences(): Promise<OllamaPreferences>;
  writeConfiguration(update: Partial<OllamaPreferences>): Promise<void>;
  environment(): Readonly<Record<string, string | undefined>>;
  discoveryEnvironment(): Readonly<Record<string, string | undefined>>;
  childEnvironment(): Readonly<Record<string, string | undefined>>;
  reservedPort(): number | null;
  callSignal?(): AbortSignal | undefined;
  modelCacheFilePath(): string;
  managedProcess(fact: {
    port: number;
    pid: number | null;
    running: boolean;
  }): void;
  observeConnection(options: {
    fingerprint: string | null;
    via: 'read' | 'in_app';
    baselineOnly?: boolean;
  }): void;
  recordConnectionFailure(reason: OllamaConnectionFailureReason): void;
  logWarn(message: string, details?: Record<string, unknown>): void;
}

const FORWARDED_OLLAMA_SETTING =
  /^(?:OLLAMA_[A-Z0-9_]+|(?:HTTPS?|ALL|NO)_PROXY|(?:https?|all|no)_proxy|(?:CUDA|HIP|ROCR)_VISIBLE_DEVICES|GPU_DEVICE_ORDINAL|HSA_OVERRIDE_GFX_VERSION|SSL_CERT_(?:FILE|DIR))$/;
const DENIED_FORWARDED_OLLAMA_SETTINGS = new Set(['OLLAMA_RUNNERS_DIR']);

export function setEnvironmentValue(
  env: Record<string, string | undefined>,
  name: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  if (platform === 'win32') {
    const canonical = name.toUpperCase();
    for (const key of Object.keys(env))
      if (key !== name && key.toUpperCase() === canonical) delete env[key];
  }
  env[name] = value;
}

export function environmentValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env[name] !== undefined || platform !== 'win32') return env[name];
  const canonical = name.toUpperCase();
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && key.toUpperCase() === canonical) return value;
  return undefined;
}

export function ollamaChildEnvironment(
  own: Readonly<Record<string, string | undefined>>,
  forwarded: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...own };
  for (const [name, value] of Object.entries(
    forwardedOllamaSettings(forwarded, platform),
  ))
    setEnvironmentValue(env, name, value, platform);
  return env;
}

export function forwardedOllamaSettings(
  forwarded: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform,
): Record<string, string> {
  const chosen = new Map<string, string>();
  for (const [key, value] of Object.entries(forwarded ?? {})) {
    const name = platform === 'win32' ? key.toUpperCase() : key;
    if (
      !FORWARDED_OLLAMA_SETTING.test(name) ||
      DENIED_FORWARDED_OLLAMA_SETTINGS.has(name)
    )
      continue;
    if (!chosen.has(name) || key === name) chosen.set(name, value);
  }
  return Object.fromEntries(chosen);
}

export function withOllamaHost(
  env: Readonly<Record<string, string | undefined>>,
  port: number,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  const next = { ...env };
  setEnvironmentValue(
    next,
    'OLLAMA_HOST',
    `127.0.0.1:${String(port)}`,
    platform,
  );
  return next;
}

export function ollamaDiscoveryEnvironment(
  own: Readonly<Record<string, string | undefined>>,
  discovery: CoreOllamaDiscovery | undefined,
  platform: NodeJS.Platform,
  brandPrefix: string | undefined,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...own };
  if (!discovery) return env;
  const fold = (entry: string): string =>
    platform === 'win32' ? entry.toLowerCase() : entry;
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const entry of [
    ...discovery.searchPath.split(delimiter),
    ...(environmentValue(own, 'PATH', platform) ?? '').split(delimiter),
  ]) {
    if (entry.length === 0 || seen.has(fold(entry))) continue;
    seen.add(fold(entry));
    entries.push(entry);
  }
  setEnvironmentValue(env, 'PATH', entries.join(delimiter), platform);
  if (discovery.executable)
    setEnvironmentValue(
      env,
      'OLLAMA_EXECUTABLE',
      discovery.executable,
      platform,
    );
  if (discovery.binaryPath && brandPrefix)
    setEnvironmentValue(
      env,
      `${brandPrefix}_OLLAMA_BINARY_PATH`,
      discovery.binaryPath,
      platform,
    );
  return env;
}

export interface OllamaBroadcastHandlers {
  status?: (state: OllamaState) => void;
  pullProgress?: (progress: OllamaPullProgress) => void;
  installProgress?: (progress: OllamaInstallProgress) => void;
  modelRegistryUpdated?: () => void;
}
