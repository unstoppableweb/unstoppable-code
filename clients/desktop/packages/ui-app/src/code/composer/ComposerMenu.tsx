'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ComposerMenuController } from '@canopy/ui-rich/editor';
import {
  limitSlashResults,
  normalizeSearchText,
  searchSlashCommands,
} from '@canopy/ui-rich/plugins';
import type {
  FileMentionOption,
  SlashCommandOption,
} from '@canopy/ui-rich/types';
import {
  ComposerPlusMenuPresentation,
  type ComposerActionRow,
} from '@canopy/ui-shared/components';
import {
  CommandIcon,
  FileIcon,
  LabelIcon,
  SkillIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import { issueTrackerCopy } from '../../issue-trackers/issue-tracker-copy';

export interface ComposerMenuLoadError {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}

export interface ComposerMenuItem {
  id: string;
  label: string;
  description?: string;
  group?: 'settings' | 'view';
  value?: string;
  shortcut?: string;
  opensMenu?: boolean;
  popupRole?: 'dialog' | 'menu';
  icon: ReactNode;
  onSelect: () => void;
  keepsDraft?: boolean;
  disabled?: boolean;
  selected?: boolean;
  ariaChecked?: boolean;
  checked?: boolean;
  dataTestId?: string;
  disabledTooltip?: {
    title: string;
    description: string;
  };
}

export interface ComposerMenuCommand extends SlashCommandOption {
  composerAction?: string;
}

export type ComposerMenuCommandOutcome =
  | 'done'
  | 'failed'
  | 'unavailable'
  | 'skipped';

export interface ComposerMenuPick {
  signal: AbortSignal;
}

export interface ComposerMenuPlugin {
  marketplaceId: string;
  pluginName: string;
  label: string;
  description?: string;
  icon: ReactNode;
  enabled: boolean;
}

export interface ComposerMenuIssueTracker {
  available: boolean;
  description: string;
  providers: readonly IssueTrackerProviderDescriptor[];
}

export interface ComposerMenuProps<
  TCommand extends ComposerMenuCommand = ComposerMenuCommand,
> {
  controller?: ComposerMenuController;
  composerAnchorRef?: RefObject<HTMLElement | null>;
  gap?: number;
  placement?: 'top-left' | 'bottom-left';
  allowFlip?: boolean;
  searchFiles?: (query: string) => FileMentionOption[];
  onSelectFile?: (file: FileMentionOption) => void;
  multiRepo?: boolean;
  onPickAttachment?: () => void;
  onPickIssue?: () => void;
  issueTracker?: ComposerMenuIssueTracker | null;
  disabled?: boolean;
  dataTestIdPrefix: string;
  onOpenChange?: (open: boolean) => void;
  additionalItems?: ComposerMenuItem[];
  commands?: readonly TCommand[];
  isSkillCommand?: (command: TCommand) => boolean;
  includeCommandsInAddMenu?: boolean;
  plugins?: readonly ComposerMenuPlugin[];
  onPluginsNeededChange?: (needed: boolean) => void;
  onSelectPlugin?: (
    ref: { marketplaceId: string; pluginName: string },
    meta: { label: string; enabled: boolean },
  ) => void;
  onSelectCommand?: (
    command: TCommand,
    pick: ComposerMenuPick,
  ) => void | Promise<ComposerMenuCommandOutcome>;
  commandKey?: (command: TCommand) => string;
  hideTrigger?: boolean;
  hideTriggerWhenEmpty?: boolean;
  isRefreshing?: boolean;
  loadError?: ComposerMenuLoadError | null;
  capsuleTrigger?: boolean;
  tapTarget?: 'compact' | 'touch';
  active?: boolean;
  activeLabel?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

const COMPOSER_PLUS_MENU_LABEL = 'More actions';
const COMPOSER_PLUS_MENU_TOOLTIP = 'Add files and more';
const NO_COMMANDS: readonly never[] = [];
const NO_ITEMS: ComposerMenuItem[] = [];
const NO_PLUGINS: readonly ComposerMenuPlugin[] = [];
const ENABLING_DESCRIPTION = 'Turning on…';

function enableErrorMessage(label: string): string {
  return `Couldn't turn on ${label}. You can also turn it on in Plugins.`;
}

function enableUnavailableMessage(label: string): string {
  return `Couldn't turn on ${label} in this chat. Turn it on in Plugins instead.`;
}

const SKIPPED_MESSAGE =
  "The text it was picked from changed, so it wasn't added.";

function defaultCommandKey(command: SlashCommandOption): string {
  return [command.name, command.namespace ?? '', command.section ?? ''].join(
    '\u0000',
  );
}

function ignorePick(): void {}
const ROW_DESCRIPTIONS: Record<string, string> = {
  plugins: 'Choose capabilities for this chat',
  commands: 'Browse skills and commands',
  'plan-mode': 'Plan before making changes',
  schedule: 'Send this message later',
};

export function ComposerMenu<TCommand extends ComposerMenuCommand>({
  controller,
  composerAnchorRef,
  gap,
  placement = 'top-left',
  allowFlip = true,
  searchFiles,
  onSelectFile,
  multiRepo = false,
  onPickAttachment,
  onPickIssue,
  issueTracker = null,
  disabled = false,
  dataTestIdPrefix,
  onOpenChange,
  additionalItems = NO_ITEMS,
  commands = NO_COMMANDS,
  isSkillCommand,
  includeCommandsInAddMenu = false,
  plugins = NO_PLUGINS,
  onPluginsNeededChange,
  onSelectPlugin,
  onSelectCommand,
  isRefreshing = false,
  loadError = null,
  capsuleTrigger = false,
  tapTarget,
  active = false,
  activeLabel = 'Active composer action',
  triggerRef,
  commandKey = defaultCommandKey,
  hideTrigger = false,
  hideTriggerWhenEmpty = false,
}: ComposerMenuProps<TCommand>): JSX.Element {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controller?.open ?? localOpen;
  const variant = controller?.variant ?? 'add';
  const isAddMenu = variant === 'add';
  const isToolbarMenu = !controller || controller.origin === 'toolbar';
  const setIsOpen = controller?.onOpenChange ?? setLocalOpen;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const [localQuery, setLocalQuery] = useState('');
  const query = controller?.query ?? localQuery;
  const setQuery = controller?.setQuery ?? setLocalQuery;
  const pluginsNeeded = isOpen && isAddMenu && !!onSelectPlugin;
  useLayoutEffect(() => {
    onPluginsNeededChange?.(pluginsNeeded);
  }, [pluginsNeeded, onPluginsNeededChange]);

  useEffect(() => {
    if (!isOpen) {
      if (!controller) setLocalQuery('');
    }
  }, [isOpen, controller]);

  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const pendingRef = useRef<{
    token: symbol;
    abort: AbortController;
    release: () => void;
  } | null>(null);
  const [failure, setFailure] = useState<{
    key: string;
    command: TCommand;
    label: string;
    query: string;
    outcome: Exclude<ComposerMenuCommandOutcome, 'done'>;
  } | null>(null);
  useEffect(() => {
    if (isOpen) return;
    pendingRef.current?.release();
    pendingRef.current?.abort.abort();
    pendingRef.current = null;
    setPendingKey(null);
    setFailure(null);
  }, [isOpen]);
  useEffect(
    () => (): void => {
      pendingRef.current?.release();
      pendingRef.current?.abort.abort();
      pendingRef.current = null;
    },
    [],
  );
  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null): void => {
      buttonRef.current = node;
      if (triggerRef) triggerRef.current = node;
    },
    [triggerRef],
  );

  const issueTrackerAvailable = issueTracker?.available ?? false;
  const triggerAriaLabel = active
    ? `${COMPOSER_PLUS_MENU_LABEL}, ${activeLabel}`
    : COMPOSER_PLUS_MENU_LABEL;

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  function handlePickAttachment(): void {
    controller?.prepareAction();
    setIsOpen(false);
    onPickAttachment?.();
  }

  function handlePickIssue(): void {
    if (!issueTrackerAvailable) return;
    controller?.prepareAction();
    setIsOpen(false);
    onPickIssue?.();
  }

  function issueTrackerRow(
    tracker: ComposerMenuIssueTracker,
  ): ComposerActionRow {
    const [only] = tracker.providers;
    const single = tracker.providers.length === 1 ? only : undefined;
    const rowId = single ? single.id : 'issues';
    return {
      id: rowId,
      label: issueTrackerCopy(tracker.providers).rowLabel,
      description: tracker.description,
      icon: single ? (
        <IssueTrackerIcon providerId={single.id} size="md" />
      ) : (
        <LabelIcon size="md" />
      ),
      group: 'Add',
      disabled: !issueTrackerAvailable,
      popupRole: 'dialog',
      onSelect: handlePickIssue,
      dataTestId: `${dataTestIdPrefix}-plus-${rowId}`,
    };
  }

  function handleAdditionalItem(item: ComposerMenuItem): void {
    if (item.disabled) return;
    if (!item.keepsDraft) controller?.prepareAction();
    setIsOpen(false);
    item.onSelect();
  }

  const actionRows: ComposerActionRow[] = [
    ...(onPickAttachment
      ? [
          {
            id: 'attachment',
            label: 'Files and folders',
            description: 'Add an attachment',
            icon: <FileIcon />,
            group: 'Add',
            popupRole: 'dialog' as const,
            onSelect: handlePickAttachment,
            dataTestId: `${dataTestIdPrefix}-plus-attachment`,
          },
        ]
      : []),
    ...(onPickIssue && issueTracker ? [issueTrackerRow(issueTracker)] : []),
    ...additionalItems
      .filter((item) => item.id !== 'commands')
      .map((item) => ({
        ...item,
        popupRole:
          item.popupRole ?? (item.opensMenu ? ('menu' as const) : undefined),
        group:
          item.group === 'settings'
            ? 'Current settings'
            : item.group === 'view'
              ? 'View'
              : 'Add',
        description: item.disabled
          ? (item.disabledTooltip?.description ??
            item.description ??
            ROW_DESCRIPTIONS[item.id])
          : (item.description ?? ROW_DESCRIPTIONS[item.id]),
        onSelect: () => handleAdditionalItem(item),
      })),
  ];
  const planToggle = additionalItems.find((item) => item.id === 'plan-mode');
  const addMenuEmpty =
    hideTriggerWhenEmpty &&
    actionRows.length === 0 &&
    onSelectPlugin === undefined &&
    searchFiles === undefined &&
    !(includeCommandsInAddMenu && commands.length > 0);
  const visibleActions = !isAddMenu
    ? []
    : actionRows.filter((row) =>
        `${row.label} ${row.description ?? ''} ${row.value ?? ''}`
          .toLowerCase()
          .includes(query.toLowerCase().trim()),
      );
  const composerCommandNames = useMemo(
    () =>
      new Set(
        commands
          .filter((command) => command.composerAction)
          .map((command) => command.name),
      ),
    [commands],
  );
  const catalog = useMemo((): TCommand[] => {
    const listed: readonly TCommand[] = isOpen ? commands : NO_COMMANDS;
    return listed.filter((command) => {
      if (command.composerAction === 'plan' && !planToggle) return false;
      if (!isAddMenu)
        return (
          !command.browseNamespace &&
          (!!command.composerAction || !composerCommandNames.has(command.name))
        );
      return (
        includeCommandsInAddMenu &&
        isToolbarMenu &&
        !command.browseNamespace &&
        !command.composerAction &&
        !composerCommandNames.has(command.name)
      );
    });
  }, [
    isOpen,
    commands,
    isAddMenu,
    includeCommandsInAddMenu,
    isToolbarMenu,
    composerCommandNames,
    planToggle,
  ]);
  const rankedCommands = useMemo(
    () => searchSlashCommands(catalog, query),
    [catalog, query],
  );
  const isTypedSearch = normalizeSearchText(query).length > 0;
  const [expandedQuery, setExpandedQuery] = useState<string | null>(null);
  useEffect(() => {
    setExpandedQuery(null);
  }, [isOpen, query]);
  function runCommand(command: TCommand, label: string): void {
    if (pendingRef.current !== null) return;
    controller?.beginSelection();
    const abort = new AbortController();
    const result = onSelectCommand?.(command, { signal: abort.signal });
    if (!(result instanceof Promise)) {
      setFailure(null);
      setIsOpen(false);
      return;
    }
    const token = Symbol('composer-menu-pick');
    const releaseHold = controller?.holdSelection();
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      releaseHold?.();
    };
    pendingRef.current = { token, abort, release };
    const key = commandKey(command);
    setPendingKey(key);
    const pickedQuery = query;
    const settle = (outcome: ComposerMenuCommandOutcome): void => {
      if (pendingRef.current?.token !== token) return;
      pendingRef.current = null;
      release();
      setPendingKey(null);
      if (outcome !== 'done') {
        setFailure({ key, command, label, query: pickedQuery, outcome });
        return;
      }
      setFailure(null);
      setIsOpen(false);
    };
    result.then(settle, () => settle('failed'));
  }

  const allCommandRows: ComposerActionRow[] = rankedCommands.map(
    (command, index) => {
      const toggle = command.composerAction === 'plan' ? planToggle : undefined;
      const label = command.displayName ?? command.name;
      const busy = pendingKey !== null && commandKey(command) === pendingKey;
      return {
        id: `command:${command.name}:${index}`,
        label,
        description: busy
          ? ENABLING_DESCRIPTION
          : (toggle?.description ??
            command.disabledReason ??
            command.description),
        available: command.section === 'available',
        busy,
        ariaChecked: toggle?.ariaChecked,
        value: toggle?.value,
        icon:
          toggle?.icon ??
          (isSkillCommand?.(command) ? <SkillIcon /> : <CommandIcon />),
        group: command.composerAction
          ? 'Commands'
          : command.section === 'available'
            ? 'Available to turn on'
            : 'Skills and commands',
        disabled: toggle?.disabled || !!command.disabledReason,
        dataTestId: `${dataTestIdPrefix}-capability-${command.name}`,
        completion: !command.composerAction,
        onSelect: (): void => {
          if (toggle) {
            handleAdditionalItem(toggle);
            return;
          }
          if (
            command.composerAction === 'help' ||
            command.composerAction === 'commands'
          ) {
            setQuery('');
          } else {
            runCommand(command, label);
          }
        },
      };
    },
  );
  const files = useMemo(
    () => (isOpen && isAddMenu ? (searchFiles?.(query) ?? []) : []),
    [isOpen, isAddMenu, searchFiles, query],
  );
  const filesSpanRepos =
    multiRepo || new Set(files.map((file) => file.repoId)).size > 1;
  const fileRows: ComposerActionRow[] = files.map((file) => ({
    id: `file:${file.absolutePath}`,
    label: file.filename,
    description:
      filesSpanRepos && file.repoName
        ? `${file.repoName} · ${file.relativePath}`
        : file.relativePath,
    group:
      file.kind === 'note'
        ? 'Notes'
        : file.kind === 'prompt'
          ? 'Prompts'
          : file.kind === 'attachment'
            ? 'Attachments'
            : 'Files',
    icon: <FileIcon />,
    dataTestId: `${dataTestIdPrefix}-file-result`,
    completion: true,
    onSelect: (): void => {
      onSelectFile?.(file);
      setIsOpen(false);
    },
  }));
  const normalizedQuery = query.toLowerCase().trim();
  const pluginRows: ComposerActionRow[] =
    isOpen && isAddMenu && onSelectPlugin
      ? plugins
          .filter((plugin) =>
            `${plugin.label} ${plugin.description ?? ''}`
              .toLowerCase()
              .includes(normalizedQuery),
          )
          .map((plugin) => ({
            id: `plugin:${plugin.marketplaceId}:${plugin.pluginName}`,
            label: plugin.label,
            description: plugin.description ?? 'Use this plugin for this chat',
            icon: plugin.icon,
            group: 'Plugins',
            ariaChecked: plugin.enabled,
            value: plugin.enabled ? 'Turned on' : undefined,
            dataTestId: `${dataTestIdPrefix}-plugin-${plugin.marketplaceId}-${plugin.pluginName}`,
            completion: true,
            onSelect: (): void => {
              onSelectPlugin(
                {
                  marketplaceId: plugin.marketplaceId,
                  pluginName: plugin.pluginName,
                },
                { label: plugin.label, enabled: plugin.enabled },
              );
              setIsOpen(false);
            },
          }))
      : [];
  const { visible: commandRows, hiddenCount } =
    isTypedSearch && expandedQuery !== query
      ? limitSlashResults(allCommandRows, (row) => row.group)
      : { visible: allCommandRows, hiddenCount: 0 };
  const firstHiddenRowId =
    hiddenCount > 0
      ? allCommandRows.find((row) => !commandRows.includes(row))?.id
      : undefined;
  const pendingHighlightRef = useRef<string | null>(null);
  useEffect(() => {
    const rowId = pendingHighlightRef.current;
    if (rowId === null || expandedQuery !== query) return;
    pendingHighlightRef.current = null;
    const button = Array.from(
      controller?.menuRef.current?.querySelectorAll<HTMLElement>(
        '[data-row-id]',
      ) ?? [],
    ).find((row) => row.dataset.rowId === rowId);
    if (!button) return;
    controller?.setActiveId(button.id);
    button.scrollIntoView({ block: 'nearest' });
  }, [expandedQuery, query, controller]);
  const showAll =
    hiddenCount > 0
      ? {
          label: `Show all ${allCommandRows.length}`,
          dataTestId: `${dataTestIdPrefix}-show-all`,
          onSelect: (): void => {
            pendingHighlightRef.current = firstHiddenRowId ?? null;
            setExpandedQuery(query);
          },
        }
      : undefined;
  const listedRows = [
    ...visibleActions,
    ...pluginRows,
    ...commandRows,
    ...fileRows,
  ];
  const picking = pendingKey !== null;
  const rows = picking
    ? listedRows.map((row) => ({ ...row, onSelect: ignorePick }))
    : listedRows;
  const shownFailure =
    failure !== null && failure.query === query ? failure : null;
  const retryCommand = (shown: NonNullable<typeof failure>): TCommand =>
    commands.find((command) => commandKey(command) === shown.key) ??
    shown.command;

  const handleTriggerKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
  ): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIsOpen(true);
    }
  };

  return (
    <ComposerPlusMenuPresentation
      isOpen={isOpen}
      setIsOpen={setIsOpen}
      rows={rows}
      triggerRef={setTriggerRef}
      onTriggerKeyDown={handleTriggerKeyDown}
      openOnArrowKeys={false}
      disabled={disabled}
      capsuleTrigger={capsuleTrigger}
      {...(tapTarget === undefined ? {} : { tapTarget })}
      active={active}
      triggerAriaLabel={triggerAriaLabel}
      tooltipLabel={
        controller ? COMPOSER_PLUS_MENU_TOOLTIP : COMPOSER_PLUS_MENU_LABEL
      }
      shortcut={controller ? '@' : undefined}
      hideTrigger={hideTrigger || addMenuEmpty}
      menuId={menuId}
      anchorRef={composerAnchorRef ?? controller?.anchorRef ?? buttonRef}
      gap={gap}
      placement={placement}
      allowFlip={allowFlip}
      outsidePressBoundaryRef={controller?.editorRef}
      returnFocusRef={controller?.editorRef ?? buttonRef}
      dataTestIdPrefix={dataTestIdPrefix}
      variant={variant}
      fullWidth={!!(controller || composerAnchorRef)}
      menuRef={controller?.menuRef}
      activeId={controller?.activeId}
      onActiveIdChange={controller?.setActiveId}
      onHoveredIdChange={controller?.setHoveredId}
      loading={isRefreshing}
      flat={isTypedSearch && !isAddMenu}
      showAll={
        picking && showAll ? { ...showAll, onSelect: ignorePick } : showAll
      }
      error={
        shownFailure === null
          ? loadError === null
            ? null
            : { ...loadError, recorded: true }
          : shownFailure.outcome === 'skipped'
            ? {
                tone: 'attention',
                title: `Turned on ${shownFailure.label}`,
                message: SKIPPED_MESSAGE,
              }
            : shownFailure.outcome === 'unavailable'
              ? { message: enableUnavailableMessage(shownFailure.label) }
              : {
                  message: enableErrorMessage(shownFailure.label),
                  onRetry: (): void =>
                    runCommand(retryCommand(shownFailure), shownFailure.label),
                  retrying: picking,
                }
      }
    />
  );
}
