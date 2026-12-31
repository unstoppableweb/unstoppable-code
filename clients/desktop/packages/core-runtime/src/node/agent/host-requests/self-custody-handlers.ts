import {
  CANOPY_AGENT_CUSTODY_MODES,
  type CanopyAgentCustodyMode,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostRequestKind,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';

export const AGENT_CUSTODY_MODES = CANOPY_AGENT_CUSTODY_MODES;
export type AgentCustodyMode = CanopyAgentCustodyMode;

export interface AgentHostAnswerStatusByKind {
  'helper.policy.check': 'policy';
  'helper.route.resolve': 'route';
  'helper.route.release': 'released';
  'helper.route.waitForQuota': 'quota.ready';
  'chatTurn.mainHosted.history': 'chatTurn.mainHosted.history';
  'chatTurn.mainHosted.capabilities': 'chatTurn.mainHosted.capabilities';
  'chatTurn.mainHosted.steer': 'chatTurn.mainHosted.steer';
  'chatTurn.mainHosted.stop': 'chatTurn.mainHosted.stop';
  'chatTurn.mainHosted.offer': 'chatTurn.mainHosted.offer';
  'owner.voice.pairing': 'voice.pairing';
  'owner.claudeMod.surfacePush': 'claudeMod.pushed';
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
  'owner.promptSuggestion.offer': 'promptSuggestion.taken';
  'owner.interface.fileCommentsChanged': 'interface.fileCommentsAnnounced';
  'owner.interface.planCommentsChanged': 'interface.planCommentsAnnounced';
  'owner.interface.showFiles': 'interface.filesShown';
  'owner.turn.capabilities': 'turn.capabilities';
  'owner.appTool.run': 'appTool.ran';
  'owner.turn.mcpServers.release': 'turn.mcpServers.released';
  'owner.agentSecrets': 'agentSecrets.answered';
  'owner.botTool.run': 'botTool.ran';
  'owner.turn.modelGateway': 'turn.modelGateway';
  'owner.visual.render': 'visual.rendered';
  'owner.delegate.agentItems': 'delegate.agentItems';
  'owner.turn.shellVariables': 'turn.shellVariables';
  'owner.openCode.signIn': 'openCode.signIn';
  'owner.copilot.signIn': 'copilot.signIn';
  'owner.cursor.feedback': 'cursor.feedback';
}

export type AgentHostRequestOf<K extends WorkerAgentHostRequestKind> = Extract<
  WorkerAgentHostActionRequest,
  { kind: K }
>;

export type AgentHostResultOf<K extends WorkerAgentHostRequestKind> = Extract<
  WorkerAgentHostResult,
  {
    status:
      | AgentHostAnswerStatusByKind[K]
      | 'failure'
      | (K extends 'helper.route.resolve' ? 'unavailable' : never);
  }
>;

export type AgentHostSelfCustodyHandler<K extends WorkerAgentHostRequestKind> =
  (
    request: AgentHostRequestOf<K>,
    signal: AbortSignal,
  ) => Promise<AgentHostResultOf<K>>;

export type AgentHostSelfCustodyHandlers = {
  readonly [K in WorkerAgentHostRequestKind]?: AgentHostSelfCustodyHandler<K>;
};
