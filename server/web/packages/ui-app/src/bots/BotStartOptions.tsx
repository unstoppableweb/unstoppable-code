'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { BOT_TRIGGER_EVENT_KINDS } from '@canopy/protocol/bots/bot-triggers';
import {
  Button,
  ChoiceField,
  EmptyState,
  FormField,
  Surface,
  TextInput,
  type SelectOption,
} from '@canopy/ui-shared/components';
import { TranscriptCard } from '@canopy/ui-shared/components/chat';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import {
  BotSourceLogo,
  type BotStartChoice,
  type BotStartSource,
} from './bot-starts-when';
import {
  BOT_SCHEDULES_COPY,
  BOT_START_COPY,
  BOT_TRIGGERS_COPY,
  NEW_BOT_SETUP_COPY,
} from './bots-copy';
import { BotSchedulePresetPicker } from './schedules/BotSchedulePresetPicker';
import { SOURCE_GLYPHS } from './triggers/BotTriggersPanel';

const COPY = BOT_START_COPY;
const PICKER_COPY = BOT_SCHEDULES_COPY.picker;

export const BOT_START_SOURCES: readonly BotStartSource[] = [
  'github',
  'linear',
  'telegram',
  'gmail',
  'webhook',
];

const TELEGRAM_EVENT = 'messages';

export function botStartTicked(
  value: BotStartChoice,
  source: BotStartSource,
): readonly string[] {
  if (source === 'telegram')
    return value.answersTelegram === true ? [TELEGRAM_EVENT] : [];
  return value.triggers[source] ?? [];
}

function withTicked(
  value: BotStartChoice,
  source: BotStartSource,
  events: readonly string[],
): BotStartChoice {
  return source === 'telegram'
    ? { ...value, answersTelegram: events.length > 0 }
    : { ...value, triggers: { ...value.triggers, [source]: events } };
}

export const BOT_START_DEFAULT_SCHEDULE = '0 9 * * 1-5';

export function botStartEvents(
  source: BotStartSource,
): readonly { readonly id: string; readonly label: string }[] {
  if (source === 'telegram')
    return [{ id: TELEGRAM_EVENT, label: COPY.telegramMessages }];
  const labels: Readonly<Record<string, string>> = BOT_TRIGGERS_COPY.events;
  const kinds: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
  return kinds.map((kind) => ({ id: kind, label: labels[kind] ?? kind }));
}

export interface BotStartSetup {
  readonly title: ReactNode;
  readonly line: ReactNode;
  readonly action?: ReactNode;
}

export type BotStartRoutine =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unreadable' }
  | {
      readonly kind: 'held' | 'new';
      readonly name: string;
      readonly prompt: string;
    };

export interface BotStartPartFailure {
  readonly part: keyof typeof BOT_START_COPY.parts;
  readonly reason: keyof typeof BOT_START_COPY.failed;
  readonly message?: string;
}

export interface BotStartOptionsProps {
  readonly value: BotStartChoice;
  readonly onChange: (next: BotStartChoice) => void;
  readonly triggersShown: boolean;
  readonly sources?: readonly BotStartSource[];
  readonly timeOptions: (keep: string) => readonly SelectOption[];
  readonly timeZoneNote: string;
  readonly cronProblem: (expression: string) => Promise<string | null>;
  readonly setupFor: (source: BotStartSource) => BotStartSetup | null;
  readonly noteFor?: (source: BotStartSource) => ReactNode;
  readonly routine: BotStartRoutine;
  readonly failures: readonly BotStartPartFailure[];
  readonly onRetry: (() => void) | null;
  readonly busy: boolean;
  readonly onTurnOn: () => void;
}

function scheduleWords(expression: string): string {
  const described = describeSchedule({ kind: 'cron', expression });
  return described.kind === 'cron' && described.words !== null
    ? described.words
    : expression;
}

function sourceName(source: BotStartSource): string {
  return source === 'telegram'
    ? BOT_TRIGGERS_COPY.telegram.tab
    : BOT_TRIGGERS_COPY.sources[source];
}

export function botStartBlockedBy(
  value: BotStartChoice,
  triggersShown: boolean,
  setupFor: (source: BotStartSource) => BotStartSetup | null,
  sources: readonly BotStartSource[] = BOT_START_SOURCES,
): BotStartSource | null {
  if (!triggersShown || !value.triggersOn) return null;
  return (
    sources.find(
      (source) =>
        botStartTicked(value, source).length > 0 && setupFor(source) !== null,
    ) ?? null
  );
}

