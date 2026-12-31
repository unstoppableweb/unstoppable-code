import type { SpaceNotificationClass } from '@canopy/protocol/space-notifications';
import type {
  ExecutionEvent,
  PipelineStatusReasonKind,
} from '@canopy/execution-engine/types/pipeline';
import { getToastType } from './get-toast-type';

const ATTENTION_PAUSE_REASONS: ReadonlySet<PipelineStatusReasonKind> =
  new Set<PipelineStatusReasonKind>([
    'provider_sign_in',
    'input_required',
    'action_paused',
    'provider_authentication_required',
    'provider_usage_limit',
  ]);

export function getPipelineNotificationClass(
  event: ExecutionEvent,
): SpaceNotificationClass | null {
  const toastType = getToastType(event);
  if (toastType === null) return null;
  if (toastType === 'error') return 'failure';
  if (toastType === 'success') return 'routine';
  const needsUser =
    (event.state.status_reasons ?? []).some((reason) =>
      ATTENTION_PAUSE_REASONS.has(reason.kind),
    ) ||
    (event.state.pending_pauses ?? []).some((pause) => pause.kind === 'input');
  return needsUser ? 'attention' : 'routine';
}
