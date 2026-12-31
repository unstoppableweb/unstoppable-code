import type { PlatformOperatingSystem } from '@canopy/core-runtime';

export type UserLocaleKey = 'LANG' | 'LC_ALL' | 'LC_CTYPE';
export type UserLocale = Readonly<Partial<Record<UserLocaleKey, string>>>;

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

export interface UserEnvironment {
  readonly os: PlatformOperatingSystem;
  readonly path: readonly string[];
  readonly shell?: string;
  readonly username?: string;
  readonly locale: UserLocale;
  readonly status: UserEnvironmentStatus;
}

export interface UserEnvironmentPort {
  snapshot(): UserEnvironment;
  ready(
    deadlineMs: number,
    options?: { readonly refresh?: boolean },
  ): Promise<UserEnvironment>;
  dispose?(): void;
}

export interface UserAccount {
  readonly username: string;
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
  readonly processGroup: boolean;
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
  readonly wait: (ms: number) => Promise<void>;
  readonly nonce: () => string;
  readonly account: () => UserAccount | null;
  readonly readShells: () => Promise<string | null>;
  readonly isExecutableFile: (file: string) => Promise<boolean>;
  readonly trustedSystemPaths: () => Promise<readonly string[] | null>;
  readonly run: (
    request: UserEnvironmentRunRequest,
  ) => Promise<UserEnvironmentRunResult>;
  readonly diagnostic: (record: UserEnvironmentDiagnostic) => void;
}
