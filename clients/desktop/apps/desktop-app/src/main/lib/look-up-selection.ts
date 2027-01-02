interface LookUpFrame {
  readonly frameToken: string;
  readonly top: { readonly frameToken: string } | null;
}

export interface LookUpContents {
  isDestroyed(): boolean;
  showDefinitionForSelection(): void;
  readonly mainFrame: { readonly frameToken: string };
  readonly opener: LookUpFrame | null;
}

export function lookUpSelectionTarget<T extends LookUpContents>(
  sender: T,
  focused: T | null,
): T {
  if (focused === null || focused === sender || focused.isDestroyed()) {
    return sender;
  }
  const openerTop = focused.opener?.top ?? null;
  return openerTop !== null &&
    openerTop.frameToken === sender.mainFrame.frameToken
    ? focused
    : sender;
}

export function lookUpSelection<T extends LookUpContents>(
  sender: T,
  focused: T | null,
  platform: NodeJS.Platform,
): void {
  if (platform !== 'darwin' || sender.isDestroyed()) return;
  lookUpSelectionTarget(sender, focused).showDefinitionForSelection();
}
