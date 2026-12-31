/**
 * Bot modes S6/S7 (CAN-10157, CAN-10159): the fixed words for each action
 * class a Bot mode can hold for approval. The Bot's notices, the gate's
 * refusals and the "Waiting for you" row all name a held call with these
 * words, never with the stored call. Pure and browser-safe.
 */
const CLASS_PHRASES: ReadonlyMap<string, string> = new Map([
  ['read', 'a read'],
  ['local-change', 'a local change'],
  ['external', 'an outside action'],
  ['merge', 'a merge'],
  ['send-message', 'a message'],
  ['share-settings-delete', 'a sharing, settings or delete change'],
  ['shell', 'a shell command'],
]);

/** The words for `actionClass`; an unknown class reads as "an action". */
export function botApprovalClassPhrase(actionClass: string): string {
  return CLASS_PHRASES.get(actionClass) ?? 'an action';
}
