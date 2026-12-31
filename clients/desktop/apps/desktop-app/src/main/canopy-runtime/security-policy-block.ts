import {
  canopyDaemonRefusal,
  canopyLaunchDetails,
  type CanopyLaunchWin32Error,
} from '@canopy/core-client/node';
import type { BackgroundServiceSecurityTool } from '@canopy/desktop-shared/lib/background-service-status';

/**
 * Why main believes the computer's security policy stopped the background
 * service at launch, from the closed launch facts alone:
 *
 * - `exec_denied`: macOS refused to run the signed daemon in the app bundle
 *   (`posix_spawn` EPERM), as an Endpoint Security client's exec denial does.
 * - `killed_at_launch`: macOS killed the daemon (SIGKILL) before it was
 *   ready. The daemon never sends itself SIGKILL, and a timed-out setup
 *   reports a timeout instead, so something else ended it.
 * - `launch_refused`: Windows refused the image with a policy error: 1260
 *   (AppLocker or Software Restriction Policies), 4551 or 577 (App Control
 *   for Business) or 225 and 226 (an antivirus filter).
 */
export type SecurityPolicyBlockEvidence =
  | { readonly kind: 'exec_denied' }
  | { readonly kind: 'killed_at_launch' }
  | {
      readonly kind: 'launch_refused';
      readonly win32Error: SecurityPolicyWin32Error;
    };

const POLICY_WIN32_ERRORS = [225, 226, 577, 1260, 4551] as const;
type SecurityPolicyWin32Error = (typeof POLICY_WIN32_ERRORS)[number] &
  CanopyLaunchWin32Error;

/** The launched daemon, as main resolved it. */
export interface SecurityPolicyLaunchHost {
  readonly platform: NodeJS.Platform;
  /** The daemon executable main spawns. */
  readonly executable: string;
  /**
   * Whether it is the signed daemon inside the installed app. A dev or test
   * daemon's EPERM proves nothing about a security policy.
   */
  readonly bundled: boolean;
}

/**
 * The policy evidence a launch failure carries, or `null`. Pure: reads only
 * the error's closed launch facts and the host it was launched on.
 */
export function classifySecurityPolicyBlock(
  error: unknown,
  host: SecurityPolicyLaunchHost | undefined,
): SecurityPolicyBlockEvidence | null {
  if (!host) return null;
  const facts = canopyLaunchDetails(error);
  // Only the process start's own refusal: another step's EPERM, such as a
  // data folder read, is not an exec denial.
  const spawned = facts.operation === 'spawn';
  if (host.platform === 'darwin') {
    if (!host.bundled) return null;
    const refusal = canopyDaemonRefusal(error);
    if (refusal === null && spawned && facts.errno === 'EPERM')
      return { kind: 'exec_denied' };
    if (refusal === 'exited_before_ready' && facts.signal === 'SIGKILL')
      return { kind: 'killed_at_launch' };
    return null;
  }
  if (host.platform === 'win32') {
    const win32Error = spawned
      ? POLICY_WIN32_ERRORS.find((code) => code === facts.win32Error)
      : undefined;
    return win32Error === undefined
      ? null
      : { kind: 'launch_refused', win32Error };
  }
  return null;
}

/**
 * What a Windows launch error says about the tool, without any probe: exact
 * for AppLocker and App Control. An antivirus filter's 225 or 226 names no
 * tool, since any vendor's filter driver returns them.
 */
export function win32PolicyTool(code: SecurityPolicyWin32Error): {
  readonly tool: BackgroundServiceSecurityTool;
  readonly certain: boolean;
} | null {
  switch (code) {
    case 1260:
      return { tool: 'applocker', certain: true };
    case 4551:
      return { tool: 'app_control', certain: true };
    case 577:
      return { tool: 'app_control', certain: false };
    case 225:
    case 226:
      return null;
  }
}

/**
 * Whether the evidence only makes a security policy likely: the daemon was
 * killed before it was ready, which memory pressure or an invalid signature
 * can also do. An exec denial or a Windows policy error is exact.
 */
export function isLikelySecurityPolicyBlock(
  evidence: SecurityPolicyBlockEvidence,
): boolean {
  return evidence.kind === 'killed_at_launch';
}

/** One line for IT, naming the observed error without any message text. */
export function describeSecurityPolicyEvidence(
  evidence: SecurityPolicyBlockEvidence,
): string {
  switch (evidence.kind) {
    case 'exec_denied':
      return 'macOS refused to launch it (posix_spawn returned EPERM)';
    case 'killed_at_launch':
      return 'macOS ended it with SIGKILL before it was ready';
    case 'launch_refused':
      return `Windows refused to launch it (error ${evidence.win32Error}${
        evidence.win32Error === 1260
          ? ', ERROR_ACCESS_DISABLED_BY_POLICY'
          : evidence.win32Error === 4551
            ? ', ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION'
            : evidence.win32Error === 577
              ? ', ERROR_INVALID_IMAGE_HASH'
              : evidence.win32Error === 225
                ? ', ERROR_VIRUS_INFECTED'
                : ', ERROR_VIRUS_DELETED'
      })`;
  }
}

let launchHost: SecurityPolicyLaunchHost | undefined;
let latest: SecurityPolicyBlockEvidence | undefined;
const listeners = new Set<(evidence: SecurityPolicyBlockEvidence) => void>();

/** Main's daemon host records the daemon it launches, once resolved. */
export function noteSecurityPolicyLaunchHost(
  host: SecurityPolicyLaunchHost,
): void {
  launchHost = host;
}

export function getSecurityPolicyLaunchHost():
  | SecurityPolicyLaunchHost
  | undefined {
  return launchHost;
}

/**
 * Whether a launch failure was a security policy block. When it was, keeps
 * its evidence for Copy details for IT and tells listeners, which start the
 * one bounded tool probe. Never throws.
 */
export function noteSecurityPolicyBlock(error: unknown): boolean {
  const evidence = classifySecurityPolicyBlock(error, launchHost);
  if (evidence === null) return false;
  latest = evidence;
  for (const listener of Array.from(listeners)) {
    try {
      listener(evidence);
    } catch {
      // A failing listener never changes the classification.
    }
  }
  return true;
}

/** Forgets the last block once the service is reached again. */
export function clearSecurityPolicyBlockEvidence(): void {
  latest = undefined;
}

/** The latest block's evidence, until the service is reached again. */
export function getSecurityPolicyBlockEvidence():
  | SecurityPolicyBlockEvidence
  | undefined {
  return latest;
}

/** Returns its unsubscribe. */
export function onSecurityPolicyBlock(
  listener: (evidence: SecurityPolicyBlockEvidence) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
