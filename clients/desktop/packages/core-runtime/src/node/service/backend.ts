import type { CanopyRuntimeMode } from '@canopy/protocol/brand';

export type ServiceOs = 'darwin' | 'linux' | 'win32';

export type ServiceJson =
  | string
  | number
  | boolean
  | null
  | readonly ServiceJson[]
  | ServiceJsonObject;

export interface ServiceJsonObject {
  readonly [key: string]: ServiceJson;
}

export interface ServiceReady {
  readonly kind: 'ready';
  readonly home?: string;
  readonly dataHome: string;
  readonly binHome: string;
  readonly definitionFolder: string | null;
}

export type ServicePreflight =
  | ServiceReady
  | { readonly kind: 'unreachable'; readonly detail: string };

export interface ServiceRef {
  readonly name: string;
  readonly label: string;
  readonly folder: string | null;
}

export interface ServiceInstallRecord {
  readonly root: string;
  readonly launcher: string | null;
}

export interface ServiceDaemonRoot {
  readonly dataRoot: string;
  readonly runtimeMode: CanopyRuntimeMode;
}

export interface ServiceRecord extends Partial<ServiceInstallRecord> {
  readonly program?: string;
}

export interface ServiceDefinition {
  readonly description: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly refusalExitCodes: readonly number[];
  readonly unsetEnvironment: readonly string[];
  readonly stateFolder: string | null;
  readonly record: ServiceInstallRecord;
}

export type ServicePhase =
  | 'active'
  | 'starting'
  | 'stopping'
  | 'reloading'
  | 'retrying'
  | 'failed'
  | 'inactive';

export type ServiceStartProblem =
  | { readonly kind: 'cannot_run' }
  | { readonly kind: 'setup' }
  | { readonly kind: 'refused'; readonly exitCode: number };

export interface ServiceState {
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly phase: ServicePhase;
  readonly mayStillRun: boolean;
  readonly retryWaiting: boolean;
  readonly pid: number;
  readonly start: string;
  readonly startProblem: ServiceStartProblem | null;
  readonly lastExit: number | null;
  readonly restarts: number | null;
  readonly activeSince: string | null;
  readonly text: {
    readonly state: string;
    readonly detail: string;
    readonly enablement: string;
    readonly result: string;
  };
  readonly native: ServiceJsonObject;
}

export interface ServiceInstallOutcome {
  readonly changed: boolean;
  readonly start: 'started' | 'restarted' | 'running';
  readonly queuedAfter?: string;
  readonly startRefused?: string;
}

export interface ServiceInstallOptions {
  readonly restart?: boolean;
  readonly staleStart?: string;
  readonly beforeChange: () => Promise<void>;
}

export interface ServiceStartup {
  readonly installLines: readonly string[];
  readonly statusLines: (state: ServiceState | null) => readonly string[];
  readonly native: ServiceJsonObject;
}

export interface ServiceManager {
  preflight(): Promise<ServicePreflight>;
  identify(input: {
    readonly cliName: string;
    readonly build: string;
    readonly ready: ServiceReady;
  }): ServiceRef;
  render(definition: ServiceDefinition): string;
  parse(text: string): ServiceRecord | null;
  parseDaemonRoot(text: string): ServiceDaemonRoot | null;
  readDefinition(ref: ServiceRef): Promise<string | null>;
  status(
    ref: ServiceRef,
    options?: { readonly timeoutMs?: number },
  ): Promise<ServiceState>;
  assertOurs(ref: ServiceRef, state: ServiceState): Promise<void>;
  install(
    ref: ServiceRef,
    text: string,
    options: ServiceInstallOptions,
  ): Promise<ServiceInstallOutcome>;
  remove(
    ref: ServiceRef,
    options?: { readonly keepDefinition?: boolean },
  ): Promise<{ readonly removed: boolean }>;
  readStartup(user: string): Promise<ServiceStartup>;
}

export interface ServiceMaintenance {
  readonly programEnvironment: Readonly<Record<string, string>>;
  replaceDefinition(
    ref: ServiceRef,
    text: string,
  ): Promise<{ readonly changed: boolean }>;
  droppedSettings(existing: string, generated: string): readonly string[];
  clearFailure(ref: ServiceRef): Promise<void>;
  restart(ref: ServiceRef): Promise<void>;
  isProgramForArch(file: string, arch: string): Promise<boolean>;
}

export interface ServiceFolders {
  assertPrivate(folder: string, home: string): Promise<string>;
  makePrivate?(folder: string): Promise<void>;
}

export interface ServiceLayoutRules {
  readonly program: 'current' | 'version';
  readonly commandLink: boolean;
  readonly stateFolder: boolean;
}

export interface ServiceVersionFolders {
  readonly root: string;
  readonly stateFolder: string;
}

export interface ServiceLastGoodStore {
  read(folders: ServiceVersionFolders): Promise<string | null>;
  write(folders: ServiceVersionFolders, version: string): Promise<void>;
}

export interface ServiceTreeUser {
  readonly pid: number;
  readonly executable: string;
}

export type ServiceProcessHost = 'service' | 'other' | 'gone' | 'unread';

export interface ServiceProcesses {
  executables(): Promise<readonly ServiceTreeUser[]>;
  executablesOrCommands(): Promise<readonly ServiceTreeUser[]>;
  host(ref: ServiceRef, pid: number): Promise<ServiceProcessHost>;
}

export interface ServiceCredentialWords {
  readonly defaultStore: string;
  readonly chosenStore: string;
  readonly setUpWithoutKeyFile: string;
  readonly storeOutOfReach: string;
  noStore(cliName: string): string;
  otherChoice(file: string): string;
}

export interface ServiceWords {
  readonly archive: string;
  readonly definition: string;
  readonly log: string;
  readonly retrySeconds: number;
  readonly credentials: ServiceCredentialWords;
  logCommand(ref: ServiceRef): string;
  restartCommand(ref: ServiceRef): string;
  unreachable(detail: string): string;
  unowned(ref: ServiceRef): string;
  droppedSettings(ref: ServiceRef, settings: readonly string[]): string;
  stopped(ref: ServiceRef): string;
}

export interface ServicePlatform {
  readonly manager: ServiceManager;
  readonly maintenance?: ServiceMaintenance;
  readonly layout: ServiceLayoutRules;
  readonly lastGood: ServiceLastGoodStore;
  readonly folders: ServiceFolders;
  readonly processes: ServiceProcesses;
  readonly words: ServiceWords;
  statusJson(
    ref: ServiceRef,
    state: ServiceState,
    startup: ServiceStartup,
  ): ServiceJsonObject;
}

export type ServicePlatforms = Readonly<
  Partial<Record<ServiceOs, () => ServicePlatform>>
>;

export class ServiceNotOursError extends Error {
  override readonly name = 'ServiceNotOursError';
}

export class ServiceManagerError extends Error {
  override readonly name = 'ServiceManagerError';
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(detail ? `${message} ${detail}` : message);
  }
}
