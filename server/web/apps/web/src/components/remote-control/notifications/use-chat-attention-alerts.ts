'use client';

// Alerts for a cloud chat that waits on the user (CAN-5656): the desktop's
// unread-chat toast and OS notification, as the web's toast and browser
// notification. A request raises them as the desktop decides
// (`chatAttentionDelivery`); its settle, or its expiry, withdraws them.

import { useEffect, useRef } from 'react';
import { CHAT_LABEL } from '@canopy/protocol';
import type { CloudAttentionRealtimeSignal } from '@canopy/protocol/realtime';
import {
  chatAttentionDelivery,
  getUnreadChatFallbackMessage,
  getUnreadChatLabel,
} from '@canopy/ui-shared/lib';
import {
  requestBrowserNotificationPermissionOnNextGesture,
  showBrowserNotification,
  type ShownBrowserNotification,
} from '@/lib/notifications/browser-notification';
import type { ToastStore } from './toast-store';

/** setTimeout's ceiling; an expiry further out is withdrawn by its settle. */
const MAX_TIMER_MS = 2_147_483_647;

export type SubscribeChatAttention = (
  listener: (signal: CloudAttentionRealtimeSignal) => void,
) => () => void;

export interface ChatAttentionHost {
  /** The chat's title and project name, when the page lists the chat. */
  readonly describe: (chatExternalId: string) => {
    readonly title: string | undefined;
    readonly workspaceName: string | undefined;
  };
  /** Whether the chat is what the page shows right now. */
  readonly isChatInView: (chatExternalId: string) => boolean;
  readonly openChat: (chatExternalId: string) => void;
}

interface RaisedAlert {
  readonly toastId: string | null;
  readonly notification: ShownBrowserNotification | null;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

export function useChatAttentionAlerts(
  subscribe: SubscribeChatAttention | undefined,
  toastStore: ToastStore,
  host: ChatAttentionHost,
): void {
  const hostRef = useRef(host);
  useEffect(() => {
    hostRef.current = host;
  });
  useEffect(() => {
    if (subscribe === undefined) return undefined;
    const raised = new Map<string, RaisedAlert>();
    const withdraw = (interactionId: string): void => {
      const alert = raised.get(interactionId);
      if (alert === undefined) return;
      raised.delete(interactionId);
      if (alert.toastId !== null) toastStore.dismiss(alert.toastId);
      alert.notification?.close();
      if (alert.timer !== undefined) clearTimeout(alert.timer);
    };
    const unsubscribe = subscribe((signal): void => {
      const { interactionId, chatId } = signal;
      if (signal.state === 'resolved') {
        withdraw(interactionId);
        return;
      }
      if (raised.has(interactionId)) return;
      const expiresInMs =
        signal.expiresAt === null
          ? null
          : Date.parse(signal.expiresAt) - Date.now();
      // A replayed request that already expired needs nobody now.
      if (expiresInMs !== null && !(expiresInMs > 0)) return;
      const current = hostRef.current;
      const delivery = chatAttentionDelivery({
        chatInView: current.isChatInView(chatId),
        windowFocused: document.hasFocus(),
      });
      if (!delivery.toast && !delivery.systemNotification) return;
      const chat = current.describe(chatId);
      const message = getUnreadChatFallbackMessage({
        reason: signal.kind,
        chatLabel: getUnreadChatLabel(chat.title),
        worktreeName: chat.workspaceName,
        isAppAdvisor: false,
      });
      const open = (): void => hostRef.current.openChat(chatId);
      raised.set(interactionId, {
        toastId: delivery.toast
          ? toastStore.add({
              type: 'info',
              message,
              // It names the user's chat and project.
              blockMessageFromReplay: true,
              openTarget: open,
            })
          : null,
        notification: delivery.systemNotification
          ? showBrowserNotification({
              title: CHAT_LABEL,
              body: message,
              tag: `cloud-attention:${interactionId}`,
              onClick: open,
            })
          : null,
        timer:
          expiresInMs === null
            ? undefined
            : setTimeout(
                () => withdraw(interactionId),
                Math.min(expiresInMs, MAX_TIMER_MS),
              ),
      });
      requestBrowserNotificationPermissionOnNextGesture();
    });
    return (): void => {
      unsubscribe();
      for (const interactionId of Array.from(raised.keys()))
        withdraw(interactionId);
    };
  }, [subscribe, toastStore]);
}
