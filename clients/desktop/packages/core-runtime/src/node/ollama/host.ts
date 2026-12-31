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

// ---------------------------------------------------------------------------
// What the Ollama service needs from the process that runs it (CAN-9909 P1).
//
// The core daemon is the one host. It supplies the three Ollama preferences
// through its own preferences document, the child environment main forwarded
// with the call (`_execution`), the model cache path under its data root,
// and sinks for the analytics and managed-process facts it streams to main.
// ---------------------------------------------------------------------------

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
  /** Recovery checks must not record provider setup attempts or connections. */
  background?: boolean;
  /** For background probes, also read the server's current installed models. */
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
  /** The build brand's id, for temporary folder names. */
  readonly id: string;
  /** The product name the service's messages use. */
  readonly displayName: string;
  /** `<prefix>_OLLAMA_BINARY_PATH` names an executable, first prefix first. */
  readonly environmentPrefixes: readonly string[];
}

export interface OllamaServiceHost {
  /** The host's Node.js platform name. */
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  readPreferences(): Promise<OllamaPreferences>;
  writeConfiguration(update: Partial<OllamaPreferences>): Promise<void>;
  /**
   * The host's own process environment: the install-location search, the
   * `--version` validation and the base of `ollama serve`'s environment.
   */
  environment(): Readonly<Record<string, string | undefined>>;
  /**
   * The executable search's `PATH`, `OLLAMA_EXECUTABLE` and
   * `<prefix>_OLLAMA_BINARY_PATH`: the host's own environment, with the
   * call's trusted `discovery` (Electron main's own login-shell PATH and
   * overrides, read per call from main's process) added. Saved user
   * environment settings (`_execution`) never choose the executable.
   */
  discoveryEnvironment(): Readonly<Record<string, string | undefined>>;
  /**
   * The environment `ollama serve` runs with: the host's own, plus only the
   * Ollama settings (OLLAMA_*, proxy, GPU selection) from the call's
   * forwarded environment. Read at the point of use; never kept.
   */
  childEnvironment(): Readonly<Record<string, string | undefined>>;
  /**
   * The managed port the calling Electron main reserved in its Remote Control
   * deny registry before it sent this call (CAN-7679), or null. A managed
   * server starts only on exactly this port.
   */
  reservedPort(): number | null;
  /**
   * The calling operation's abort signal, if any. A start-capable call whose
   * caller went away starts nothing.
   */
  callSignal?(): AbortSignal | undefined;
  /** `<data>/ollama-model-cache.json`. */
  modelCacheFilePath(): string;
  /** The managed server's loopback port and process, for main's deny registry. */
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

/**
 * Forwarded (saved user) settings `ollama serve` may take: Ollama's own
 * settings, the proxy settings, the CA trust settings (SSL_CERT_FILE /
 * SSL_CERT_DIR, data, not code) and GPU selection. Nothing that picks code to
 * load or run passes: PATH, DYLD_*, LD_PRELOAD, LD_LIBRARY_PATH,
 * NODE_OPTIONS and OLLAMA_RUNNERS_DIR stay the host's. On Windows, where
 * environment names are case-insensitive, names are tested in upper case.
 */
const FORWARDED_OLLAMA_SETTING =
  /^(?:OLLAMA_[A-Z0-9_]+|(?:HTTPS?|ALL|NO)_PROXY|(?:https?|all|no)_proxy|(?:CUDA|HIP|ROCR)_VISIBLE_DEVICES|GPU_DEVICE_ORDINAL|HSA_OVERRIDE_GFX_VERSION|SSL_CERT_(?:FILE|DIR))$/;
const DENIED_FORWARDED_OLLAMA_SETTINGS = new Set(['OLLAMA_RUNNERS_DIR']);

/**
 * Sets `name` in `env`. On Windows every other spelling of the name is
 * removed first, so the child sees exactly one value whatever case the
 * sources used.
 */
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

/** The value of `name` in `env`, any spelling on Windows. */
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
  // On Windows, one value per upper-case name: the exact upper-case
  // spelling wins, otherwise the first in order. Never dropped, so a
  // NO_PROXY spelled `No_Proxy` still keeps loopback off the proxy.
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
  for (const [name, value] of chosen)
    setEnvironmentValue(env, name, value, platform);
  return env;
}

/**
 * `ollama serve`'s environment with OLLAMA_HOST set last to the reserved
 * loopback port; on Windows no other spelling of it survives to bind another
 * address (CAN-7679).
 */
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

/**
 * The executable search's environment (Run 6 R6-A): `own`, with main's
 * login-shell search path ahead of the own PATH (deduplicated, first wins)
 * and main's overrides in place of the own ones. Without `discovery`, `own`.
 */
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
