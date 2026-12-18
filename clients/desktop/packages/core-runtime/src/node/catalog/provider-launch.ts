import type { Readable, Writable } from 'node:stream';

/*
 * CAN-9911 T06: the one seam through which the daemon's marketplace service
 * starts a provider process (`claude plugin marketplace ...` or
 * `codex app-server`). The launch environment that fills it (credential
 * preparation, GitHub token handling, bundled binary resolution) is CAN-7798
 * (#10752) and lands separately; until then no production launcher exists and
 * the daemon attaches no marketplace add/refresh.
 */

export type MarketplaceProviderName = 'claude' | 'codex';

export interface ProviderLaunchRequest {
  readonly provider: MarketplaceProviderName;
  /** Arguments after the bundled binary; never carries a credential. */
  readonly args: readonly string[];
  /** Hard bound for the whole process; the launcher kills the tree after it. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ProviderProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface ProviderProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable;
  readonly exited: Promise<ProviderProcessExit>;
  /** Ends the owned process tree; safe to call more than once. */
  kill(): void;
}

export interface ProviderLaunchPort {
  launch(request: ProviderLaunchRequest): Promise<ProviderProcess>;
}

/** Default bound for one provider CLI call, as Electron main's PLUGIN_CLI_TIMEOUT_MS. */
export const PROVIDER_CLI_TIMEOUT_MS = 120_000;
/** Most stdout+stderr bytes one provider call may produce, as main's CLI cap. */
export const PROVIDER_CLI_MAX_OUTPUT_BYTES = 1024 * 1024;
