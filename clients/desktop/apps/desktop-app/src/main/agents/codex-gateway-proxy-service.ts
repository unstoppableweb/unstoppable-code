/*
 * Forwarder kept so `main/index.ts` keeps its import paths (CAN-9909, agents
 * move PR 5). The service now lives in
 * `@canopy/desktop-shared/node/agent/providers/codex`; main reaches it through
 * the core-runtime port. PR 8 deletes this forwarder with index.ts's
 * in-process composition.
 */
export {
  getCodexGatewayProxyService,
  setCodexGatewayProxyDiagnosticSink,
} from '@canopy/core-runtime/node/agent/providers/codex';
