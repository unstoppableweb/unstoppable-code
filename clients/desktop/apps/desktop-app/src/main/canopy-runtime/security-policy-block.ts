import {
  canopyDaemonRefusal,
  canopyLaunchDetails,
  type CanopyLaunchWin32Error,
} from '@canopy/core-client/node';
import type { BackgroundServiceSecurityTool } from '@canopy/desktop-shared/lib/background-service-status';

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

export interface SecurityPolicyLaunchHost {
  readonly platform: NodeJS.Platform;
  readonly executable: string;
  readonly bundled: boolean;
}

export function classifySecurityPolicyBlock(
  error: unknown,
  host: SecurityPolicyLaunchHost | undefined,
): SecurityPolicyBlockEvidence | null {
  if (!host) return null;
  const facts = canopyLaunchDetails(error);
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

export function isLikelySecurityPolicyBlock(
  evidence: SecurityPolicyBlockEvidence,
): boolean {
  return evidence.kind === 'killed_at_launch';
}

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

export function noteSecurityPolicyBlock(error: unknown): boolean {
  const evidence = classifySecurityPolicyBlock(error, launchHost);
  if (evidence === null) return false;
  latest = evidence;
  for (const listener of Array.from(listeners)) {
    try {
      listener(evidence);
    } catch {}
  }
  return true;
}

export function clearSecurityPolicyBlockEvidence(): void {
  latest = undefined;
}

export function getSecurityPolicyBlockEvidence():
  | SecurityPolicyBlockEvidence
  | undefined {
  return latest;
}

export function onSecurityPolicyBlock(
  listener: (evidence: SecurityPolicyBlockEvidence) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
