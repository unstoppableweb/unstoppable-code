import type { PipelineStatusReason } from '@canopy/execution-engine/types/pipeline';
import type { NativeAccountProvider } from '@canopy/desktop-shared/types';
import { markLimitReachedIn } from '../agents/claude-limit-login';
import {
  startQuotaObservation,
  whenQuotaSettled,
} from '../agents/ai-credits-quota-state';
import {
  getNativeAccountChangedAt,
  getNativeSubscriptionRestoredAt,
} from '../agents/native-account-change';

function nativeProvider(
  provider: PipelineStatusReason['provider'],
): NativeAccountProvider | null {
  if (provider === 'claude') return 'claude';
  if (provider === 'codex') return 'codex';
  return null;
}

export function nativeUsageLimitProvider(
  reason: PipelineStatusReason,
): NativeAccountProvider | null {
  if (reason.kind !== 'provider_usage_limit') return null;
  if (reason.account_scope !== 'native') return null;
  if (reason.account_proxy_connection_id !== undefined) return null;
  return nativeProvider(reason.provider);
}

function isAfterWatermark(
  detectedAt: number,
  watermark: number | undefined,
): boolean {
  return watermark === undefined || detectedAt > watermark;
}

export function latchNativeQuotaFromPipelineReasons(
  reasons: readonly PipelineStatusReason[] | undefined,
  projectId?: string,
): void {
  if (!reasons || reasons.length === 0) return;
  const now = Date.now();
  for (const reason of reasons) {
    const provider = nativeUsageLimitProvider(reason);
    if (provider === null) continue;
    if (reason.code === 'http_429' && reason.resets_at === undefined) continue;
    const detectedAt = Date.parse(reason.detected_at);
    if (!Number.isFinite(detectedAt)) continue;
    if (
      !isAfterWatermark(detectedAt, getNativeAccountChangedAt(provider)) ||
      !isAfterWatermark(detectedAt, getNativeSubscriptionRestoredAt(provider))
    ) {
      continue;
    }
    let resetsAt: number | undefined;
    if (reason.resets_at !== undefined) {
      resetsAt = Date.parse(reason.resets_at);
      if (!Number.isFinite(resetsAt) || resetsAt <= now) continue;
    }
    void markLimitReachedIn(
      projectId,
      'pipeline',
      provider,
      resetsAt,
      startQuotaObservation(detectedAt),
    );
  }
}

export async function latchNativeQuotaFromResumedReasons(
  reasons: readonly PipelineStatusReason[] | undefined,
  statusReasonIds: readonly string[] | undefined,
  projectId?: string,
): Promise<void> {
  const ids = new Set(statusReasonIds);
  latchNativeQuotaFromPipelineReasons(
    ids.size ? reasons?.filter((reason) => ids.has(reason.id)) : reasons,
    projectId,
  );
  await whenQuotaSettled();
}