function RoutinePreview({
  routine,
  expression,
}: {
  readonly routine: BotStartRoutine;
  readonly expression: string;
}): JSX.Element {
  if (routine.kind === 'loading' || routine.kind === 'unreadable')
    return (
      <p
        className="text-s fg-tertiary"
        role="status"
        data-testid="bot-start-routine-status"
      >
        {routine.kind === 'loading'
          ? COPY.routineLoading
          : COPY.routineUnreadable}
      </p>
    );
  return (
    <Surface
      variant="outline"
      padding="compact"
      gap="tight"
      data-testid="bot-start-routine"
    >
      <span className="text-xs fg-tertiary">{COPY.routineHeading}</span>
      <span className="text-s fg-primary" data-testid="bot-start-routine-name">
        <span className={REPLAY_BLOCK_CLASS}>{routine.name}</span>
        <span className={`fg-tertiary ${REPLAY_BLOCK_CLASS}`}>
          {' '}
          · {scheduleWords(expression)}
        </span>
      </span>
      <p
        className={`whitespace-pre-wrap text-s fg-secondary ${REPLAY_BLOCK_CLASS}`}
        data-testid="bot-start-routine-prompt"
      >
        {routine.prompt}
      </p>
      <span
        className="text-xs fg-tertiary"
        data-testid="bot-start-routine-release"
      >
        {routine.kind === 'held' ? COPY.routineHeld : COPY.routineNew}
      </span>
    </Surface>
  );
}

function routineShown(routine: BotStartRoutine): string {
  return routine.kind === 'loading' || routine.kind === 'unreadable'
    ? routine.kind
    : JSON.stringify([routine.kind, routine.name, routine.prompt]);
}

