const CLASS_PHRASES: ReadonlyMap<string, string> = new Map([
  ['read', 'a read'],
  ['local-change', 'a local change'],
  ['external', 'an outside action'],
  ['merge', 'a merge'],
  ['send-message', 'a message'],
  ['share-settings-delete', 'a sharing, settings or delete change'],
  ['shell', 'a shell command'],
]);

export function botApprovalClassPhrase(actionClass: string): string {
  return CLASS_PHRASES.get(actionClass) ?? 'an action';
}
