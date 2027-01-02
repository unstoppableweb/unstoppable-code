'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  useComposerMenuChannel,
  type ComposerMenuChannel,
} from '@canopy/ui-rich/editor';
import type { FileMentionOption } from '@canopy/ui-rich/types';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import {
  ComposerMenu,
  type ComposerMenuCommand,
  type ComposerMenuCommandOutcome,
  type ComposerMenuLoadError,
  type ComposerMenuPick,
  type ComposerMenuProps,
} from './ComposerMenu';

export interface ComposerEditorMenuProps<
  TCommand extends ComposerMenuCommand,
> extends Omit<
  ComposerMenuProps<TCommand>,
  'controller' | 'commands' | 'searchFiles' | 'onSelectFile' | 'loadError'
> {
  channel: ComposerMenuChannel;
  loadCommands?: () => Promise<TCommand[]>;
  searchFiles?: (query: string) => Promise<FileMentionOption[]>;
  multiRepo?: boolean;
}

const NO_FILES: FileMentionOption[] = [];
const NO_COMMANDS: never[] = [];
const COMMANDS_LOAD_ERROR = "Couldn't load commands. Try again.";
const FILE_SEARCH_ERROR = "Couldn't search files. Try again.";

export function ComposerEditorMenu<TCommand extends ComposerMenuCommand>({
  channel,
  loadCommands,
  searchFiles,
  multiRepo = false,
  includeCommandsInAddMenu = false,
  isRefreshing = false,
  onSelectCommand,
  ...props
}: ComposerEditorMenuProps<TCommand>): JSX.Element {
  const controller = useComposerMenuChannel(channel);
  const open = controller?.open ?? false;
  const variant = controller?.variant ?? 'add';
  const query = controller?.query ?? '';

  const highlightKey = open ? `${variant}:${query}` : null;
  const highlightedForRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const reset = highlightedForRef.current !== highlightKey;
    highlightedForRef.current = highlightKey;
    if (highlightKey !== null) controller?.syncActiveRow(reset);
  });

  const commandsActive =
    open && (variant === 'commands' || includeCommandsInAddMenu);
  const [catalog, setCatalog] = useState<{
    loader: () => Promise<TCommand[]>;
    commands: TCommand[];
    stale: boolean;
  } | null>(null);
  const catalogRef = useRef(catalog);
  useLayoutEffect(() => {
    catalogRef.current = catalog;
  }, [catalog]);
  const [loadingFor, setLoadingFor] = useState<
    (() => Promise<TCommand[]>) | null
  >(null);
  const [commandsFailedFor, setCommandsFailedFor] = useState<
    (() => Promise<TCommand[]>) | null
  >(null);
  const [commandsRetry, setCommandsRetry] = useState(0);
  const catalogCurrent =
    loadCommands !== undefined && catalog?.loader === loadCommands;
  const commands = catalogCurrent ? catalog.commands : NO_COMMANDS;
  useEffect(() => {
    if (commandsActive) return;
    setCatalog((current) =>
      current === null || current.stale ? current : { ...current, stale: true },
    );
  }, [commandsActive]);
  useEffect(() => {
    if (!commandsActive || !loadCommands) return undefined;
    const cached = catalogRef.current;
    if (cached?.loader === loadCommands && !cached.stale) return undefined;
    let cancelled = false;
    setLoadingFor(() => loadCommands);
    loadCommands()
      .then((next) => {
        if (cancelled) return;
        setCatalog({ loader: loadCommands, commands: next, stale: false });
        setCommandsFailedFor(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        recordSurfacedError({
          chokePoint: 'banner',
          identifier: 'composer-menu-commands-load',
          surface: 'banner',
          error,
        });
        setCommandsFailedFor(() => loadCommands);
        setCatalog((current) => ({
          loader: loadCommands,
          commands: current?.loader === loadCommands ? current.commands : [],
          stale: true,
        }));
      })
      .finally(() => {
        if (!cancelled) setLoadingFor(null);
      });
    return (): void => {
      cancelled = true;
      setLoadingFor(null);
    };
  }, [commandsActive, loadCommands, commandsRetry]);
  const commandsLoading =
    loadCommands !== undefined &&
    (!catalogCurrent ||
      (loadingFor === loadCommands && catalog.commands.length === 0));

  const handleSelectCommand = useMemo(() => {
    if (!onSelectCommand) return undefined;
    return (
      command: TCommand,
      pick: ComposerMenuPick,
    ): void | Promise<ComposerMenuCommandOutcome> => {
      const result = onSelectCommand(command, pick);
      if (!(result instanceof Promise)) return result;
      return result.then((outcome) => {
        if (outcome === 'done' || outcome === 'skipped')
          setCatalog((current) =>
            current === null ? null : { ...current, stale: true },
          );
        return outcome;
      });
    };
  }, [onSelectCommand]);

  const filesActive = open && variant === 'add' && searchFiles !== undefined;
  const [fileResults, setFileResults] = useState<{
    source: (query: string) => Promise<FileMentionOption[]>;
    query: string;
    files: FileMentionOption[];
  } | null>(null);
  const [fileQueryInFlight, setFileQueryInFlight] = useState<string | null>(
    null,
  );
  const [fileFailure, setFileFailure] = useState<{
    source: (query: string) => Promise<FileMentionOption[]>;
    query: string;
  } | null>(null);
  const [fileRetry, setFileRetry] = useState(0);
  useEffect(() => {
    if (!filesActive || !searchFiles) return undefined;
    let cancelled = false;
    setFileQueryInFlight(query);
    searchFiles(query)
      .then((files) => {
        if (cancelled) return;
        setFileResults({ source: searchFiles, query, files });
        setFileFailure(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        recordSurfacedError({
          chokePoint: 'banner',
          identifier: 'composer-menu-file-search',
          surface: 'banner',
          error,
        });
        setFileResults({ source: searchFiles, query, files: NO_FILES });
        setFileFailure({ source: searchFiles, query });
      })
      .finally(() => {
        if (!cancelled) setFileQueryInFlight(null);
      });
    return (): void => {
      cancelled = true;
    };
  }, [filesActive, searchFiles, query, fileRetry]);
  const searchLoadedFiles = useCallback(
    (searched: string): FileMentionOption[] =>
      fileResults !== null &&
      fileResults.source === searchFiles &&
      fileResults.query === searched
        ? fileResults.files
        : NO_FILES,
    [fileResults, searchFiles],
  );

  const commandsFailed =
    commandsActive &&
    loadCommands !== undefined &&
    commandsFailedFor === loadCommands;
  const filesFailed =
    filesActive &&
    fileFailure !== null &&
    fileFailure.source === searchFiles &&
    fileFailure.query === query;
  const loadError: ComposerMenuLoadError | null =
    commandsFailed || filesFailed
      ? {
          message: commandsFailed ? COMMANDS_LOAD_ERROR : FILE_SEARCH_ERROR,
          onRetry: (): void => {
            if (commandsFailed) setCommandsRetry((count) => count + 1);
            if (filesFailed) setFileRetry((count) => count + 1);
          },
          retrying:
            (commandsFailed && loadingFor === loadCommands) ||
            (filesFailed && fileQueryInFlight !== null),
        }
      : null;

  const selectFile = useCallback(
    (file: FileMentionOption): void => {
      channel.getSnapshot()?.insertFile(file, multiRepo ? 2 : 1);
    },
    [channel, multiRepo],
  );

  return (
    <ComposerMenu<TCommand>
      {...props}
      {...(controller === null ? {} : { controller })}
      includeCommandsInAddMenu={includeCommandsInAddMenu}
      commands={commands}
      {...(handleSelectCommand === undefined
        ? {}
        : { onSelectCommand: handleSelectCommand })}
      {...(searchFiles === undefined
        ? {}
        : { searchFiles: searchLoadedFiles, onSelectFile: selectFile })}
      multiRepo={multiRepo}
      loadError={loadError}
      isRefreshing={
        isRefreshing ||
        (commandsActive && commandsLoading) ||
        (filesActive && fileQueryInFlight !== null)
      }
    />
  );
}
