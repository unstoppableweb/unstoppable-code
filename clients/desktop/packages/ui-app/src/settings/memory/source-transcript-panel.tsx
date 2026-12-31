'use client';

import {
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Heading,
  MemoryEvidenceMatch,
  MemoryEvidenceQuote,
  MemoryTranscriptEntry,
  Surface,
} from '@canopy/ui-shared/components';
import { capitalizeFirstLetter } from '@canopy/ui-shared/lib';
import type { ExplorerSourceTranscript } from '@canopy/protocol/settings/organization-memory';
import { withPrivacyClass } from '../account/privacy-class';
import { useSettingsPrivacy } from '../host';
import {
  useMemorySettingsSlots,
  type MemoryTranscriptMessageProps,
} from './memory-settings-slots';

/*
 * Transcript display parts without the Markdown renderer, so loading
 * skeletons draw the same transcript without loading it. The loaded views
 * pass the Markdown message as the fallback; the skeletons pass
 * `PlainTranscriptMessage`.
 */

/** One transcript message: its role, then its body. */
export function TranscriptMessageFrame({
  role,
  children,
}: {
  readonly role: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="prose prose-sm max-w-none break-words fg-primary dark:prose-invert">
      <p className="text-xs font-medium fg-secondary">
        {capitalizeFirstLetter(role)}
      </p>
      {children}
    </div>
  );
}

/** A message's text as one paragraph: what a loading skeleton measures. */
export function PlainTranscriptMessage({
  message,
}: MemoryTranscriptMessageProps): JSX.Element {
  return (
    <TranscriptMessageFrame role={message.role}>
      <p>{message.content}</p>
    </TranscriptMessageFrame>
  );
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * A fact's source transcript: its actor and time over its messages, with
 * the message holding the evidence highlighted and scrolled to. Messages
 * render through the host's `TranscriptMessage` slot, else `fallbackMessage`.
 */
export function SourceTranscriptPanel({
  transcript,
  fallbackMessage,
}: {
  readonly transcript: ExplorerSourceTranscript;
  readonly fallbackMessage: ComponentType<MemoryTranscriptMessageProps>;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const { TranscriptMessage = fallbackMessage } = useMemorySettingsSlots();
  const targetRef = useRef<HTMLDivElement>(null);
  const targetMessageId = useMemo(() => {
    const needle = normalize(transcript.evidenceQuote ?? '');
    if (needle.length === 0) {
      return null;
    }
    return (
      transcript.messages.find((message) =>
        normalize(message.content).includes(needle),
      )?.localMessageId ?? null
    );
  }, [transcript.evidenceQuote, transcript.messages]);

  useEffect(() => {
    targetRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [targetMessageId]);

  if (transcript.restricted) {
    return (
      <Surface as="section" variant="base" corner="16">
        <div className="p-5">
          <Heading level={2} variant="section">
            Private source transcript
          </Heading>
          <p className="pt-2 text-s leading-6 fg-secondary">
            This source is privately owned. Organization administrators can see
            the extracted evidence and source metadata, but not the private
            transcript.
          </p>
          {transcript.evidenceQuote !== null && (
            <div className="pt-4">
              <MemoryEvidenceQuote blockReplay={blockClassName !== ''}>
                “{transcript.evidenceQuote}”
              </MemoryEvidenceQuote>
            </div>
          )}
        </div>
      </Surface>
    );
  }

  return (
    <Surface as="section" variant="base" corner="16">
      <div className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <Heading level={2} variant="section">
              Source transcript
            </Heading>
            <p
              className={withPrivacyClass(
                'pt-1 text-xs fg-secondary',
                blockClassName,
              )}
            >
              {transcript.source.actor?.name ??
                transcript.source.actor?.email ??
                'Unknown actor'}{' '}
              · {new Date(transcript.source.referenceTime).toLocaleString()}
            </p>
          </div>
        </div>
        {transcript.messages.length === 0 ? (
          <p className="py-12 text-center text-s fg-secondary">
            The transcript could not be decrypted or parsed.
          </p>
        ) : (
          <div
            className={withPrivacyClass(
              'pt-5 flex flex-col gap-3',
              blockClassName,
            )}
          >
            {transcript.messages.map((message) => {
              const highlighted = message.localMessageId === targetMessageId;
              return (
                <MemoryTranscriptEntry
                  key={message.localMessageId}
                  ref={highlighted ? targetRef : undefined}
                  highlighted={highlighted}
                >
                  {highlighted && transcript.evidenceQuote !== null && (
                    <MemoryEvidenceMatch>
                      Evidence match: “{transcript.evidenceQuote}”
                    </MemoryEvidenceMatch>
                  )}
                  <TranscriptMessage message={message} />
                </MemoryTranscriptEntry>
              );
            })}
          </div>
        )}
      </div>
    </Surface>
  );
}
