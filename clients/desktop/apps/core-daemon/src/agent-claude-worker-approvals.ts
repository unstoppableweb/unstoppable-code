import { randomUUID } from 'node:crypto';
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  AgentHostRequestRefusedError,
  CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
  CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
  type AgentHostRequestOf,
  type AgentHostResultOf,
  type AgentHostSelfCustodyHandlers,
  type ClaudeWorkerToolApprovalPort,
} from '@canopy/core-runtime/node/agent/host-requests';
import {
  approvalProtectedFileWriteOriginals,
  approvalProtectedFileWritePaths,
  approvalProtectedWriteOnlyOriginals,
  approvalProtectedWriteOnlyPaths,
} from '@canopy/core-runtime/node/agent/approvals/protected-paths';
import {
  evaluateApproval,
  projectRunFileRefusal,
} from '@canopy/desktop-shared/lib/approval-engine';
import { createApprovalCanonicalizer } from '@canopy/desktop-shared/node/approvals/canonicalize';
import { resolveExistingAncestorPath } from '@canopy/desktop-shared/node/approvals/paths';
import {
  decideClaudeHostToolUse,
  type ClaudeHostToolGuardPolicy,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-host-tool-guard';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
  LEDGER_INJECTED_TOOL_KEYS,
  PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  isApprovalMode,
  type ApprovalCheck,
  type ApprovalRule,
  type ApprovalRuleSets,
} from '@canopy/protocol/approval-policy';
import {
  POLICY_DENIED_FALLBACK_MESSAGE,
  safetyDeniedMessage,
  savedRuleDeniedMessage,
} from '@canopy/protocol/approvals';
import {
  WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX,
  type WorkerAgentClaudeWorkerApprovalAllowance,
} from '@canopy/protocol/canopy-core';
import {
  approvalStorageLocations,
  type DaemonApprovalRuleTiersReader,
} from './approvals';

const CLAUDE_TOOL_KEYS: ReadonlyMap<string, CanopyInjectedToolKey> = new Map(
  Object.values(CANOPY_INJECTED_TOOL_REGISTRY).map((entry) => [
    entry.claudeToolName,
    entry.canonicalKey,
  ]),
);

export function claudeInjectedToolKey(
  name: string,
): CanopyInjectedToolKey | undefined {
  return CLAUDE_TOOL_KEYS.get(name);
}

const WORKER_DEFAULT_WORKSPACE_ID = 'workers';
const MESSAGE_MAX = 1_024;
const ALREADY_OPEN = 'This Claude worker approval session is already open.';

export const CLAUDE_WORKER_RULES_UNREADABLE_MESSAGE =
  "Some approval rules couldn't be read, so this tool call was denied. Continue without it.";

const SAFETY_LABELS: ReadonlyMap<string, string> = new Map([
  ['force-push', 'force-push'],
  ['destructive-delete', 'destructive delete'],
  ['disk-write', 'disk write'],
]);

type ApprovalKind = `claudeWorker.approval.${'open' | 'check' | 'close'}`;
type Decision = AgentHostResultOf<'claudeWorker.approval.check'>;
type GuardSession = NonNullable<Parameters<typeof decideClaudeHostToolUse>[0]>;
type CheckOutcome = Awaited<ReturnType<GuardSession['check']>>;

export interface DaemonClaudeWorkerApproverOptions {
  readonly dataRoot: string;
  readonly toolsNamespace: string;
  readonly readRules: DaemonApprovalRuleTiersReader;
}

export interface DaemonClaudeWorkerApprover {
  readonly handlers: Required<Pick<AgentHostSelfCustodyHandlers, ApprovalKind>>;
  bind(port: ClaudeWorkerToolApprovalPort): ClaudeWorkerToolApprovalPort;
  close(): void;
}

interface OpenSession {
  readonly workspaceId: string;
  readonly policy: ClaudeHostToolGuardPolicy;
  readonly guard: GuardSession;
}

function denial(message: string): Decision {
  return {
    status: 'claudeWorker.approval.decision',
    decision: 'deny',
    message,
  };
}

function bounded(message: string | undefined): string | undefined {
  const trimmed = message?.trim();
  return trimmed ? trimmed.slice(0, MESSAGE_MAX) : undefined;
}

