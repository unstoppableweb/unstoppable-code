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
  // Lazy: observability pulls in the Codex runtime graph, which imports
  // callers of this module; a static import would create a cycle.
  void import('../observability')
    .then(({ getObservabilityService }) => {
      getObservabilityService().recordSessionDiagnostic(record);
    })
    .catch(() => undefined);
}

/** Records a drop. A diagnostic that cannot be recorded never changes delivery. */
export function recordChatEventDropped(
  drop: ChatEventDrop,
  record: (diagnostic: SessionDiagnosticRecord) => void = recordLazily,
): void {
  try {
    record(chatEventDroppedDiagnostic(drop));
  } catch {
    // Delivery decisions never depend on diagnostics.
  }
}
