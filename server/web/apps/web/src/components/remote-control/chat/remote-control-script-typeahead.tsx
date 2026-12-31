'use client';

import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useState,
  type ForwardedRef,
  type JSX,
  type RefObject,
} from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { useCanopyClient } from '@canopy/app-state';
import { TerminalModeLabel } from '@canopy/ui-shared';
import {
  isTerminalDraft,
  useTerminalComposerMode,
} from '@canopy/ui-app/code/composer/terminal-mode';
import { runCommandInTerminal } from '@canopy/ui-app/script-actions/run-command-in-terminal';
import {
  caretOnFirstLine,
  ScriptTypeaheadMenu,
  useScriptTypeahead,
  type ComposerCaretRange,
  type ScriptTypeaheadKeyEvent,
} from '@canopy/ui-app/script-actions/typeahead';

export interface RemoteControlScriptActionsTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly selectedRepoId?: string | null;
  readonly multiRepo?: boolean;
}

export function remoteControlScriptActionsTarget({
  capabilities,
  workspaceLocalId,
  worktreeLocalId,
  writable,
  selectedRepoId,
  multiRepo,
}: {
  readonly capabilities: CanopyCapabilities;
  readonly workspaceLocalId: string | undefined;
  readonly worktreeLocalId: string | undefined;
  readonly writable: boolean;
  readonly selectedRepoId?: string | null;
  readonly multiRepo?: boolean;
}): RemoteControlScriptActionsTarget | null {
  if (
    capabilities.terminalPty !== true ||
    capabilities.scriptActions !== true ||
    !writable ||
    !workspaceLocalId ||
    !worktreeLocalId
  )
    return null;
  return {
    projectId: workspaceLocalId,
    worktreeId: worktreeLocalId,
    ...(selectedRepoId ? { selectedRepoId } : {}),
    ...(multiRepo === undefined ? {} : { multiRepo }),
  };
}

export interface RemoteControlScriptTypeaheadHandle {
  readonly handleKeyDown: (event: ScriptTypeaheadKeyEvent) => boolean;
  readonly onSelectionChange: () => void;
  readonly send: () => Promise<boolean>;
}

export interface RemoteControlScriptTypeaheadProps {
  readonly target: RemoteControlScriptActionsTarget;
  readonly draftText: string;
  readonly getSelection: () => ComposerCaretRange | null | undefined;
  readonly replaceDraft: (text: string) => void;
  readonly onSent: () => void;
  readonly anchorRef: RefObject<HTMLElement | null>;
}

function RemoteControlScriptTypeaheadInner(
  {
    target,
    draftText,
    getSelection,
    replaceDraft,
    onSent,
    anchorRef,
  }: RemoteControlScriptTypeaheadProps,
  ref: ForwardedRef<RemoteControlScriptTypeaheadHandle>,
): JSX.Element | null {
  const client = useCanopyClient();
  const [, setSelectionRevision] = useState(0);
  const typeahead = useScriptTypeahead({
    available: true,
    terminalMode: isTerminalDraft(draftText),
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    selectedRepoId: target.selectedRepoId ?? null,
    ...(target.multiRepo === undefined ? {} : { multiRepo: target.multiRepo }),
    draftText,
    caretOnFirstLine: caretOnFirstLine(getSelection()),
    replaceDraft,
  });
  const terminal = useTerminalComposerMode({
    draftText,
    enabled: typeahead.enabled,
    runInTerminal: async (command) => {
      const submission = await typeahead.resolveSubmission();
      const repoId =
        submission.kind === 'script'
          ? submission.selectedRepoId
          : (target.selectedRepoId ?? undefined);
      await runCommandInTerminal({
        client,
        spawn: {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          ...(repoId ? { selectedRepoId: repoId } : {}),
          ...(submission.kind === 'script' && submission.relativeCwd
            ? { relativeCwd: submission.relativeCwd }
            : {}),
          cols: 80,
          rows: 24,
        },
        command: submission.kind === 'script' ? submission.command : command,
      });
    },
    onSent: () => {
      typeahead.reset();
      onSent();
    },
  });

  const onSelectionChange = useCallback((): void => {
    setSelectionRevision((revision) => revision + 1);
  }, []);
  useImperativeHandle(
    ref,
    (): RemoteControlScriptTypeaheadHandle => ({
      handleKeyDown: (event) => {
        if (typeahead.handleKeyDown(event)) return true;
        if (
          terminal.active &&
          event.key === 'Enter' &&
          !event.shiftKey &&
          !event.metaKey &&
          event.isComposing !== true &&
          event.nativeEvent?.isComposing !== true
        ) {
          event.preventDefault();
          void terminal.send();
          return true;
        }
        return false;
      },
      onSelectionChange,
      send: async () => {
        if (!terminal.active) return false;
        await terminal.send();
        return true;
      },
    }),
    [onSelectionChange, terminal, typeahead],
  );

  if (!typeahead.enabled) return null;
  return (
    <>
      <ScriptTypeaheadMenu
        typeahead={typeahead}
        anchorRef={anchorRef}
        dataTestIdPrefix="remote-control-chat-scripts"
      />
      {terminal.active ? (
        <div
          className="flex px-3 pb-1"
          data-testid="remote-control-chat-terminal-mode"
        >
          <TerminalModeLabel error={terminal.error} hint={typeahead.hint} />
        </div>
      ) : null}
    </>
  );
}

export const RemoteControlScriptTypeahead = forwardRef<
  RemoteControlScriptTypeaheadHandle,
  RemoteControlScriptTypeaheadProps
>(RemoteControlScriptTypeaheadInner);
RemoteControlScriptTypeahead.displayName = 'RemoteControlScriptTypeahead';
