import {
  CodexGatewayProxyService as PortableGatewayProxy,
  type CodexGatewayProxyServiceOptions,
} from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';

export * from '@canopy/core-runtime/node/model-broker/gateway-proxy';

/** Host retains its session failure sink; the broker is host independent. */
export class CodexGatewayProxyService extends PortableGatewayProxy {
  constructor(options: CodexGatewayProxyServiceOptions = {}) {
    super({
      ...options,
      recordSessionProxyFailure: (sessionKey, failure) =>
        codexProviderHostPort().aiCredits.recordSessionProxyFailure(
          sessionKey,
          failure,
        ),
      recordSessionStreamOutcome: (sessionKey, outcome) =>
        codexProviderHostPort().aiCredits.recordSessionStreamOutcome(
          sessionKey,
          outcome,
        ),
    });
  }
}

let singleton: CodexGatewayProxyService | null = null;
export function getCodexGatewayProxyService(): CodexGatewayProxyService {
  singleton ??= new CodexGatewayProxyService();
  return singleton;
}
