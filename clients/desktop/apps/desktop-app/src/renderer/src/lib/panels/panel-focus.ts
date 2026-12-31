export function focusPanelGroupElement(
  doc: Document,
  groupId: string,
): boolean {
  try {
    const group = doc.querySelector(`[data-testid="panel-group-${groupId}"]`);
    if (!group) {
      return false;
    }
    const target =
      group.querySelector('[role="tab"][tabindex="0"]') ??
      group.querySelector('button');
    if (target instanceof HTMLElement) {
      target.focus();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function schedulePanelGroupFocus(doc: Document, groupId: string): void {
  if (typeof setTimeout !== 'function') {
    return;
  }
  setTimeout((): void => {
    focusPanelGroupElement(doc, groupId);
  }, 0);
}
