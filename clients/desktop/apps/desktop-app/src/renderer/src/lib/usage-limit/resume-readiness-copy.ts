import { getModelCatalogProviderLabel } from '@canopy/ui-shared';
import { formatUsageLimitTimeLabel } from '@/lib/usage-limit-time-label';
import type { ResumeReadinessSummary } from './resume-availability';
import { interruptedWorkNouns } from './interrupted-work-copy';

function joinProviderLabels(summary: ResumeReadinessSummary): string {
  const labels = summary.waitingProviders.map(getModelCatalogProviderLabel);
  if (labels.length <= 2) return labels.join(' and ');
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

function waitingFor(summary: ResumeReadinessSummary): string {
  const resetNoun = summary.waitingProviders.length === 1 ? 'reset' : 'resets';
  return `waiting for ${joinProviderLabels(summary)} ${resetNoun}`;
}

function sharedResetSuffix(summary: ResumeReadinessSummary): string {
  if (summary.sharedWaitingResetMs === undefined) return '';
  const label = formatUsageLimitTimeLabel(summary.sharedWaitingResetMs);
  return label ? ` (${label})` : '';
}

export function interruptedSessionsHomeCopy(summary: ResumeReadinessSummary): {
  label: string;
  accessibleLabel: string;
} {
  const ready = {
    chats: summary.readyChatCount,
    pipelines: summary.readyPipelineCount,
  };
  let label: string;
  if (summary.waitingCount === 0) {
    label = `Resume ${interruptedWorkNouns(
      { chats: summary.chatCount, pipelines: summary.pipelineCount },
      'interrupted',
    )}`;
  } else if (summary.readyCount === 0) {
    label = `${interruptedWorkNouns({
      chats: summary.chatCount,
      pipelines: summary.pipelineCount,
    })} ${waitingFor(summary)}${sharedResetSuffix(summary)}`;
  } else {
    label = `Resume ${interruptedWorkNouns(ready)} · ${summary.waitingCount} ${waitingFor(summary)}${sharedResetSuffix(summary)}`;
  }
  return { label, accessibleLabel: label };
}

export function interruptedSessionHomeCopy(summary: ResumeReadinessSummary): {
  prefix?: string;
  suffix?: string;
} {
  return summary.waitingCount === 0
    ? { prefix: 'Resume' }
    : { suffix: `${waitingFor(summary)}${sharedResetSuffix(summary)}` };
}

export function resumeReadinessSummaryText(
  summary: ResumeReadinessSummary,
): string {
  if (summary.waitingCount === 0) {
    return summary.total === 1
      ? '1 ready now'
      : `All ${summary.total} ready now`;
  }
  return `${summary.readyCount} ready now · ${summary.waitingCount} ${waitingFor(summary)}`;
}

export function allWaitingResetSentence(
  summary: ResumeReadinessSummary,
  windowLabel: string | undefined,
  now: number,
): string | undefined {
  const [provider] = summary.waitingProviders;
  if (
    summary.readyCount !== 0 ||
    summary.waitingCount === 0 ||
    summary.waitingProviders.length !== 1 ||
    provider === undefined ||
    summary.sharedWaitingResetMs === undefined ||
    summary.sharedWaitingResetMs <= now
  ) {
    return undefined;
  }
  const time = formatUsageLimitTimeLabel(summary.sharedWaitingResetMs);
  if (!time) return undefined;
  const limit = windowLabel ? windowLabel.toLowerCase() : 'limit';
  return `${getModelCatalogProviderLabel(provider)}’s ${limit} resets at ${time}.`;
}
