/**
 * Runtime guard for the provider contract (turn-state phases 43a, 43b). The update
 * gate checks the bundled harness, but a user-supplied binary or a
 * server-side change can still emit frames the lifecycle tables don't know.
 * The guard reports them, without payload text, and never changes behavior.
 */
import type {
  ClaudeContractGuard,
  CodexContractGuard,
  ProviderContractDiagnosticRecord,
  ProviderContractGuardScope,
} from '@canopy/core-runtime/node/agent/session';
import { CODEX_LIFECYCLE } from '@canopy/execution-engine/node/harness-contract/codex-lifecycle';
import { CLAUDE_LIFECYCLE } from '../../harness-contract/claude-lifecycle';

export type { ClaudeContractGuard, CodexContractGuard };

const LABEL_PATTERN = /^[a-z0-9_./-]{1,64}$/i;

function label(value: string): string {
  return LABEL_PATTERN.test(value) ? value : 'unrecognized';
}

function hasOwn(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function unclassifiedClaudeEvent(data: unknown): string | undefined {
  if (!isRecord(data) || typeof data.type !== 'string') return undefined;
  const type = data.type;
  if (type.startsWith('canopy_')) return undefined;
  if (!hasOwn(CLAUDE_LIFECYCLE.messageTypes, type)) return label(type);
  if (typeof data.subtype !== 'string') return undefined;
  if (
    type === 'system' &&
    !hasOwn(CLAUDE_LIFECYCLE.systemSubtypes, data.subtype)
  )
    return label(`system/${data.subtype}`);
  if (
    type === 'result' &&
    !hasOwn(CLAUDE_LIFECYCLE.resultSubtypes, data.subtype)
  )
    return label(`result/${data.subtype}`);
  return undefined;
}

type GuardEmit = (
  kind:
    | 'provider_contract_unknown_event'
    | 'provider_contract_gate_missing'
    | 'provider_harness_version',
  fields: Pick<
    ProviderContractDiagnosticRecord,
    'providerContractEvent' | 'providerHarnessVersion'
  >,
) => void;

function guardEmitter(
  scope: ProviderContractGuardScope,
  providerType: 'claude' | 'codex',
  record: (diagnostic: ProviderContractDiagnosticRecord) => void,
): GuardEmit {
  return (kind, fields) => {
    try {
      record({
        version: 1,
        timestamp: new Date().toISOString(),
        kind,
        ...scope,
        providerType,
        ...fields,
      });
    } catch {
      // Diagnostics are best-effort and must never change provider ingestion.
    }
  };
}

export function createClaudeContractGuard(
  scope: ProviderContractGuardScope,
  record: (diagnostic: ProviderContractDiagnosticRecord) => void,
  expectsSessionState: boolean,
): ClaudeContractGuard {
  const unknownEvents = new Set<string>();
  let versionRecorded = false;
  let sessionStateSeen = false;
  let gateMissingRecorded = false;
  const emit = guardEmitter(scope, 'claude', record);
  return {
    observe(data, rootResult = false): void {
      const unknown = unclassifiedClaudeEvent(data);
      if (unknown !== undefined && !unknownEvents.has(unknown)) {
        unknownEvents.add(unknown);
        emit('provider_contract_unknown_event', {
          providerContractEvent: unknown,
        });
      }
      if (
        !versionRecorded &&
        isRecord(data) &&
        data.type === 'system' &&
        data.subtype === 'init' &&
        typeof data.claude_code_version === 'string'
      ) {
        versionRecorded = true;
        emit('provider_harness_version', {
          providerHarnessVersion: label(data.claude_code_version),
        });
      }
      if (
        isRecord(data) &&
        data.type === 'system' &&
        data.subtype === 'session_state_changed'
      ) {
        sessionStateSeen = true;
      } else if (
        rootResult &&
        expectsSessionState &&
        !sessionStateSeen &&
        !gateMissingRecorded
      ) {
        gateMissingRecorded = true;
        emit('provider_contract_gate_missing', {
          providerContractEvent: 'system/session_state_changed',
        });
      }
    },
    processRestarted(): void {
      versionRecorded = false;
      sessionStateSeen = false;
      gateMissingRecorded = false;
    },
  };
}

export function unclassifiedCodexNotification(
  method: string,
): string | undefined {
  return hasOwn(CODEX_LIFECYCLE.notificationMethods, method)
    ? undefined
    : label(method);
}

export function createCodexContractGuard(
  scope: ProviderContractGuardScope,
  record: (diagnostic: ProviderContractDiagnosticRecord) => void,
): CodexContractGuard {
  const unknownMethods = new Set<string>();
  let recordedVersion: string | undefined;
  const emit = guardEmitter(scope, 'codex', record);
  return {
    observe(method, userAgent): void {
      const unknown = unclassifiedCodexNotification(method);
      if (unknown !== undefined && !unknownMethods.has(unknown)) {
        unknownMethods.add(unknown);
        emit('provider_contract_unknown_event', {
          providerContractEvent: unknown,
        });
      }
      const version =
        userAgent === undefined
          ? undefined
          : label(userAgent.split(' ', 1)[0] ?? '');
      if (version !== undefined && version !== recordedVersion) {
        recordedVersion = version;
        emit('provider_harness_version', { providerHarnessVersion: version });
      }
    },
  };
}