export function BotStartOptions({
  value,
  onChange,
  triggersShown,
  sources = BOT_START_SOURCES,
  timeOptions,
  timeZoneNote,
  cronProblem,
  setupFor,
  noteFor,
  routine,
  failures,
  onRetry,
  busy,
  onTurnOn,
}: BotStartOptionsProps): JSX.Element {
  const firstTicked =
    sources.find((source) => botStartTicked(value, source).length > 0) ??
    'github';
  const [picked, setShown] = useState<BotStartSource | null>(null);
  const shown =
    picked !== null && sources.includes(picked) ? picked : firstTicked;
  const setup = setupFor(shown);
  const ticked = botStartTicked(value, shown);
  const toggleEvent = (id: string): void => {
    setShown(shown);
    const next = ticked.includes(id)
      ? ticked.filter((event) => event !== id)
      : [...ticked, id];
    onChange(withTicked(value, shown, next));
  };
  const expression = value.schedule ?? BOT_START_DEFAULT_SCHEDULE;
  const [cronError, setCronError] = useState<{
    readonly expression: string;
    readonly message: string;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const shownCronError =
    cronError?.expression === expression ? cronError.message : null;
  const shownRoutine = routineShown(routine);
  const latest = useRef({ value, shownRoutine });
  latest.current = { value, shownRoutine };
  const pending = useRef<symbol | null>(null);
  useEffect(
    () => (): void => {
      pending.current = null;
    },
    [],
  );
  const turnOn = (): void => {
    if (!value.scheduleOn) {
      onTurnOn();
      return;
    }
    const press = Symbol('turn-on');
    pending.current = press;
    const pressed = value;
    const pressedRoutine = shownRoutine;
    const send = onTurnOn;
    const checked = expression;
    setChecking(true);
    void cronProblem(checked)
      .then((problem): void => {
        if (
          pending.current !== press ||
          latest.current.value !== pressed ||
          latest.current.shownRoutine !== pressedRoutine
        )
          return;
        if (problem === null) send();
        else setCronError({ expression: checked, message: problem });
      })
      .finally((): void => {
        if (pending.current === press) pending.current = null;
        setChecking(false);
      });
  };
  const routineReady =
    !value.scheduleOn ||
    (routine.kind !== 'loading' && routine.kind !== 'unreadable');
  const blockedBy = botStartBlockedBy(value, triggersShown, setupFor, sources);
  const note = setup === null ? noteFor?.(shown) : undefined;
  return (
    <div className="flex flex-col gap-3" data-testid="bot-start-options">
      <TranscriptCard>
        <div className="flex flex-col gap-1 p-2">
          <ChoiceField
            kind="checkbox"
            layout="row"
            checked
            disabled
            focusableWhenDisabled
            label={COPY.messages}
            description={COPY.messagesLine}
            data-testid="bot-start-messages"
          />
          <ChoiceField
            kind="checkbox"
            layout="row"
            checked={value.scheduleOn}
            onChange={(): void =>
              onChange({
                ...value,
                scheduleOn: !value.scheduleOn,
                schedule: expression,
              })
            }
            label={COPY.schedule}
            description={COPY.scheduleLine}
            data-testid="bot-start-schedule"
          />
          {value.scheduleOn ? (
            <div className="flex flex-col gap-2 pb-2 pl-9 pr-2">
              <BotSchedulePresetPicker
                expression={expression}
                onExpressionChange={(schedule): void =>
                  onChange({ ...value, schedule })
                }
                timeOptions={timeOptions}
                timeZoneNote={timeZoneNote}
                custom={
                  <FormField
                    label={PICKER_COPY.cron}
                    description={PICKER_COPY.cronHint}
                    error={
                      shownCronError === null ? null : (
                        <span className={REPLAY_BLOCK_CLASS}>
                          {shownCronError}
                        </span>
                      )
                    }
                    announce
                  >
                    {(control) => (
                      <TextInput
                        {...control}
                        type="text"
                        mono
                        value={expression}
                        spellCheck={false}
                        onChange={(event): void =>
                          onChange({ ...value, schedule: event.target.value })
                        }
                        data-testid="bot-start-schedule-cron"
                      />
                    )}
                  </FormField>
                }
                testIdPrefix="bot-start-schedule-preset"
              />
              <RoutinePreview routine={routine} expression={expression} />
            </div>
          ) : null}
          {triggersShown ? (
            <ChoiceField
              kind="checkbox"
              layout="row"
              checked={value.triggersOn}
              onChange={(): void =>
                onChange({ ...value, triggersOn: !value.triggersOn })
              }
              label={COPY.triggers}
              description={
                <span>
                  {COPY.triggersLine}{' '}
                  <span className="inline-flex gap-1 align-middle">
                    {sources
                      .filter((source) => source !== 'webhook')
                      .map((source) => (
                        <BotSourceLogo key={source} source={source} />
                      ))}
                  </span>{' '}
                  {COPY.triggersLineWebhook}{' '}
                  <span className="inline-flex">
                    <BotSourceLogo source="webhook" />
                  </span>{' '}
                  {COPY.webhook}
                </span>
              }
              data-testid="bot-start-triggers"
            />
          ) : null}
          {triggersShown && value.triggersOn ? (
            <div className="flex flex-col gap-3 pb-2 pl-9 pr-2">
              <div
                role="group"
                aria-label={COPY.sourcesLabel}
                className="flex flex-wrap gap-1.5"
              >
                {sources.map((source) => {
                  const Icon = SOURCE_GLYPHS[source];
                  const count = botStartTicked(value, source).length;
                  return (
                    <Button
                      key={source}
                      variant="secondary"
                      size="compact"
                      aria-pressed={shown === source}
                      pressedHover
                      onClick={(): void => setShown(source)}
                      data-testid={`bot-start-source-${source}`}
                    >
                      <span
                        className={
                          shown === source ? 'fg-primary' : 'fg-tertiary'
                        }
                      >
                        <Icon size="sm" />
                      </span>
                      {sourceName(source)}
                      {count > 0 ? (
                        <span className="fg-tertiary">· {count}</span>
                      ) : null}
                    </Button>
                  );
                })}
              </div>
              {setup !== null ? (
                <EmptyState
                  testId={`bot-start-setup-${shown}`}
                  art={SOURCE_GLYPHS[shown]}
                  title={setup.title}
                  subtitle={setup.line}
                  inset="none"
                  action={
                    ticked.length === 0 ? (
                      setup.action
                    ) : (
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {setup.action}
                        <Button
                          variant="ghost"
                          size="compact"
                          onClick={(): void =>
                            onChange(withTicked(value, shown, []))
                          }
                          data-testid={`bot-start-skip-${shown}`}
                        >
                          {COPY.skipSource(sourceName(shown))}
                        </Button>
                      </div>
                    )
                  }
                />
              ) : (
                <div
                  className="flex flex-col"
                  data-testid={`bot-start-events-${shown}`}
                >
                  {botStartEvents(shown).map((event) => (
                    <ChoiceField
                      key={event.id}
                      kind="checkbox"
                      layout="row"
                      checked={ticked.includes(event.id)}
                      onChange={(): void => toggleEvent(event.id)}
                      label={event.label}
                      data-testid={`bot-start-event-${shown}-${event.id}`}
                    />
                  ))}
                  {note === undefined || note === null ? null : (
                    <div className="px-2 pt-1 text-xs fg-tertiary">{note}</div>
                  )}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </TranscriptCard>
      {failures.map((failure) => (
        <div
          key={failure.part}
          className="flex flex-wrap items-center gap-2"
          data-testid={`bot-start-failure-${failure.part}`}
        >
          <p className="text-s fg-tertiary" role="status">
            {`${COPY.parts[failure.part]} ${COPY.failed[failure.reason]}`}
            {failure.message === undefined ? null : ` ${failure.message}`}
          </p>
          {onRetry === null ? null : (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={onRetry}
              data-testid={`bot-start-retry-${failure.part}`}
            >
              {NEW_BOT_SETUP_COPY.tryAgain}
            </Button>
          )}
        </div>
      ))}
      <div className="flex flex-col items-start gap-1.5">
        <Button
          variant="primary"
          loading={busy}
          loadingLabel={COPY.turningOn}
          disabled={busy || checking || !routineReady || blockedBy !== null}
          onClick={turnOn}
          data-testid="bot-start-turn-on"
        >
          {COPY.turnOn}
        </Button>
        <span className="text-xs fg-tertiary" data-testid="bot-start-hint">
          {blockedBy === null
            ? COPY.changeLater
            : COPY.finishSetup(sourceName(blockedBy))}
        </span>
      </div>
    </div>
  );
}