function sessionRules(
  allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[],
  toolsNamespace: string,
): ApprovalRule[] {
  const allow = (target: ApprovalRule['target']): ApprovalRule => ({
    id: randomUUID(),
    behavior: 'allow',
    target,
    createdAt: new Date().toISOString(),
    origin: 'settings',
  });
  const own = (tool: string): ApprovalRule =>
    allow({ kind: 'mcp', server: toolsNamespace, tool });
  const allowed = new Set(allowances);
  const keys = [
    ...(allowed.has('ledgerTools') ? LEDGER_INJECTED_TOOL_KEYS : []),
    ...(allowed.has('pipelineAgentActions')
      ? PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS
      : []),
  ];
  return [
    ...(allowed.has('toolSearch')
      ? [allow({ kind: 'tool', toolName: 'ToolSearch' })]
      : []),
    ...(allowed.has('reportStructuredResult')
      ? [own('ReportStructuredResult')]
      : []),
    ...keys.map((key) => own(CANOPY_INJECTED_TOOL_REGISTRY[key].displayName)),
  ];
}

const denies = (rules: readonly ApprovalRule[]): ApprovalRule[] =>
  rules.filter((rule) => rule.behavior === 'deny');

function policyDenial(
  evaluation: Extract<ReturnType<typeof evaluateApproval>, { outcome: 'deny' }>,
  rules: ApprovalRuleSets,
): string {
  if (evaluation.safety)
    return safetyDeniedMessage(
      SAFETY_LABELS.get(evaluation.safetyReason) ?? 'unverifiable command',
    );
  const { matchedRule } = evaluation;
  if (!matchedRule) return POLICY_DENIED_FALLBACK_MESSAGE;
  if (matchedRule.origin === 'canopy-json')
    return savedRuleDeniedMessage('repository');
  for (const scope of ['session', 'project', 'global'] as const)
    if (rules[scope].includes(matchedRule))
      return savedRuleDeniedMessage(scope);
  return POLICY_DENIED_FALLBACK_MESSAGE;
}

