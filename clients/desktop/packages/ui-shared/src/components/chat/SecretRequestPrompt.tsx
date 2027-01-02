'use client';

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { AGENT_SECRET_VALUE_MAX_LENGTH } from '@canopy/protocol/agent-secrets';
import { ArrowUpRightIcon, EyeIcon, EyeOffIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { ConfirmDialog } from '../../primitives/ConfirmDialog';
import { FormField } from '../../primitives/FormField';
import { TextArea, TextInput } from '../../primitives/Field';
import { Notice } from '../../primitives/Notice';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { TextLink } from '../../primitives/TextLink';
import { useChatAppName } from '../chat-look';
import { isCoarsePointerNow } from '../../primitives/useMediaQuery';
import { ComposerIconButton } from './ComposerIconButton';
import {
  ComposerPromptHeader,
  closeComposerPromptOnEscape,
} from './ComposerPromptHeader';

export interface SecretRequestPromptItem {
  readonly name: string;
  readonly label?: string;
  readonly description?: string;
  readonly kind?: 'password' | 'token' | 'multiline';
  readonly required?: boolean;
  readonly hint?: { readonly prefix?: string; readonly minLength?: number };
  readonly held?: boolean;
}

export interface SecretRequestPromptSubmission {
  readonly values: Readonly<Record<string, string>>;
  readonly useHeld: readonly string[];
}

export interface SecretRequestPromptProps {
  readonly agentName: string;
  readonly reason: string;
  readonly items: readonly SecretRequestPromptItem[];
  readonly accessMode: 'ask' | 'full' | 'cloud';
  readonly storage: 'encrypted' | 'session';
  readonly busy: 'submit' | 'decline' | null;
  readonly errorKind: 'submit' | 'decline' | null;
  readonly errorMessage?: string;
  readonly settled?: 'ended' | 'answered';
  readonly disconnected?: boolean;
  readonly computerOffline?: boolean;
  readonly computerName?: string;
  readonly readOnlyHint?: string;
  readonly onSubmit: (submission: SecretRequestPromptSubmission) => void;
  readonly onDecline: () => void;
  readonly onClose: () => void;
}

function computerOfflineNotice(computerName: string | undefined): string {
  return `${computerName ?? 'Your computer'} is offline. Secrets go straight to it, so provide them once it's back online.`;
}

const SETTLED_NOTICE = {
  ended: 'This request has ended. Nothing was sent.',
  answered: 'This request was already answered. Nothing was sent.',
} as const;

const SHORT_VALUE_WARNING_LENGTH = 8;

const DOTENV_LINE =
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

export function parseDotenvForSecrets(
  text: string,
  names: readonly string[],
): Record<string, string> {
  const wanted = new Set(names);
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const match = DOTENV_LINE.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (key === undefined || raw === undefined || !wanted.has(key)) continue;
    let value: string;
    const quote = raw[0];
    if ((quote === '"' || quote === "'") && raw.length >= 2) {
      let end = 1;
      while (end < raw.length && raw[end] !== quote)
        end += quote === '"' && raw[end] === '\\' ? 2 : 1;
      if (end >= raw.length) continue;
      value = raw.slice(1, end);
      if (quote === '"')
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
    } else {
      value = raw.replace(/\s+#.*$/, '');
    }
    if (value.length > 0) values[key] = value;
  }
  return values;
}

type FieldMode = 'held' | 'enter';

interface PrefixMismatch {
  readonly prefix: string;
  readonly partial: boolean;
}

interface FieldCheck {
  readonly blocking?: string;
  readonly warning?: string;
  readonly ok?: string;
  readonly mismatch?: PrefixMismatch;
}

function checkValue(item: SecretRequestPromptItem, value: string): FieldCheck {
  if (value.trim().length === 0) return {};
  const prefix =
    item.hint?.prefix !== undefined && item.hint.prefix.length > 0
      ? item.hint.prefix
      : undefined;
  const mismatch: PrefixMismatch | undefined =
    prefix !== undefined && !value.startsWith(prefix)
      ? { prefix, partial: prefix.startsWith(value) }
      : undefined;
  const withMismatch = mismatch !== undefined ? { mismatch } : {};
  if (value.length > AGENT_SECRET_VALUE_MAX_LENGTH)
    return {
      blocking: `Use at most ${AGENT_SECRET_VALUE_MAX_LENGTH.toLocaleString('en-US')} characters.`,
      ...withMismatch,
    };
  const minLength = item.hint?.minLength;
  if (minLength !== undefined && value.length < minLength)
    return {
      blocking: `Use at least ${minLength} characters.`,
      ...withMismatch,
    };
  if (mismatch !== undefined) return { mismatch };
  if (value.length < SHORT_VALUE_WARNING_LENGTH)
    return {
      warning:
        'Short values may not be redacted from command output. Use the full value if there is one.',
      ...(prefix !== undefined ? { ok: `Starts with ${prefix}` } : {}),
    };
  return prefix !== undefined ? { ok: `Starts with ${prefix}` } : {};
}

function labelOf(item: SecretRequestPromptItem): string {
  return item.label ?? item.name;
}

function mismatchCopy(prefix: string): string {
  return `These values usually start with ${prefix}.`;
}

function loginHelperCopy(appName: string | undefined): string {
  return appName !== undefined && appName.length > 0
    ? `Never enter your account password here. ${appName} never needs it.`
    : 'Never enter your account password here.';
}

interface DescriptionLink {
  readonly href: string;
  readonly host: string;
}

const URL_TRAILING_PUNCTUATION = /[.,;:!?]$/;
const URL_AMBIGUOUS_CHARACTERS = /["'“”‘’<>`\\]/;

function countOf(text: string, character: string): number {
  return text.split(character).length - 1;
}

function splitDescriptionLink(description: string): {
  readonly text: string;
  readonly link: DescriptionLink | null;
} {
  const token = /\S+/g;
  for (
    let match = token.exec(description);
    match !== null;
    match = token.exec(description)
  ) {
    const raw = match[0];
    const lead = raw.startsWith('(') ? 1 : 0;
    if (!/^https:\/\//i.test(raw.slice(lead))) continue;
    let candidate = raw.slice(lead);
    if (/[?#]/.test(candidate) && /[.,;:!?)]$/.test(candidate)) continue;
    let trimming = true;
    while (trimming) {
      trimming =
        URL_TRAILING_PUNCTUATION.test(candidate) ||
        (candidate.endsWith(')') &&
          countOf(candidate, ')') > countOf(candidate, '('));
      if (trimming) candidate = candidate.slice(0, -1);
    }
    if (countOf(candidate, '(') !== countOf(candidate, ')')) continue;
    if (URL_AMBIGUOUS_CHARACTERS.test(candidate)) continue;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    )
      continue;
    const start = match.index + lead;
    const before = description.slice(0, start);
    const after = description.slice(start + candidate.length);
    const bare = `${before}${after}`.replace(/[\s.,;:!?()]/g, '') === '';
    return {
      text: bare ? '' : `${before}${parsed.hostname}${after}`.trim(),
      link: { href: parsed.href, host: parsed.hostname },
    };
  }
  return { text: description, link: null };
}

interface PendingConfirmation {
  readonly revision: number;
  readonly requestKey: string;
  readonly ownerDocument: Document;
}

const MULTILINE_MASK_CLASS = 'secret-text-mask';

const FOOTER_COPY: Record<SecretRequestPromptProps['accessMode'], string> = {
  ask: 'Hidden from the agent and command output, except in Full access.',
  full: "In Full access, the agent's commands can print this value.",
  cloud: "Sent to this chat's cloud workspace and stored encrypted.",
};

export function SecretRequestPrompt({
  agentName,
  reason,
  items,
  accessMode,
  storage,
  busy,
  errorKind,
  errorMessage,
  settled,
  disconnected = false,
  computerOffline = false,
  computerName,
  readOnlyHint,
  onSubmit,
  onDecline,
  onClose,
}: SecretRequestPromptProps): JSX.Element {
  const titleId = useId();
  const helperId = useId();
  const appName = useChatAppName();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const firstFieldRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(
    null,
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [attempted, setAttempted] = useState(false);
  const [pasteResult, setPasteResult] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(
    null,
  );
  const gateRef = useRef<'idle' | 'confirming' | 'sending' | 'closed'>('idle');
  const activeConfirmationRef = useRef<PendingConfirmation | null>(null);
  const locked =
    busy !== null ||
    settled !== undefined ||
    disconnected ||
    computerOffline ||
    readOnlyHint !== undefined;
  const [wasLocked, setWasLocked] = useState(locked);
  if (wasLocked !== locked) {
    setWasLocked(locked);
    if (locked) {
      setVisible({});
      setPasteResult(null);
    }
  }
  const requestKey = useMemo(
    () => JSON.stringify({ agentName, reason, items }),
    [agentName, reason, items],
  );

  const setValue = (name: string, value: string): void => {
    cancelConfirmation();
    setValues((current) => ({ ...current, [name]: value }));
    setRevision((current) => current + 1);
  };

  useEffect(
    () => (): void => {
      setValues({});
    },
    [],
  );

  const fieldPlaceholder = (
    item: SecretRequestPromptItem,
  ): string | undefined =>
    computerOffline
      ? 'Unavailable while offline'
      : item.held === true
        ? 'Using your saved value'
        : item.required === false
          ? 'Leave empty to skip'
          : undefined;

  const modeOf = (item: SecretRequestPromptItem): FieldMode =>
    item.held === true && (values[item.name] ?? '').trim().length === 0
      ? 'held'
      : 'enter';

  const checks = useMemo(
    () =>
      new Map(
        items.map((item) => [
          item.name,
          checkValue(item, values[item.name] ?? ''),
        ]),
      ),
    [items, values],
  );

  const missingRequired = items.filter(
    (item) =>
      item.required !== false &&
      modeOf(item) === 'enter' &&
      (values[item.name] ?? '').trim().length === 0,
  );
  const blocked = items.some(
    (item) =>
      modeOf(item) === 'enter' && checks.get(item.name)?.blocking !== undefined,
  );
  const provideCount = items.filter(
    (item) =>
      modeOf(item) === 'held' || (values[item.name] ?? '').trim().length > 0,
  ).length;
  const canSubmit =
    !locked && missingRequired.length === 0 && !blocked && provideCount > 0;
  const mismatched = items.flatMap((item) => {
    const mismatch = checks.get(item.name)?.mismatch;
    return modeOf(item) === 'enter' && mismatch !== undefined
      ? [{ item, mismatch }]
      : [];
  });

  const fieldErrorOf = (
    item: SecretRequestPromptItem,
  ): { readonly text: string; readonly mismatch: boolean } | undefined => {
    if (modeOf(item) !== 'enter') return undefined;
    const value = values[item.name] ?? '';
    const check = checks.get(item.name) ?? {};
    if (attempted && item.required !== false && value.trim().length === 0)
      return { text: `Enter ${labelOf(item)}.`, mismatch: false };
    if (attempted && check.blocking !== undefined)
      return { text: check.blocking, mismatch: false };
    if (check.mismatch !== undefined && (attempted || !check.mismatch.partial))
      return { text: mismatchCopy(check.mismatch.prefix), mismatch: true };
    return undefined;
  };
  const shownMismatches = items.flatMap((item) => {
    const error = fieldErrorOf(item);
    return error?.mismatch === true ? [{ item, text: error.text }] : [];
  });
  const mismatchAnnouncement =
    shownMismatches.length === 1 && items.length === 1
      ? (shownMismatches[0]?.text ?? '')
      : shownMismatches
          .map(({ item, text }) => `${labelOf(item)}: ${text}`)
          .join(' ');

  const confirmationValid =
    confirmation !== null &&
    confirmation.revision === revision &&
    confirmation.requestKey === requestKey &&
    canSubmit &&
    mismatched.length > 0;

  const submissionRef = useRef({ revision, requestKey, canSubmit });
  useLayoutEffect(() => {
    submissionRef.current = { revision, requestKey, canSubmit };
    if (!confirmationValid) activeConfirmationRef.current = null;
  });
  useLayoutEffect(() => {
    if (!locked && gateRef.current === 'sending') gateRef.current = 'idle';
  }, [requestKey, locked]);
  useLayoutEffect(() => {
    gateRef.current = 'idle';
    return (): void => {
      activeConfirmationRef.current = null;
      gateRef.current = 'closed';
    };
  }, []);

  useEffect(() => {
    if (confirmation === null || confirmationValid) return;
    gateRef.current = 'idle';
    setConfirmation(null);
  }, [confirmation, confirmationValid]);

  const send = (): void => {
    const entered: Record<string, string> = {};
    const useHeld: string[] = [];
    for (const item of items) {
      if (modeOf(item) === 'held') useHeld.push(item.name);
      else {
        const value = values[item.name] ?? '';
        if (value.trim().length > 0) entered[item.name] = value;
      }
    }
    setValues({});
    setVisible({});
    setPasteResult(null);
    setAttempted(false);
    setConfirmation(null);
    setRevision((current) => current + 1);
    onSubmit({ values: entered, useHeld });
  };

  const requestSubmit = (): void => {
    if (gateRef.current !== 'idle') return;
    setAttempted(true);
    if (!canSubmit) return;
    if (mismatched.length > 0) {
      gateRef.current = 'confirming';
      const pending: PendingConfirmation = {
        revision,
        requestKey,
        ownerDocument: rootRef.current?.ownerDocument ?? document,
      };
      activeConfirmationRef.current = pending;
      setConfirmation(pending);
      return;
    }
    gateRef.current = 'sending';
    send();
  };

  function cancelConfirmation(): void {
    activeConfirmationRef.current = null;
    gateRef.current = 'idle';
    setConfirmation(null);
  }

  const close = (): void => {
    cancelConfirmation();
    gateRef.current = 'closed';
    onClose();
  };

  const confirmSend = (): void => {
    if (
      gateRef.current !== 'confirming' ||
      confirmation === null ||
      activeConfirmationRef.current !== confirmation
    )
      return;
    const current = submissionRef.current;
    cancelConfirmation();
    if (
      !current.canSubmit ||
      current.revision !== confirmation.revision ||
      current.requestKey !== confirmation.requestKey
    )
      return;
    gateRef.current = 'sending';
    send();
  };

  const decline = (): void => {
    cancelConfirmation();
    setValues({});
    setVisible({});
    setPasteResult(null);
    setAttempted(false);
    setRevision((current) => current + 1);
    onDecline();
  };

  const fillFromPaste = (
    event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    const parsed = parseDotenvForSecrets(
      event.clipboardData.getData('text'),
      items.map((item) => item.name),
    );
    const names = Object.keys(parsed);
    if (names.length === 0) return;
    event.preventDefault();
    cancelConfirmation();
    setValues((current) => ({ ...current, ...parsed }));
    setRevision((current) => current + 1);
    setPasteResult(
      `Filled ${names.length} of ${items.length} fields from the pasted text.`,
    );
  };

  const handleFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (event.repeat) return;
    requestSubmit();
  };

  useEffect(() => {
    const field = firstFieldRef.current;
    const view = scrollRef.current?.getBoundingClientRect();
    const rect = field?.getBoundingClientRect();
    if (isCoarsePointerNow() || !field || !view || !rect) return;
    if (rect.top >= view.top && rect.bottom <= view.bottom)
      field.focus({ preventScroll: true });
  }, []);

  const notice = settled
    ? { intent: 'neutral' as const, message: SETTLED_NOTICE[settled] }
    : readOnlyHint
      ? { intent: 'neutral' as const, message: readOnlyHint }
      : computerOffline
        ? {
            intent: 'neutral' as const,
            message: computerOfflineNotice(computerName),
          }
        : disconnected
          ? {
              intent: 'neutral' as const,
              message: 'Reconnect to continue.',
            }
          : errorKind === 'submit'
            ? {
                intent: 'destructive' as const,
                message: errorMessage
                  ? `${errorMessage} Enter the values again.`
                  : "Couldn't send the secrets. Enter them again.",
              }
            : errorKind === 'decline'
              ? {
                  intent: 'destructive' as const,
                  message:
                    errorMessage ??
                    "Couldn't decline. The request is still waiting.",
                }
              : null;

  const title =
    items.length === 1
      ? `${agentName} needs a secret`
      : `${agentName} needs ${items.length} secrets`;
  let firstInputAssigned = false;
  const confirmationOpen = confirmation !== null && confirmationValid;
  let confirmationMessage: ReactNode = null;
  if (confirmationOpen) {
    const [only] = mismatched;
    const whole =
      provideCount > 1 ? ` This sends all ${provideCount} values.` : '';
    confirmationMessage =
      mismatched.length === 1 && only !== undefined ? (
        <span className={REPLAY_BLOCK_CLASS}>
          “{labelOf(only.item)}” doesn't start with{' '}
          <span className="font-mono">{only.mismatch.prefix}</span>, so it may
          be the wrong value.
          {whole}
        </span>
      ) : (
        <span className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1.5`}>
          <span>
            These values don't start with their expected prefixes and may be
            wrong:
          </span>
          <ul className="list-disc pl-5">
            {mismatched.map(({ item, mismatch }) => (
              <li key={item.name}>
                {labelOf(item)}: usually starts with{' '}
                <span className="font-mono">{mismatch.prefix}</span>
              </li>
            ))}
          </ul>
          {whole && <span>{whole.trim()}</span>}
        </span>
      );
  }

  return (
    <div
      ref={rootRef}
      data-testid="chat-secret-request-prompt"
      role="group"
      aria-labelledby={titleId}
      className="flex flex-col gap-2 pb-3 text-pretty"
      onKeyDown={(event): void => {
        if (confirmation !== null) {
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
          return;
        }
        closeComposerPromptOnEscape(event, close);
      }}
    >
      <ComposerPromptHeader
        close={{ onClose: close, testId: 'chat-secret-request-close' }}
      >
        <div
          id={titleId}
          className="min-w-0 flex-1 py-1 text-s font-medium fg-primary"
        >
          <span className={REPLAY_BLOCK_CLASS}>{title}</span>
        </div>
      </ComposerPromptHeader>

      <form
        className="-mt-2 flex flex-col gap-3 px-3"
        autoComplete="off"
        noValidate
        onSubmit={(event): void => {
          event.preventDefault();
          requestSubmit();
        }}
      >
        <OverlayScrollArea
          viewportRef={scrollRef}
          className="-mx-1"
          edgeFadeSize={8}
          viewportClassName="max-h-[min(30dvh,24rem)]"
        >
          <div className="flex flex-col gap-3 p-1">
            <div
              className={`${REPLAY_BLOCK_CLASS} text-s fg-secondary break-words`}
              data-testid="chat-secret-request-reason"
            >
              {reason}
            </div>

            {pasteResult !== null && (
              <div className="text-xs fg-secondary" role="status">
                {pasteResult}
              </div>
            )}

            {items.map((item) => {
              const mode = modeOf(item);
              const value = values[item.name] ?? '';
              const check = checks.get(item.name) ?? {};
              const shown = !locked && visible[item.name] === true;
              const error = fieldErrorOf(item)?.text;
              const description =
                item.description !== undefined
                  ? splitDescriptionLink(item.description)
                  : null;
              const assignFirst = !firstInputAssigned && mode === 'enter';
              if (assignFirst) firstInputAssigned = true;
              const toggle = (
                <ComposerIconButton
                  aria-labelledby={`${helperId}-${item.name}-visibility`}
                  aria-pressed={shown}
                  disabled={locked}
                  onClick={(): void =>
                    setVisible((current) => ({
                      ...current,
                      [item.name]: !shown,
                    }))
                  }
                  data-testid={`chat-secret-request-toggle-${item.name}`}
                >
                  <span
                    id={`${helperId}-${item.name}-visibility`}
                    className={`${REPLAY_BLOCK_CLASS} sr-only`}
                  >
                    {shown ? `Hide ${labelOf(item)}` : `Show ${labelOf(item)}`}
                  </span>
                  {shown ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
                </ComposerIconButton>
              );
              return (
                <div key={item.name} className="flex flex-col gap-1.5">
                  <FormField
                    label={
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span
                          id={`${helperId}-${item.name}-label`}
                          className={REPLAY_BLOCK_CLASS}
                        >
                          {labelOf(item)}
                        </span>
                        {labelOf(item) !== item.name && (
                          <span
                            className={`${REPLAY_BLOCK_CLASS} rounded-sm bg-subtle px-1.5 py-0.5 font-mono text-xs fg-secondary`}
                          >
                            {item.name}
                          </span>
                        )}
                      </span>
                    }
                    {...(item.required === false
                      ? { labelMeta: 'Optional' }
                      : {})}
                    {...(description !== null
                      ? {
                          description: (
                            <span className={REPLAY_BLOCK_CLASS}>
                              {description.text}
                              {description.link !== null && (
                                <>
                                  {description.text.length > 0 ? ' ' : null}
                                  <TextLink
                                    href={description.link.href}
                                    variant="inline"
                                    replayBlock
                                    withIcon
                                    className="align-bottom"
                                    aria-label={`Open ${description.link.host} to find ${labelOf(item)}`}
                                    data-testid={`chat-secret-request-description-link-${item.name}`}
                                  >
                                    Open {description.link.host}
                                    <ArrowUpRightIcon size={12} aria-hidden />
                                  </TextLink>
                                </>
                              )}
                            </span>
                          ),
                        }
                      : {})}
                    {...(error !== undefined ? { error } : {})}
                    dataTestId={`chat-secret-request-field-${item.name}`}
                  >
                    {(formControl) => {
                      const control = {
                        ...formControl,
                        'aria-describedby': [
                          formControl['aria-describedby'],
                          mode === 'held'
                            ? `${helperId}-${item.name}-held`
                            : undefined,
                          helperId,
                        ]
                          .filter(
                            (id): id is string =>
                              id !== undefined && id.length > 0,
                          )
                          .join(' '),
                      };
                      return (
                        <div className="flex flex-col gap-1.5">
                          <div
                            className={
                              item.kind === 'multiline' && !shown
                                ? `${REPLAY_BLOCK_CLASS} ${MULTILINE_MASK_CLASS}`
                                : REPLAY_BLOCK_CLASS
                            }
                          >
                            {item.kind === 'multiline' ? (
                              <TextArea
                                {...control}
                                mono
                                rows={4}
                                autoComplete="off"
                                spellCheck={false}
                                disabled={locked}
                                value={value}
                                ref={
                                  assignFirst
                                    ? (element): void => {
                                        firstFieldRef.current = element;
                                      }
                                    : undefined
                                }
                                placeholder={fieldPlaceholder(item)}
                                onPaste={fillFromPaste}
                                onChange={(event): void =>
                                  setValue(item.name, event.target.value)
                                }
                                data-testid={`chat-secret-request-input-${item.name}`}
                              />
                            ) : (
                              <TextInput
                                {...control}
                                type={shown ? 'text' : 'password'}
                                mono
                                autoComplete="off"
                                spellCheck={false}
                                data-1p-ignore
                                data-lpignore="true"
                                data-bwignore
                                disabled={locked}
                                value={value}
                                ref={
                                  assignFirst
                                    ? (element): void => {
                                        firstFieldRef.current = element;
                                      }
                                    : undefined
                                }
                                placeholder={fieldPlaceholder(item)}
                                trailing={toggle}
                                onKeyDown={handleFieldKeyDown}
                                onPaste={fillFromPaste}
                                onChange={(event): void =>
                                  setValue(item.name, event.target.value)
                                }
                                data-testid={`chat-secret-request-input-${item.name}`}
                              />
                            )}
                          </div>
                          {item.kind === 'multiline' && <div>{toggle}</div>}
                        </div>
                      );
                    }}
                  </FormField>
                  {item.held === true && mode === 'held' && (
                    <span
                      id={`${helperId}-${item.name}-held`}
                      className="text-xs fg-tertiary"
                    >
                      Enter a new value to change it.
                    </span>
                  )}
                  {mode === 'enter' &&
                    error === undefined &&
                    (check.ok || check.warning) && (
                      <div className="flex flex-col gap-0.5 text-xs">
                        {check.ok && (
                          <span className={`${REPLAY_BLOCK_CLASS} fg-positive`}>
                            {check.ok}
                          </span>
                        )}
                        {check.warning && (
                          <span className="fg-attention">{check.warning}</span>
                        )}
                      </div>
                    )}
                </div>
              );
            })}
          </div>
        </OverlayScrollArea>

        <p className="text-xs fg-tertiary">
          <span data-testid="chat-secret-request-footer">
            {FOOTER_COPY[accessMode]}
          </span>{' '}
          {storage === 'session' && (
            <>
              <span data-testid="chat-secret-request-session-storage">
                Only available in this session.
              </span>{' '}
            </>
          )}
          <span
            id={helperId}
            className="fg-secondary"
            data-testid="chat-secret-request-login-helper"
          >
            {loginHelperCopy(appName)}
          </span>
        </p>

        <div
          role="status"
          aria-live="polite"
          className={`${REPLAY_BLOCK_CLASS} sr-only`}
          data-testid="chat-secret-request-mismatch-status"
        >
          {mismatchAnnouncement}
        </div>

        {notice && (
          <Notice
            errorSource="chat-secret-request-notice"
            intent={notice.intent}
            data-testid="chat-secret-request-notice"
          >
            {notice.message}
          </Notice>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            size="compact"
            disabled={locked}
            aria-busy={busy === 'decline'}
            onClick={decline}
            data-testid="chat-secret-request-decline"
          >
            Decline
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={locked || (attempted && !canSubmit)}
            aria-busy={busy === 'submit'}
            data-testid="chat-secret-request-provide"
          >
            {shownMismatches.length > 0
              ? 'Send anyway…'
              : provideCount <= 1
                ? 'Provide'
                : `Provide ${provideCount}`}
          </Button>
        </div>
        {confirmationOpen && (
          <ConfirmDialog
            title="Send anyway?"
            message={confirmationMessage}
            confirmLabel="Send anyway"
            focusCancel
            onConfirm={confirmSend}
            onCancel={cancelConfirmation}
            ownerDocument={confirmation.ownerDocument}
            dataTestId="chat-secret-request-mismatch-dialog"
            confirmTestId="chat-secret-request-mismatch-confirm"
            cancelTestId="chat-secret-request-mismatch-cancel"
          />
        )}
      </form>
    </div>
  );
}
