import type { AgentAuditEntry } from '@canopy/desktop-shared/types';

type ObservedCostReason = NonNullable<
  AgentAuditEntry['observedCost']
>['reason'];

const REQUESTED_SPEED_LABELS: ReadonlyMap<string, string> = new Map([
  ['priority', 'Fast'],
  ['fast', 'Fast'],
  ['ultrafast', 'Ultra fast'],
]);

const REGULAR_SERVICE_TIERS: ReadonlySet<string> = new Set([
  'default',
  'standard',
]);

export function observedCostUnavailableMessage(
  reason: ObservedCostReason,
  serviceTier?: string,
): string {
  switch (reason) {
    case 'model_not_priced':
      return 'Cost unavailable: no published API pricing basis for this Codex model.';
    case 'pricing_unavailable':
      return 'Cost unavailable: pricing data could not be loaded.';
    case 'billable_tool_pricing_unavailable':
      return 'Cost partially unavailable: billable tool pricing could not be loaded.';
    case 'unsupported_fast_pricing':
      return 'Cost unavailable: Fast mode pricing is not published for this model.';
    case 'unsupported_service_tier': {
      const speed =
        serviceTier === undefined
          ? undefined
          : REQUESTED_SPEED_LABELS.get(serviceTier);
      return `Cost unavailable: pricing data has no rates for ${speed ?? 'the requested speed'}.`;
    }
    default:
      return 'Cost unavailable: cost could not be determined for this Codex turn.';
  }
}

function observedCostPartiallyUnavailableMessage(
  reason: ObservedCostReason,
  serviceTier?: string,
): string {
  switch (reason) {
    case 'model_not_priced':
      return 'Cost partially unavailable: no published API pricing basis for this Codex model.';
    default:
      return observedCostUnavailableMessage(reason, serviceTier);
  }
}

export interface RequestedSpeedDisplay {
  requested: string;
  actual: string;
}

export function formatRequestedSpeed(
  entry: AgentAuditEntry,
): RequestedSpeedDisplay | null {
  const serviceTier = entry.serviceTier;
  if (!serviceTier || REGULAR_SERVICE_TIERS.has(serviceTier)) {
    return null;
  }
  return {
    requested: `Requested ${REQUESTED_SPEED_LABELS.get(serviceTier) ?? serviceTier}`,
    actual: 'Actual tier unreported',
  };
}

export function formatAuditCostLabel(entry: AgentAuditEntry): string | null {
  if (entry.modelGatewayRouted === true) {
    return null;
  }
  const requestedTier = entry.observedCost?.serviceTier ?? entry.serviceTier;
  if (entry.observedCost?.status === 'partially_priced') {
    return observedCostPartiallyUnavailableMessage(
      entry.observedCost.reason,
      requestedTier,
    );
  }
  if (entry.observedCost?.status === 'unpriced') {
    return observedCostUnavailableMessage(
      entry.observedCost.reason,
      requestedTier,
    );
  }
  if (typeof entry.totalCostUsd === 'number' && entry.totalCostUsd > 0) {
    return `$${entry.totalCostUsd.toFixed(4)}`;
  }
  if (entry.provider === 'codex' || entry.provider === 'ollama') {
    return 'Cost N/A';
  }
  return null;
}

export function escapeCsvField(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function entriesToCsv(entries: AgentAuditEntry[]): string {
  const headers = [
    'Started At',
    'Completed At',
    'Duration (ms)',
    'Event Type',
    'Label',
    'Status',
    'Provider',
    'Chat Mode',
    'Model',
    'Input Tokens',
    'Output Tokens',
    'Cache Read Tokens',
    'Cache Creation Tokens',
    'Total Cost (USD)',
    'Observed Cost Status',
    'Observed Cost Reason',
    'Token Cost (USD)',
    'Non-Token Cost (USD)',
    'Pricing Basis',
    'AI Credits Routed',
    'Messages',
    'Assistant Messages',
    'Tool Uses',
    'Sub-Agents',
    'Error',
    'Project ID',
    'Worktree ID',
    'Chat ID',
    'Session ID',
    'Repo ID',
    'Repo Label',
    'Pipeline Execution ID',
    'Job ID',
    'Step ID',
    'Attempt',
  ];

  const rows = entries.map((entry) =>
    [
      entry.startedAt,
      entry.completedAt ?? '',
      entry.durationMs !== undefined ? String(entry.durationMs) : '',
      entry.eventType,
      entry.label,
      entry.status,
      entry.provider,
      entry.chatMode ?? '',
      entry.model ?? '',
      String(entry.tokens.input),
      String(entry.tokens.output),
      String(entry.tokens.cacheReadInputTokens),
      String(entry.tokens.cacheCreationInputTokens),
      entry.modelGatewayRouted !== true &&
      entry.observedCost?.status !== 'unpriced' &&
      entry.totalCostUsd !== undefined
        ? entry.totalCostUsd.toFixed(6)
        : '',
      entry.modelGatewayRouted !== true
        ? (entry.observedCost?.status ?? '')
        : '',
      entry.modelGatewayRouted !== true
        ? (entry.observedCost?.reason ?? '')
        : '',
      entry.modelGatewayRouted !== true &&
      entry.observedCost?.tokenUsd !== undefined
        ? entry.observedCost.tokenUsd.toFixed(6)
        : '',
      entry.modelGatewayRouted !== true &&
      entry.observedCost?.nonTokenUsd !== undefined
        ? entry.observedCost.nonTokenUsd.toFixed(6)
        : '',
      entry.modelGatewayRouted !== true
        ? (entry.observedCost?.pricingBasis ?? '')
        : '',
      entry.aiCreditsRouted && !entry.modelGatewayRouted ? 'Yes' : '',
      String(entry.messageCount),
      String(entry.assistantMessageCount),
      String(entry.toolUseCount),
      String(entry.subAgentCount),
      entry.error ?? '',
      entry.projectId ?? '',
      entry.worktreeId ?? '',
      entry.chatId ?? '',
      entry.sdkSessionId ?? '',
      entry.repoId ?? '',
      entry.repoLabel ?? '',
      entry.pipelineExecutionId ?? '',
      entry.jobId ?? '',
      entry.stepId ?? '',
      entry.attempt !== undefined ? String(entry.attempt) : '',
    ]
      .map(escapeCsvField)
      .join(','),
  );

  return [headers.join(','), ...rows].join('\n');
}