export function createDaemonClaudeWorkerApprover(
  options: DaemonClaudeWorkerApproverOptions,
): DaemonClaudeWorkerApprover {
  const { dataRoot } = options;
  const sessions = new Map<string, OpenSession>();
  let closed = false;

  async function readRules(workspaceId: string): Promise<{
    readonly project: readonly ApprovalRule[];
    readonly global: readonly ApprovalRule[];
    readonly unreadable: boolean;
  }> {
    const { project, global, unreadable } =
      await options.readRules(workspaceId);
    return { project, global, unreadable: unreadable.length !== 0 };
  }

  function guardFor(
    request: AgentHostRequestOf<'claudeWorker.approval.open'>,
    workspaceId: string,
  ): GuardSession {
    const { cwd, mode } = request;
    const seeded = sessionRules(request.allowances, options.toolsNamespace);
    const storage = (): ReturnType<typeof approvalStorageLocations> =>
      approvalStorageLocations(dataRoot, workspaceId);
    const paths = createApprovalCanonicalizer(
      cwd,
      async () =>
        approvalProtectedFileWritePaths(
          storage(),
          cwd,
          resolveExistingAncestorPath,
        ),
      undefined,
      undefined,
      async () =>
        approvalProtectedWriteOnlyPaths(
          storage(),
          cwd,
          resolveExistingAncestorPath,
        ),
      {
        fileWrite: () => approvalProtectedFileWriteOriginals(storage()),
        writeOnly: () => approvalProtectedWriteOnlyOriginals(storage()),
      },
    );
    return {
      async check(check: ApprovalCheck): Promise<CheckOutcome> {
        const [
          canonical,
          protectedFileWritePaths,
          protectedFileWriteOnlyPaths,
        ] = await Promise.all([
          paths.canonicalizeCheck(check),
          paths.canonicalProtectedFileWritePaths(),
          paths.canonicalProtectedFileWriteOnlyPaths(),
        ]);
        const stored = await readRules(workspaceId);
        const unresolvedWrite =
          canonical.check.kind === 'file-write' &&
          canonical.check.resolvedPath === undefined;
        const usable =
          stored.unreadable || unresolvedWrite
            ? denies
            : (rules: readonly ApprovalRule[]): ApprovalRule[] => [...rules];
        const rules: ApprovalRuleSets = {
          session: usable(seeded),
          project: usable(stored.project),
          global: usable(stored.global),
        };
        const evaluation = evaluateApproval(canonical.check, {
          mode: stored.unreadable ? 'ask' : mode,
          rules,
          workspaceRoot: canonical.workspaceRoot,
          pathCaseInsensitive: canonical.pathCaseInsensitive,
          protectedFileWritePaths,
          protectedFileWriteOnlyPaths,
        });
        if (evaluation.outcome === 'deny')
          return { decision: 'deny', message: policyDenial(evaluation, rules) };
        if (stored.unreadable)
          return {
            decision: 'deny',
            message: CLAUDE_WORKER_RULES_UNREADABLE_MESSAGE,
          };
        return evaluation.outcome === 'allow'
          ? { decision: 'allow' }
          : {
              decision: 'deny',
              message:
                projectRunFileRefusal(canonical.check, {
                  ...canonical,
                  mode,
                }) ?? APPROVAL_UNAVAILABLE_MESSAGE,
            };
      },
      dispose: () => undefined,
    };
  }

  async function decide(
    session: OpenSession,
    request: AgentHostRequestOf<'claudeWorker.approval.check'>,
  ): Promise<Decision> {
    const { hookSpecificOutput: output } = await decideClaudeHostToolUse(
      session.guard,
      {
        tool_name: request.toolName,
        tool_input: request.toolInput,
        ...(request.toolUseId !== undefined && {
          tool_use_id: request.toolUseId,
        }),
      },
      session.policy,
    );
    if (output.permissionDecision !== 'allow')
      return denial(
        bounded(output.permissionDecisionReason) ??
          CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
      );
    if (
      session.policy.fullAccess &&
      (await readRules(session.workspaceId)).unreadable
    )
      return denial(CLAUDE_WORKER_RULES_UNREADABLE_MESSAGE);
    return { status: 'claudeWorker.approval.decision', decision: 'allow' };
  }

  function open(
    request: AgentHostRequestOf<'claudeWorker.approval.open'>,
    signal: AbortSignal,
  ): AgentHostResultOf<'claudeWorker.approval.open'> {
    const refuse = (
      message: string,
    ): AgentHostResultOf<'claudeWorker.approval.open'> => ({
      status: 'failure',
      message,
    });
    const { workerSessionId, cwd, mode, planMode } = request;
    if (closed || signal.aborted)
      return refuse(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
    if (!isApprovalMode(mode))
      return refuse('This approval mode is not supported.');
    if (sessions.has(workerSessionId)) return refuse(ALREADY_OPEN);
    if (sessions.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
      return refuse('Too many Claude worker approval sessions are open.');
    const workspaceId = request.workspaceId ?? WORKER_DEFAULT_WORKSPACE_ID;
    sessions.set(workerSessionId, {
      workspaceId,
      policy: { planMode, fullAccess: mode === 'full-access', cwd },
      guard: guardFor(request, workspaceId),
    });
    return { status: 'claudeWorker.approval.opened' };
  }

  return {
    handlers: {
      'claudeWorker.approval.open': (request, signal) =>
        Promise.resolve(open(request, signal)),
      'claudeWorker.approval.check': async (request, signal) => {
        const session = sessions.get(request.workerSessionId);
        if (!session) return denial(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
        let decision: Decision;
        try {
          decision = await decide(session, request);
        } catch {
          return denial(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
        }
        if (sessions.get(request.workerSessionId) !== session)
          return denial(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
        return signal.aborted
          ? denial(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE)
          : decision;
      },
      'claudeWorker.approval.close': ({ workerSessionId }) => {
        sessions.delete(workerSessionId);
        return Promise.resolve({ status: 'claudeWorker.approval.closed' });
      },
    },
    bind(port) {
      const held = new Set<string>();
      return {
        async open(init, signal) {
          const { workerSessionId } = init;
          if (held.has(workerSessionId))
            throw new AgentHostRequestRefusedError(ALREADY_OPEN);
          held.add(workerSessionId);
          const release = (): void => {
            held.delete(workerSessionId);
            sessions.delete(workerSessionId);
          };
          let session: Awaited<ReturnType<typeof port.open>>;
          try {
            session = await port.open(init, signal);
          } catch (error) {
            release();
            throw error;
          }
          let ended = false;
          return {
            workerSessionId,
            decide: (call, callSignal) => session.decide(call, callSignal),
            close: () => {
              const closing = session.close();
              if (!ended) {
                ended = true;
                release();
              }
              return closing;
            },
          };
        },
        close: () => port.close(),
      };
    },
    close() {
      closed = true;
      sessions.clear();
    },
  };
}
