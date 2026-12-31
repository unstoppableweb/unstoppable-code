import { isDeviceId } from '@canopy/protocol/device-relay';
import type { TelemetryDecisionAlert } from '@canopy/protocol/telemetry';
import { prisma } from '@/lib/prisma';
import { sendRunLifecyclePush } from '@/lib/push/run-lifecycle-notifier';
import { sendPushClearToUser } from '@/lib/push/push-service';

const FALLBACK_BOT_NAME = 'A Bot';

export interface DecisionAlertDelivery {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly sourceClientWorktreeId: string;
  readonly sourceRelayDeviceId: string | null;
  readonly alert: TelemetryDecisionAlert;
}

const waitingSince = (since: string): string => String(Date.parse(since));

async function clearDecisionAlert(
  userId: number,
  { decisionId, since }: TelemetryDecisionAlert,
): Promise<void> {
  const claim = await prisma.pushNotificationLog.findFirst({
    where: {
      userId,
      category: 'bot_decision',
      dedupeKey: { contains: decisionId },
    },
    select: { id: true },
  });
  if (claim === null) return;
  const result = await sendPushClearToUser(userId, {
    type: 'bot_decision_clear',
    decisionId,
    since: waitingSince(since),
  });
  if (result.retryable === true)
    throw new Error('retryable decision alert clear failure');
}

async function sendDecisionAlert(
  delivery: DecisionAlertDelivery,
): Promise<void> {
  const { alert, userId } = delivery;
  if (!isDeviceId(delivery.sourceRelayDeviceId)) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { decisionAlertsEnabled: true },
  });
  if (user?.decisionAlertsEnabled !== true) return;
  await sendRunLifecyclePush({
    userId,
    occurrence: {
      worktreeExternalId: delivery.worktreeExternalId,
      occurrenceId: JSON.stringify(['decision', alert.decisionId, alert.since]),
      occurredAt: alert.since,
    },
    dedupeKey: `decision:${alert.decisionId}:${alert.since}`,
    category: 'bot_decision',
    clientWorktreeId: delivery.sourceClientWorktreeId,
    clientChatId: alert.clientChatId,
    collapseKey: alert.decisionId,
    androidTag: [
      alert.decisionId,
      delivery.sourceRelayDeviceId,
      waitingSince(alert.since),
    ].join(':'),
    title: `${alert.botName.trim() || FALLBACK_BOT_NAME} needs a decision`,
    body: alert.title ?? '',
    data: {
      type: 'bot_decision',
      decisionId: alert.decisionId,
      computerId: delivery.sourceRelayDeviceId,
      since: waitingSince(alert.since),
    },
  });
}

export async function deliverDecisionAlerts(
  deliveries: readonly DecisionAlertDelivery[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const delivery of deliveries) {
    const { alert, userId } = delivery;
    try {
      if (alert.state === 'waiting') await sendDecisionAlert(delivery);
      else await clearDecisionAlert(userId, alert);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}
