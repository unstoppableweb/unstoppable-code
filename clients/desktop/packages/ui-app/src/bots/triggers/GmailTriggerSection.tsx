'use client';

/**
 * The Gmail tab once Gmail is set up (CAN-10507): the computer's Gmail
 * status while New email is on, the New email toggle, then the filter.
 *
 * - The status is one `Notice` with at most two buttons, Connect Gmail in
 *   Claude and Check again, each only where the host gives it.
 * - Each filter field saves on blur or Enter, after the same check the
 *   stored settings use; text they would refuse shows an error under the
 *   field and saves nothing. A save sends the whole filter: the edited
 *   field and the other two as shown.
 * - Read only (web Remote Control): the filter as text. From addresses are
 *   kept out of session replay; Subject words and the Label are masked.
 */
import { useId, useState, type JSX, type KeyboardEvent } from 'react';
import {
  parseBotGmailFromInput,
  parseBotGmailLabelInput,
  parseBotGmailSubjectInput,
  type BotGmailFilterInput,
  type BotGmailTriggerShown,
  type BotTriggerChange,
} from '@canopy/protocol/bots/bot-triggers';
import {
  FieldError,
  Notice,
  NoticeButton,
  SettingsRowsRow,
  SettingsRowsSection,
  Stack,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_TRIGGERS_COPY } from '../bots-copy';
import { EventToggleRow } from './EventToggleRow';
import { gmailStatusLine, type BotGmailTrigger } from './gmail-trigger';

const COPY = BOT_TRIGGERS_COPY.gmail;

export function GmailTriggerSection({
  settings,
  gmail,
  readOnly,
  onChange,
  id,
  filtersOnly = false,
}: {
  readonly settings: BotGmailTriggerShown;
  readonly gmail: BotGmailTrigger;
  readonly readOnly: boolean;
  readonly onChange: (change: BotTriggerChange) => void;
  readonly id: string;
  /** Editing the one Gmail trigger: its filters, without its switch. */
  readonly filtersOnly?: boolean;
}): JSX.Element {
  const listening = settings.events.new_mail;
  const save = (filter: {
    readonly from: string[];
    readonly subject: string[];
    readonly label: string | null;
  }): void => onChange({ op: 'setGmailFilter', ...filter });
  const shown = {
    from: settings.from,
    subject: settings.subject,
    label: settings.label,
  };
  return (
    <Stack gap="section">
      {listening ? <GmailStatus gmail={gmail} id={id} /> : null}
      {filtersOnly ? null : (
        <SettingsRowsSection dataTestId={`${id}-section`}>
          <EventToggleRow
            name={BOT_TRIGGERS_COPY.events.new_mail}
            line={COPY.eventLine}
            checked={listening}
            disabled={readOnly}
            onChange={(on): void =>
              onChange({
                op: 'setEvent',
                source: 'gmail',
                kind: 'new_mail',
                on,
              })
            }
            testId={`${id}-event-new_mail`}
          />
        </SettingsRowsSection>
      )}
      <SettingsRowsSection title={COPY.filterTitle} dataTestId={`${id}-filter`}>
        <FilterRow
          label={COPY.from}
          line={COPY.fromLine}
          placeholder={COPY.fromPlaceholder}
          shown={settings.from.join(', ')}
          parse={parseBotGmailFromInput}
          errorText={(error): string =>
            error === 'too_many'
              ? COPY.errors.fromTooMany
              : COPY.errors.fromInvalid
          }
          format={(value): string => value.join(', ')}
          onSave={(from): void => save({ ...shown, from })}
          readOnly={readOnly}
          replayClass={REPLAY_BLOCK_CLASS}
          testId={`${id}-from`}
        />
        <FilterRow
          label={COPY.subject}
          line={COPY.subjectLine}
          placeholder={COPY.subjectPlaceholder}
          shown={settings.subject.join(' ')}
          parse={parseBotGmailSubjectInput}
          errorText={(error): string =>
            error === 'too_many'
              ? COPY.errors.subjectTooMany
              : COPY.errors.subjectInvalid
          }
          format={(value): string => value.join(' ')}
          onSave={(subject): void => save({ ...shown, subject })}
          readOnly={readOnly}
          replayClass={REPLAY_MASK_CLASS}
          testId={`${id}-subject`}
        />
        <FilterRow
          label={COPY.label}
          line={COPY.labelLine}
          placeholder={COPY.labelPlaceholder}
          shown={settings.label ?? ''}
          parse={parseBotGmailLabelInput}
          errorText={(): string => COPY.errors.labelInvalid}
          format={(value): string => value ?? ''}
          onSave={(label): void => save({ ...shown, label })}
          readOnly={readOnly}
          replayClass={REPLAY_MASK_CLASS}
          testId={`${id}-label`}
        />
      </SettingsRowsSection>
    </Stack>
  );
}

