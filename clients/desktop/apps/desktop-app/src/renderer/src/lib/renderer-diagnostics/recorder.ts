import type {
  ChatEvent,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import type { RendererDiagnosticsAggregator } from './aggregator';

let active: RendererDiagnosticsAggregator | null = null;

export function setActiveRendererDiagnostics(
  aggregator: RendererDiagnosticsAggregator | null,
): void {
  active = aggregator;
}

export function recordChatStateApplied(
  event: ChatStateChangedEvent,
  startedAt: number,
): void {
  if (active === null) return;
  active.recordChatState(event, startedAt, performance.now() - startedAt);
}

export function recordChatEventApplied(
  event: ChatEvent,
  startedAt: number,
): void {
  if (active === null) return;
  active.recordChatEvent(event, startedAt, performance.now() - startedAt);
}

export function recordTerminalOutputApplied(
  terminalId: string,
  seq: number,
  startedAt: number,
): void {
  if (active === null) return;
  active.recordTerminalOutput(
    terminalId,
    seq,
    startedAt,
    performance.now() - startedAt,
  );
}
