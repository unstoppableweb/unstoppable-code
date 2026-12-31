import type { PlatformOperatingSystem } from '@canopy/core-runtime';

export type UserLocaleKey = 'LANG' | 'LC_ALL' | 'LC_CTYPE';
export type UserLocale = Readonly<Partial<Record<UserLocaleKey, string>>>;

/** Why the resolver used a fallback. A closed set: never raw error text. */
export type UserEnvironmentReason =
  | 'timeout'
  | 'exit'
  | 'no_marker'
  | 'too_large'
  | 'invalid'
  | 'spawn_failed'
  | 'shell_invalid'
  | 'registry_unreadable';

export interface UserEnvironmentStatus {
  readonly state: 'resolved' | 'fallback' | 'pending';
  readonly source: 'login_shell' | 'registry' | 'default';
  readonly reason?: UserEnvironmentReason;
  readonly resolvedAt?: number;
}

/**
 * The user's environment for user-facing spawns. A value handed to
 * consumers; the resolver never writes `process.env`.
 */
export interface UserEnvironment {
  readonly os: PlatformOperatingSystem;
  /** Normalized absolute PATH entries, user entries first. */
  readonly path: readonly string[];
  /** The validated login shell (POSIX only). */
  readonly shell?: string;
  readonly username?: string;
  readonly locale: UserLocale;
  readonly status: UserEnvironmentStatus;
}

/** What consumers hold: no shell, args or keys can be passed in. */
export interface UserEnvironmentPort {
  /** The current value, at once. Starts a background refresh when stale. */
  snapshot(): UserEnvironment;
  /**
   * The value once the in-flight capture settles, or at the deadline
   * (capped at 10 s). `refresh` forces a new capture at most once per 30 s.
   */
  ready(
    deadlineMs: number,
    options?: { readonly refresh?: boolean },
  ): Promise<UserEnvironment>;
  /** Ends the resolver; its contract is on createUserEnvironmentResolver (CAN-10348). */
  dispose?(): void;
}

export interface UserAccount {
  readonly username: string;
  /** The account database's login shell (getpwuid), not `$SHELL`. */
  readonly shell: string | null;
  readonly homedir: string;
}

export interface UserEnvironmentRunRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** POSIX: run in its own process group and SIGKILL the group. */
  readonly processGroup: boolean;
  /** Abort kills the child (its group with `processGroup`); the run settles as `timeout`. */
  readonly signal?: AbortSignal;
}

export type UserEnvironmentRunResult =
  | {
      readonly kind: 'exit';
      readonly code: number | null;
      readonly stdout: string;
    }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'spawn_failed' };

/** One stderr line: enums and counts only, never PATH values or rc output. */
export interface UserEnvironmentDiagnostic {
  readonly level: 'info' | 'warn';
  readonly message: 'user environment';
  readonly status: 'resolved' | 'fallback' | 'kept_last_good';
  readonly reason?: UserEnvironmentReason;
  readonly os: PlatformOperatingSystem;
  readonly shellBasename?: string;
  readonly durationMs: number;
  readonly entries: number;
}

export interface UserEnvironmentIo {
  readonly now: () => number;
  /** Resolves after `ms`; must not keep the process alive. */
  readonly wait: (ms: number) => Promise<void>;
  /** 128 random bits as 32 lowercase hex characters. */
  readonly nonce: () => string;
  readonly account: () => UserAccount | null;
  /** `/etc/shells`, or null when it does not exist. */
  readonly readShells: () => Promise<string | null>;
  readonly isExecutableFile: (file: string) => Promise<boolean>;
  /** darwin: `/etc/paths` + `/etc/paths.d/*` entries, only from root-owned, non-writable files. */
  readonly trustedSystemPaths: () => Promise<readonly string[] | null>;
  readonly run: (
    request: UserEnvironmentRunRequest,
  ) => Promise<UserEnvironmentRunResult>;
  readonly diagnostic: (record: UserEnvironmentDiagnostic) => void;
}
