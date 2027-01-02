import { useEffect, useRef } from 'react';
import { isWebCoreScope } from '../lib/chat-authority';
import { useChatStore } from '../stores/chatStore';

export const PRESENCE_REPORT_INTERVAL_MS = 60_000;

const PRESENCE_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const;

export function usePresenceReporter(): void {
  const selected = useChatStore((state) => state.selectedWorktree);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const lastReportedAtRef = useRef(new Map<string, number>());

  useEffect(() => {
    const report = (): void => {
      const selection = selectedRef.current;
      const current =
        selection && !isWebCoreScope(selection.projectId) ? selection : null;
      const key = current ? `${current.projectId}::${current.worktreeId}` : '';
      const now = Date.now();
      const last = lastReportedAtRef.current.get(key) ?? 0;
      if (now - last < PRESENCE_REPORT_INTERVAL_MS) {
        return;
      }
      lastReportedAtRef.current.set(key, now);
      window.api.telemetrySync.recordActivity(
        current?.projectId,
        current?.worktreeId,
      );
    };
    for (const event of PRESENCE_EVENTS) {
      document.addEventListener(event, report, {
        capture: true,
        passive: true,
      });
    }
    return (): void => {
      for (const event of PRESENCE_EVENTS) {
        document.removeEventListener(event, report, { capture: true });
      }
    };
  }, []);
}
