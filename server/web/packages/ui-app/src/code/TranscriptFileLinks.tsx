'use client';

import {
  createContext,
  useContext,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  TRANSCRIPT_MARKDOWN_OPTIONS,
  TranscriptMarkdownAnchor,
  isNavigableTranscriptHref,
  type MarkdownOptions,
  TranscriptFileLink,
} from '@canopy/ui-shared/components';
import {
  parseFileLinkLineSuffix,
  type FileLinkLineLocation,
} from '@canopy/ui-shared/lib/file-link-line-suffix';
import type { TranscriptTurnFilesInteraction } from './TurnFiles';
import {
  FileLinkStatus,
  fileLinkFailureOf,
  isDeadFileLink,
  type FileLinkFailure,
} from '../file-link-status/file-link-status';

export type { FileLinkLineLocation };

export interface TranscriptFileLinkInteraction {
  readonly turnFiles?: TranscriptTurnFilesInteraction;
  readonly previewScope?: {
    projectId: string;
    worktreeId: string;
    chatId?: string;
  };
  readonly openFileLink?: (
    href: string,
    location?: FileLinkLineLocation,
  ) => Promise<boolean>;
}

const TranscriptFileLinkInteractionContext =
  createContext<TranscriptFileLinkInteraction | null>(null);

export function useTranscriptFileLinkInteraction(): TranscriptFileLinkInteraction | null {
  return useContext(TranscriptFileLinkInteractionContext);
}

export function TranscriptFileLinkInteractionProvider({
  value,
  children,
}: {
  value: TranscriptFileLinkInteraction | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <TranscriptFileLinkInteractionContext.Provider value={value}>
      {children}
    </TranscriptFileLinkInteractionContext.Provider>
  );
}

type AnchorProps = ComponentPropsWithoutRef<'a'>;
type LinkState = 'idle' | 'opening' | 'unavailable';

function TranscriptFileLinkAnchor(props: AnchorProps): JSX.Element {
  const { href, children } = props;
  const interaction = useContext(TranscriptFileLinkInteractionContext);
  const [state, setState] = useState<LinkState>('idle');
  const [failure, setFailure] = useState<FileLinkFailure | null>(null);
  const pending = useRef(false);
  const openFileLink = interaction?.openFileLink;

  if (
    typeof href !== 'string' ||
    isNavigableTranscriptHref(href) ||
    openFileLink === undefined
  ) {
    return <TranscriptMarkdownAnchor {...props} />;
  }
  if (state === 'unavailable') {
    return (
      <span data-file-link-state="unavailable">
        <FileLinkStatus failure={failure}>
          <TranscriptMarkdownAnchor {...props} />
        </FileLinkStatus>
      </span>
    );
  }

  const parsed = parseFileLinkLineSuffix(href);
  const location =
    parsed.location !== null && !isNavigableTranscriptHref(parsed.href)
      ? parsed.location
      : null;

  const onClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setState('opening');
    setFailure(null);
    const opening =
      location === null
        ? openFileLink(href)
        : openFileLink(parsed.href, location);
    void opening.then(
      (opened): void => {
        pending.current = false;
        setState(opened ? 'idle' : 'unavailable');
      },
      (error: unknown): void => {
        pending.current = false;
        const reason = fileLinkFailureOf(error);
        setFailure(reason);
        setState(isDeadFileLink(reason) ? 'unavailable' : 'idle');
      },
    );
  };

  return (
    <FileLinkStatus failure={failure}>
      <TranscriptFileLink
        href={href}
        location={location}
        opening={state === 'opening'}
        dataTestId="markdown-file-link"
        onClick={onClick}
      >
        {children}
      </TranscriptFileLink>
    </FileLinkStatus>
  );
}

export const TRANSCRIPT_FILE_LINK_MARKDOWN_OPTIONS: MarkdownOptions = {
  ...TRANSCRIPT_MARKDOWN_OPTIONS,
  allowLocalFileLinks: true,
  allowFileUrlLinks: true,
  overrides: {
    ...TRANSCRIPT_MARKDOWN_OPTIONS.overrides,
    a: TranscriptFileLinkAnchor,
  },
};

export function useTranscriptProseOptions(): MarkdownOptions | undefined {
  return useContext(TranscriptFileLinkInteractionContext) === null
    ? undefined
    : TRANSCRIPT_FILE_LINK_MARKDOWN_OPTIONS;
}
