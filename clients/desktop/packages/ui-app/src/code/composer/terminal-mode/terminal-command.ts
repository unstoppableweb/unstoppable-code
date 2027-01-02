export function isTerminalDraft(draftText: string): boolean {
  return draftText.replace(/^\s+/, '').startsWith('!');
}

export function terminalDraftBody(draftText: string): string {
  return draftText.replace(/^\s*!\s*/, '');
}

export function terminalDraftCommand(draftText: string): string {
  if (!isTerminalDraft(draftText)) return '';
  const firstLine = terminalDraftBody(draftText).split(/\r?\n/, 1)[0];
  return firstLine?.trim() ?? '';
}
