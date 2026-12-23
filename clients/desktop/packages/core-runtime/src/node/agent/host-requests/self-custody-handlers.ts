import {
  CANOPY_AGENT_CUSTODY_MODES,
  type CanopyAgentCustodyMode,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostRequestKind,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';

/*
 * Who settles the agent worker's host requests (CAN-10760). Custody is chosen
 * when the daemon starts and never changes while it runs:
 * - `desktop`: the owner (Electron main) settles every request over
 *   `worker.agent.hostRequests`. The daemon never answers for itself, also
 *   after its owner quits or crashes.
 * - `daemon`: no owner may subscribe. Each request is settled in process by
 *   the handler for its kind, with the owner's own result shapes. A kind with
 *   no handler is refused at once.
 */

export const AGENT_CUSTODY_MODES = CANOPY_AGENT_CUSTODY_MODES;
export type AgentCustodyMode = CanopyAgentCustodyMode;

/** The answer each request kind takes, besides a refusal. */
export interface AgentHostAnswerStatusByKind {
  'helper.policy.check': 'policy';
  'helper.route.resolve': 'route';
  'helper.route.release': 'released';
  'helper.route.waitForQuota': 'quota.ready';
  'owner.app.isPackaged': 'packaged';
  'owner.wakeLock.acquire': 'wakeLock.acquired';
  'owner.wakeLock.release': 'wakeLock.released';
  'owner.model.routing': 'model.routing';
  'owner.model.invocation': 'model.invocation';
  'claudeWorker.approval.open': 'claudeWorker.approval.opened';
  'claudeWorker.approval.check': 'claudeWorker.approval.decision';
  'claudeWorker.approval.close': 'claudeWorker.approval.closed';
  'owner.turnCredential.attest': 'turnCredential.attested';
  'owner.turnCredential.release': 'turnCredential.released';
  'owner.model.default': 'model.default';
  'claudeTerminal.launch.credentials': 'claudeTerminal.launch.credentials';
  'claudeTerminal.approval.card': 'claudeTerminal.approval.answer';
  'claudeTerminal.codeGraph.context': 'claudeTerminal.codeGraph.facts';
  'claudeTerminal.prompt.facts': 'claudeTerminal.prompt.facts';
  'claudeTerminal.botMode.check': 'claudeTerminal.botMode.verdict';
  'claudeTerminal.hook.observed': 'claudeTerminal.hook.projected';
}

/** The request of one kind, as the worker raises it. */
export type AgentHostRequestOf<K extends WorkerAgentHostRequestKind> = Extract<
  WorkerAgentHostActionRequest,
  { kind: K }
>;

/**
 * What a handler may answer for one kind: its own result, or a refusal
 * (`failure`; `unavailable` too for a helper route kept from the daemon).
 */
export type AgentHostResultOf<K extends WorkerAgentHostRequestKind> = Extract<
  WorkerAgentHostResult,
  {
    status:
      | AgentHostAnswerStatusByKind[K]
      | 'failure'
      | (K extends 'helper.route.resolve' ? 'unavailable' : never);
  }
>;

/**
 * Settles one request in process. `signal` aborts when the caller withdraws
 * the request or its deadline passes; a late answer applies to nothing.
 *
 * Refuse with `{ status: 'failure', message }`. The message reaches the
 * caller, so it is fixed text: never a key, token, path or file content. A
 * throw is a refusal too, and its error text is dropped.
 */
export type AgentHostSelfCustodyHandler<K extends WorkerAgentHostRequestKind> =
  (
    request: AgentHostRequestOf<K>,
    signal: AbortSignal,
  ) => Promise<AgentHostResultOf<K>>;

/**
 * The daemon's own answers, keyed by request kind. Leave a kind out to refuse
 * it. Compose maps from several modules by spreading them.
 */
export type AgentHostSelfCustodyHandlers = {
  readonly [K in WorkerAgentHostRequestKind]?: AgentHostSelfCustodyHandler<K>;
};
