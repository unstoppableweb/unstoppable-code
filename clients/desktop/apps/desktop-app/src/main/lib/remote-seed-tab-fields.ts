const REMOTE_SEED_TAB_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'createdAt',
  'messages',
  'title',
  'customTitle',
  'providerType',
  'model',
  'defaultStampModel',
  'modelConfig',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'billingExplicitlyChosen',
  'thinkingLevel',
  'codexFastModeEnabled',
  'planMode',
  'proposalMode',
  'pluginSelections',
  'deferredToolsAllowed',
  'interfaceMode',
  'selectedRepoId',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'unread',
  'pinned',
  'attentionDismissedAt',
  'autoArchive',
  'scheduledSendDraft',
]);

export function keepRemoteSeedFields<T extends object>(seed: T): T {
  for (const key of Object.keys(seed))
    if (!REMOTE_SEED_TAB_FIELDS.has(key)) Reflect.deleteProperty(seed, key);
  return seed;
}
