/*
 * The private protocol between the daemon and its agent host (CAN-6995 S5b).
 * Structured-clone values on the execution host channel; nothing here is a
 * wire operation. The daemon sends one request; the host answers once and
 * exits. The host composes no `worker.agent.*` handler yet.
 */

export const DAEMON_AGENT_HOST_PROTOCOL = 'canopy.daemon-agent-host.v1';

export interface DaemonAgentHostRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'reap';
  /** The daemon's data root; the host reaps only the PID files under it. */
  readonly dataRoot: string;
}

export const DAEMON_AGENT_HOST_FAILURE_REASONS = [
  'invalid_request',
  'reap_failed',
] as const;

export type DaemonAgentHostReply =
  | {
      readonly kind: 'reaped';
      readonly cliProcesses: number;
      readonly appServers: number;
    }
  | {
      readonly kind: 'failed';
      readonly reason: (typeof DAEMON_AGENT_HOST_FAILURE_REASONS)[number];
    };

/** The PID files under a data root, named as Electron main names its own. */
export const DAEMON_AGENT_HOST_PID_FILES = Object.freeze({
  cliProcesses: 'claude-process-pids.json',
  appServers: 'codex-app-server-pids.json',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isDaemonAgentHostRequest(
  value: unknown,
): value is DaemonAgentHostRequest {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['protocol', 'kind', 'dataRoot']) &&
    value.protocol === DAEMON_AGENT_HOST_PROTOCOL &&
    value.kind === 'reap' &&
    typeof value.dataRoot === 'string' &&
    value.dataRoot.length > 0
  );
}

export function isDaemonAgentHostReply(
  value: unknown,
): value is DaemonAgentHostReply {
  if (!isRecord(value)) return false;
  if (value.kind === 'reaped')
    return (
      hasOnlyKeys(value, ['kind', 'cliProcesses', 'appServers']) &&
      isCount(value.cliProcesses) &&
      isCount(value.appServers)
    );
  return (
    value.kind === 'failed' &&
    hasOnlyKeys(value, ['kind', 'reason']) &&
    DAEMON_AGENT_HOST_FAILURE_REASONS.some((reason) => reason === value.reason)
  );
}
