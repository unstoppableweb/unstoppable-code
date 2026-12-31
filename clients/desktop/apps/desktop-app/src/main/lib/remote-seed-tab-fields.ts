/**
 * The seeded tab fields another computer may set (CAN-8827): what its create
 * or settings patch can already set, plus the tab's identity and messages.
 * Everything else in a seed is this computer's own record.
 */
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

/** Drops every field of `seed` another computer may not set (CAN-8827). */
export function keepRemoteSeedFields<T extends object>(seed: T): T {
  for (const key of Object.keys(seed))
    if (!REMOTE_SEED_TAB_FIELDS.has(key)) Reflect.deleteProperty(seed, key);
  return seed;
}