/** One filter field: its saved value, or the person's draft while edited. */
function FilterRow<T>({
  label,
  line,
  placeholder,
  shown,
  parse,
  errorText,
  format,
  onSave,
  readOnly,
  replayClass,
  testId,
}: {
  readonly label: string;
  readonly line: string;
  readonly placeholder: string;
  /** The saved value as text. */
  readonly shown: string;
  readonly parse: (text: string) => BotGmailFilterInput<T>;
  readonly errorText: (error: 'invalid' | 'too_many') => string;
  readonly format: (value: T) => string;
  readonly onSave: (value: T) => void;
  readonly readOnly: boolean;
  readonly replayClass: string;
  readonly testId: string;
}): JSX.Element {
  const inputId = useId();
  const errorId = `${inputId}-error`;
  // The draft follows the saved value until the person edits it, and again
  // once a save (here or in another window) changes it.
  const [draft, setDraft] = useState({ from: shown, text: shown });
  const [error, setError] = useState<string | null>(null);
  if (draft.from !== shown) {
    setDraft({ from: shown, text: shown });
    setError(null);
  }
  if (readOnly)
    return (
      <SettingsRowsRow
        label={label}
        description={line}
        fact
        control={
          <span
            className={`text-s fg-secondary ${shown === '' ? '' : replayClass}`}
            data-testid={testId}
          >
            {shown === '' ? BOT_TRIGGERS_COPY.readOnly.notSet : shown}
          </span>
        }
        dataTestId={`${testId}-row`}
      />
    );
  const commit = (): void => {
    const parsed = parse(draft.text);
    if (!parsed.ok) {
      setError(errorText(parsed.error));
      return;
    }
    const text = format(parsed.value);
    setDraft({ from: shown, text });
    if (text !== shown) onSave(parsed.value);
  };
  return (
    <SettingsRowsRow
      label={label}
      description={line}
      htmlFor={inputId}
      dataTestId={`${testId}-row`}
    >
      <TextInput
        id={inputId}
        density="settings"
        value={draft.text}
        placeholder={placeholder}
        onChange={(event): void => {
          setDraft({ from: shown, text: event.target.value });
          setError(null);
        }}
        onBlur={commit}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>): void => {
          if (event.key === 'Enter') commit();
        }}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        data-testid={testId}
        autoComplete="off"
        spellCheck={false}
      />
      {error === null ? null : (
        <FieldError id={errorId} announce data-testid={`${testId}-error`}>
          {error}
        </FieldError>
      )}
    </SettingsRowsRow>
  );
}

/** The computer's Gmail status, with Connect and Check again. */
function GmailStatus({
  gmail,
  id,
}: {
  readonly gmail: BotGmailTrigger;
  readonly id: string;
}): JSX.Element | null {
  const status = gmailStatusLine(gmail.status);
  if (status === null) return null;
  const { check, onConnect } = gmail;
  const details = [...status.details];
  if (check?.note === 'unchanged') details.push(COPY.checkedMomentsAgo);
  if (check?.note === 'failed') details.push(COPY.checkFailed);
  const actions = (
    <>
      {status.connect && onConnect !== undefined ? (
        <NoticeButton onClick={onConnect} data-testid={`${id}-connect`}>
          {COPY.connect}
        </NoticeButton>
      ) : null}
      {status.checkable && check !== undefined ? (
        <NoticeButton
          busy={check.busy}
          busyLabel={COPY.checking}
          onClick={check.run}
          data-testid={`${id}-check`}
        >
          {COPY.checkAgain}
        </NoticeButton>
      ) : null}
    </>
  );
  return (
    <Notice
      intent={status.attention ? 'attention' : 'neutral'}
      data-testid={`${id}-status`}
      actions={actions}
      detail={
        details.length === 0 ? undefined : (
          <span data-testid={`${id}-status-detail`}>{details.join(' ')}</span>
        )
      }
      announceDetail
    >
      {status.line}
    </Notice>
  );
}
