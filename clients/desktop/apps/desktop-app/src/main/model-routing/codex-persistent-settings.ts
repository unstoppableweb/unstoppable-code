import { isDeepStrictEqual } from 'node:util';
import { predictCodexSpeedRouteFacts } from '@canopy/core-runtime/node/agent/providers/codex';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { supportsCodexPersistentEffort } from '@canopy/execution-engine/lib/codex-speed-availability';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import { isCodexPersistentSendRoute } from '../lib/codex-persistent-route';
import {
  getCodexSpeedCatalogSnapshot,
  readCodexSpeedCatalog,
} from './codex-account-models';

type Selection = Pick<
  ChatSendMessageRequest,
  | 'model'
  | 'providerType'
  | 'executionHarness'
  | 'modelSelectionMode'
  | 'aiCreditsRouting'
  | 'subscriptionBillingOverride'
>;

export class PersistentSettingsRefusal extends Error {
  constructor(
    message = "Couldn't confirm Persistent for this model and account. Choose another effort level.",
  ) {
    super(message);
  }
}

export function assertPersistentSelection(selection: Selection): void {
  if (resolveChatMessagingRoute()() === 'daemon')
    throw new PersistentSettingsRefusal();
  if (selection.modelSelectionMode === 'auto')
    throw new PersistentSettingsRefusal(
      'Choose another effort level before using Auto.',
    );
  if (!isCodexPersistentSendRoute(selection))
    throw new PersistentSettingsRefusal(
      'Choose a specific Codex model to use Persistent.',
    );
}

/** Do provider I/O outside the chat serializer. Only the synchronous check
 * runs against the actual transaction and again at durable publication. */
export async function preparePersistentSettings(
  scope: { projectId: string; worktreeId: string },
  chatId: string | undefined,
  selection: Selection,
): Promise<(current?: Selection) => void> {
  assertPersistentSelection(selection);
  const {
    model,
    executionHarness,
    aiCreditsRouting,
    subscriptionBillingOverride,
  } = selection;
  const { generation } = getCodexSpeedCatalogSnapshot();
  const auth = await import('../auth/provider-auth-state');
  const previousAccount =
    auth.peekProviderAccountIdentity('codex')?.providerAccountKey;
  const status = await auth.getCachedCodexAuthStatusObserved(
    'persistent-chat-settings',
  );
  if (!status.authenticated || status.probeFailed)
    throw new PersistentSettingsRefusal();
  const account = auth.peekProviderAccountIdentity('codex')?.providerAccountKey;
  if (previousAccount !== undefined && account !== previousAccount)
    throw new PersistentSettingsRefusal();
  const route = await predictCodexSpeedRouteFacts({
    ownerScope: {
      kind: 'work',
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
    },
    workspaceId: scope.projectId,
    model: model ?? null,
    modelSelection: 'explicit',
    executionHarness,
    aiCreditsRouting,
    subscriptionBillingOverride,
  });
  if (route.routeProfile !== 'codex-native' || route.runtimeModel !== model)
    throw new PersistentSettingsRefusal();
  const evidence = await readCodexSpeedCatalog();
  if (
    evidence.generation !== generation ||
    !supportsCodexPersistentEffort(evidence, route, Date.now())
  )
    throw new PersistentSettingsRefusal();
  const verify = (current: Selection = selection): void => {
    // The pin can materialize an implicit Codex provider or harness.
    // Both representations must still resolve to the native Codex pair.
    assertPersistentSelection(current);
    const catalog = getCodexSpeedCatalogSnapshot();
    if (
      current.model !== model ||
      current.subscriptionBillingOverride !== subscriptionBillingOverride ||
      !isDeepStrictEqual(current.aiCreditsRouting, aiCreditsRouting) ||
      auth.peekFreshProviderNativeAuthAvailability().codex !== true ||
      auth.peekProviderAccountIdentity('codex')?.providerAccountKey !==
        account ||
      catalog.generation !== generation ||
      !supportsCodexPersistentEffort(catalog, route, Date.now())
    )
      throw new PersistentSettingsRefusal();
  };
  verify();
  return verify;
}
