import {
  chatEventDroppedDiagnostic,
  chatEventTypeForDiagnostic,
  type ChatEventDrop,
  type ChatEventDropGate,
} from '@canopy/desktop-shared/node/lib/chat-event-drop-diagnostics';
import type { SessionDiagnosticRecord } from '../observability/service';

export {
  chatEventDroppedDiagnostic,
  chatEventTypeForDiagnostic,
  type ChatEventDrop,
  type ChatEventDropGate,
};

function recordLazily(record: SessionDiagnosticRecord): void {
  void import('../observability')
    .then(({ getObservabilityService }) => {
      getObservabilityService().recordSessionDiagnostic(record);
    })
    .catch(() => undefined);
}

export function recordChatEventDropped(
  drop: ChatEventDrop,
  record: (diagnostic: SessionDiagnosticRecord) => void = recordLazily,
): void {
  try {
    record(chatEventDroppedDiagnostic(drop));
  } catch {}
}
