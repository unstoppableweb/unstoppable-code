'use client';

import { useEffect } from 'react';
import { isBehindModal } from '@canopy/ui-app/find';
import {
  getActivePanelId,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { requestTerminalSpawn } from '@canopy/ui-app/terminal-core';
import { createCloudTerminalPanel } from './terminal-panel-creation';
import {
  cloudTerminalScopeFor,
  findCloudTerminalPanel,
  requestSelectedTerminalPanelFocus,
} from './terminal-panel-activation';
import {
  isPanelCommandAvailable,
  matchesPanelShortcutBinding,
  PANEL_SHORTCUT_BINDINGS,
  runPanelCommand,
} from '@canopy/ui-app/panel-commands';

interface ClosestCapableTarget extends EventTarget {
  closest(selector: string): Element | null;
}

function hasClosest(
  target: EventTarget | null,
): target is ClosestCapableTarget {
  return (
    typeof target === 'object' &&
    target !== null &&
    'closest' in target &&
    typeof target.closest === 'function'
  );
}

export function isRemoteControlPanelShortcutEditableTarget(
  target: EventTarget | null,
): boolean {
  return (
    hasClosest(target) &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [data-slate-editor]',
    ) !== null
  );
}

export function isRemoteControlPanelOverlayOpen(
  doc: Document,
  target: EventTarget | null = null,
  actingPanelId: string | null = null,
): boolean {
  return (
    isBehindModal(target, doc, actingPanelId) ||
    doc.querySelector(
      '[role="dialog"]:not([aria-modal="true"]), [role="menu"], [data-testid="panel-add-menu"]',
    ) !== null
  );
}

export function handleRemoteControlPanelShortcutKeyDown(
  event: KeyboardEvent,
  worktreeKey: string,
  terminalEnabled = false,
): void {
  if (
    event.defaultPrevented ||
    isRemoteControlPanelOverlayOpen(
      event.view?.document ?? document,
      event.target,
      getActivePanelId(worktreeKey),
    )
  ) {
    return;
  }
  const isEditableTarget = isRemoteControlPanelShortcutEditableTarget(
    event.target,
  );

  if (
    event.code === 'Backquote' &&
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing &&
    !isEditableTarget
  ) {
    if (!terminalEnabled) return;
    const existing = findCloudTerminalPanel(worktreeKey);
    if (event.shiftKey || !existing)
      createCloudTerminalPanel(worktreeKey, existing?.groupId);
    else {
      usePanelLayoutStore
        .getState()
        .selectTab(worktreeKey, existing.groupId, existing.tab.panelId);
      requestTerminalSpawn({
        ...cloudTerminalScopeFor(worktreeKey),
        mode: 'ensure',
      });
      requestSelectedTerminalPanelFocus(
        worktreeKey,
        existing.groupId,
        existing.tab.panelId,
      );
    }
    event.preventDefault();
    return;
  }

  const binding = PANEL_SHORTCUT_BINDINGS.find(
    (candidate) =>
      (candidate.editableSafe === true || !isEditableTarget) &&
      matchesPanelShortcutBinding(event, candidate),
  );
  if (binding === undefined) return;

  if (!isPanelCommandAvailable(binding.id, worktreeKey)) return;

  event.preventDefault();
  runPanelCommand(binding.id, worktreeKey);
}

export function useRemoteControlPanelShortcuts(
  worktreeKey: string,
  terminalEnabled = false,
): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      handleRemoteControlPanelShortcutKeyDown(
        event,
        worktreeKey,
        terminalEnabled,
      );
    };
    window.addEventListener('keydown', handleKeyDown);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [worktreeKey, terminalEnabled]);
}
