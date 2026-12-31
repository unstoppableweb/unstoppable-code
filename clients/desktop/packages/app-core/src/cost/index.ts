import type {
  CostChatRequest,
  CostChatView,
  CostPipelineRunRequest,
  CostRefreshReceipt,
  CostRefreshRequest,
  CostScopeRef,
  CostScopeRequest,
  CostScopeView,
  CostUpdatedEvent,
  CostViewResult,
  PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import type { Unsubscribe } from '../events/domain-events';

export interface CostClient {
  getScope(request: CostScopeRequest): Promise<CostViewResult<CostScopeView>>;
  getChat(request: CostChatRequest): Promise<CostViewResult<CostChatView>>;
  getPipelineRun(
    request: CostPipelineRunRequest,
  ): Promise<CostViewResult<PipelineRunCostView>>;
  refresh(
    request: CostRefreshRequest,
  ): Promise<CostViewResult<CostRefreshReceipt>>;
  watchScope(scope: CostScopeRef): Unsubscribe;
  subscribeUpdates(handler: (event: CostUpdatedEvent) => void): Unsubscribe;
}

export interface CostSubagentTarget {
  readonly chatId: string;
  readonly subagentId: string;
  readonly kind: 'claude_task' | 'codex_agent' | 'delegation';
}

export interface CostNavigator {
  readonly openSessionBreakdown?: (scope: CostScopeRef, chatId: string) => void;
  readonly openPipelineRun?: (scope: CostScopeRef, executionId: string) => void;
  readonly openSubagent?: (
    scope: CostScopeRef,
    target: CostSubagentTarget,
  ) => void;
  readonly openChat?: (scope: CostScopeRef, chatId: string) => void;
  readonly openCostPanel?: (scope: CostScopeRef) => void;
  readonly openPipelineJob?: (
    scope: CostScopeRef,
    executionId: string,
    jobId: string,
  ) => void;
}
