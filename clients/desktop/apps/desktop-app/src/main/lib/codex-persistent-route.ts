import {
  getExecutionHarnessForModel,
  getProviderForModel,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
export function isCodexPersistentSendRoute(
  route: Pick<
    ChatSendMessageRequest,
    'providerType' | 'executionHarness' | 'model'
  >,
): boolean {
  if (!route.model) return false;
  const provider = getProviderForModel(route.model) ?? route.providerType;
  if (provider !== 'codex') return false;
  const harness =
    route.executionHarness ?? getExecutionHarnessForModel(route.model);
  return (
    (route.providerType === undefined || route.providerType === 'codex') &&
    (harness === undefined || harness === 'codex')
  );
}
