'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  Button,
  ChoiceField,
  DateField,
  FieldError,
  FormField,
  SegmentedControl,
  Select,
  Stack,
  TextInput,
  toIsoDateValue,
  type SelectOption,
} from '@canopy/ui-shared/components';
import {
  readCronPreset,
  writeCronPreset,
  type CronPreset,
  type CronPresetKind,
} from '@canopy/ui-shared/lib/cron-presets';
import { formatNextRun, formatOneTimeTrigger } from '../workflow-time';
import { shownElement, touchField, useFieldRequests } from './async-answer';

/**
 * A schedule as Setup edits it: whether it repeats (a five-field cron) or
 * runs one time (a local day and time), with both timings kept, as the
 * automation form keeps them: switching between them changes only `kind`,
 * so switching back finds the other timing as it was.
 */
export interface ScheduleSetupValue {
  readonly kind: 'cron' | 'one_time';
  readonly expression: string;
  readonly date: string;
  readonly time: string;
}

/** What a cron's preview shows once worked out. */
export interface ScheduleSetupPreview {
  readonly runs: readonly number[] | null;
  readonly problem: string | null;
}

export interface ScheduleSetupProps {
  readonly value: ScheduleSetupValue;
  /** Writes the schedule; nothing is written when it reads the same. */
  readonly onChange: (next: ScheduleSetupValue) => void;
  /** Offers switching between repeating and one time. */
  readonly allowKindChange?: boolean;
  /**
   * The host's time choices (`HH:MM`): every quarter hour, plus `keep`, with
   * the times that have passed on `date` (today) not choosable.
   */
  readonly timeOptions: (
    keep: string,
    date: string | null,
  ) => readonly SelectOption[];
  /**
   * A cron that reads, worked out once typing pauses: its next runs as the
   * scheduler works them out (null when this Setup doesn't list them), and
   * why it can't be saved though it reads (it never runs). The host's scan
   * gives the renderer back as it goes and stops when `signal` aborts; it
   * resolves, never rejects, and null means nothing to show.
   */
  readonly preview: (
    expression: string,
    signal: AbortSignal,
  ) => Promise<ScheduleSetupPreview | null>;
  /** Why a cron can't be read: checked as it's typed, so it must be cheap. */
  readonly cronProblem: (expression: string) => string | null;
  /**
   * Whether this Setup is on screen. A host that keeps it mounted while
   * hidden (another section) passes false: it works nothing out then, and
   * does once shown again. Defaults to true.
   */
  readonly active?: boolean;
  /** When a one-time schedule runs, as a timestamp, or null while unset. */
  readonly oneTimeAt: (date: string, time: string) => number | null;
  /**
   * Turns a description into a cron (the automation form's generator);
   * absent where the host has none.
   */
  readonly describe?: (
    description: string,
  ) => Promise<
    | { readonly ok: true; readonly expression: string }
    | { readonly ok: false; readonly error: string }
  >;
  readonly now?: () => number;
  readonly readonly?: boolean;
  /**
   * Which time zone a repeating schedule's times are in; the computer's by
   * default. A one-time schedule's day and time are always read in this
   * computer's zone, and say so.
   */
  readonly cronTimeZoneNote?: string;
}

const LOCAL_TIME_ZONE_NOTE = 'Times are in this computer’s time zone.';

const REPEAT_OPTIONS: readonly SelectOption[] = [
  { value: 'hourly', label: 'Hourly' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'custom', label: 'Custom' },
];

/**
 * The field a schedule's generated cron is asked for under, shared with the
 * automation form's own generator over the same form.
 */
const SCHEDULE_FIELD = 'automation-cron';

/** How long typing pauses before the next runs are worked out. */
const PREVIEW_DELAY_MS = 150;

/** The longest wait `setTimeout` keeps (about 24 days). */
const MAX_TIMER_MS = 2_147_483_647;

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function isPresetKind(value: string): value is CronPresetKind {
  return REPEAT_OPTIONS.some((option) => option.value === value);
}

function pad(value: number): string {
  return value < 10 ? `0${String(value)}` : String(value);
}

function timeOf(preset: CronPreset): { hour: number; minute: number } {
  switch (preset.kind) {
    case 'hourly':
      return { hour: 9, minute: preset.minute };
    case 'daily':
    case 'weekly':
    case 'monthly':
      return { hour: preset.hour, minute: preset.minute };
    case 'custom':
      return { hour: 9, minute: 0 };
  }
}

/** A preset of `kind` that keeps what the current one has in common. */
function presetOfKind(kind: CronPresetKind, current: CronPreset): CronPreset {
  const { hour, minute } = timeOf(current);
  switch (kind) {
    case 'hourly':
      return { kind, minute };
    case 'daily':
      return { kind, hour, minute };
    case 'weekly':
      return {
        kind,
        days: current.kind === 'weekly' ? current.days : [1, 2, 3, 4, 5],
        hour,
        minute,
      };
    case 'monthly':
      return {
        kind,
        day: current.kind === 'monthly' ? current.day : 1,
        hour,
        minute,
      };
    case 'custom':
      return {
        kind,
        expression:
          current.kind === 'custom'
            ? current.expression
            : (writeCronPreset(current) ?? ''),
      };
  }
}

const MINUTE_OPTIONS = (keep: number): readonly SelectOption[] => {
  const minutes = new Set([0, 15, 30, 45, keep]);
  return [...minutes]
    .sort((a, b) => a - b)
    .map((minute) => ({
      value: String(minute),
      label: `:${pad(minute)}`,
    }));
};

const MONTH_DAYS: readonly SelectOption[] = Array.from(
  { length: 31 },
  (_, index) => ({ value: String(index + 1), label: String(index + 1) }),
);

/**
 * When a schedule runs (CAN-7836 phase 07): how often it repeats as a
 * preset (Hourly, Daily, Weekly, Monthly) or a cron of its own, with the
 * time zone it runs in and its next three runs, or one time in the future.
 * A cron the presets can't show opens as Custom with its text unchanged.
 */
export function ScheduleSetup({
  value,
  onChange,
  allowKindChange = false,
  timeOptions,
  preview: workOut,
  cronProblem,
  active = true,
  oneTimeAt,
  describe,
  now = Date.now,
  readonly = false,
  cronTimeZoneNote = LOCAL_TIME_ZONE_NOTE,
}: ScheduleSetupProps): JSX.Element {
  // The cron editor, once open (Edit as cron expression, Custom, or typing
  // in it), stays open until a preset is picked from Repeats, so a cron
  // typed through a value a preset could show isn't swapped for that
  // preset mid-typing. The cron text is the schedule; presets are a view.
  const [customChosen, setCustomChosen] = useState(false);
  const [description, setDescription] = useState('');
  const [describeError, setDescribeError] = useState<string | null>(null);
  const [describing, setDescribing] = useState(false);
  // The schedule as it is now and the host's writer, for an answer that
  // arrives later: one for a schedule changed since, or a Setup closed
  // since, is dropped.
  const requests = useFieldRequests();
  const latest = useRef({ value, onChange, mounted: true });
  latest.current = { value, onChange, mounted: true };
  useEffect(() => {
    latest.current.mounted = true;
    return (): void => {
      latest.current.mounted = false;
    };
  }, []);
  const cronText = value.kind === 'cron' ? value.expression : null;
  // Checked once per cron text, not on every keystroke elsewhere.
  const problem = useMemo(
    () => (cronText === null ? null : cronProblem(cronText)),
    [cronText, cronProblem],
  );
  // The next runs, worked out after typing pauses and off the render: a
  // sparse cron (February 29) takes the scheduler's calculation a while.
  // A result belongs to the schedule it was worked out for: its cron, and
  // the host's `preview` (which changes with where the schedule runs). It's
  // shown and refreshed only while both are still the schedule's, and only
  // while it repeats.
  const [preview, setPreview] = useState<{
    readonly expression: string;
    readonly source: ScheduleSetupProps['preview'];
    readonly runs: readonly number[] | null;
    readonly problem: string | null;
    readonly topUp: boolean;
  } | null>(null);
  // A result is kept with only the runs still to come: one that passed
  // while the scan ran is dropped, and `topUp` says to work it out again
  // from now, once (a host whose clock differs from `now` can't loop it).
  const apply = useCallback(
    (
      expression: string,
      source: ScheduleSetupProps['preview'],
      result: ScheduleSetupPreview,
      again = false,
    ): void => {
      const at = now();
      const runs =
        result.runs === null ? null : result.runs.filter((run) => run > at);
      setPreview({
        expression,
        source,
        runs,
        problem: result.problem,
        topUp:
          !again &&
          runs !== null &&
          result.runs !== null &&
          runs.length < result.runs.length,
      });
    },
    [now],
  );
  useEffect(() => {
    if (!active || cronText === null || problem !== null) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void workOut(cronText, controller.signal).then((result) => {
        if (!controller.signal.aborted && result !== null)
          apply(cronText, workOut, result);
      });
    }, PREVIEW_DELAY_MS);
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, cronText, problem, workOut, apply]);
  // Worked out again from now once the first listed run has passed, so the
  // list never shows a time that's gone.
  useEffect(() => {
    // Stopped once the schedule isn't the one it was worked out for: one
    // time, another cron, or another place it runs.
    if (
      !active ||
      preview === null ||
      preview.expression !== cronText ||
      preview.source !== workOut
    )
      return undefined;
    const first = preview.runs?.[0];
    // A run that passed during the scan: again from now, at once. Otherwise
    // when the first run passes. Kept runs are all later than now, so a
    // wait is never spent on one that's gone.
    const wait = preview.topUp
      ? 0
      : first === undefined
        ? null
        : first - now() + 1;
    if (wait === null || wait > MAX_TIMER_MS) return undefined;
    const expression = preview.expression;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        void workOut(expression, controller.signal).then((result) => {
          if (!controller.signal.aborted && result !== null)
            apply(expression, workOut, result, preview.topUp);
        });
      },
      Math.max(wait, 0),
    );
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, preview, cronText, workOut, now, apply]);
  const write = (next: ScheduleSetupValue): void => {
    // Any write, the same cron or not (a preset that gives the cron it
    // has), is a choice made after a pending Describe: its answer is dropped.
    touchField(SCHEDULE_FIELD);
    const same =
      next.kind === value.kind &&
      next.expression === value.expression &&
      next.date === value.date &&
      next.time === value.time;
    if (!same) onChange(next);
  };
  const kindControl = allowKindChange ? (
    <SegmentedControl
      label="When it runs"
      value={value.kind === 'cron' ? 'cron' : 'one_time'}
      options={[
        {
          value: 'cron',
          label: 'Repeats',
          dataTestId: 'schedule-setup-repeats',
        },
        {
          value: 'one_time',
          label: 'One time',
          dataTestId: 'schedule-setup-once',
        },
      ]}
      disabled={readonly}
      width="content"
      dataTestId="schedule-setup-kind"
      onChange={(next): void => {
        // Only the kind: the other timing stays as it was.
        if (next !== value.kind) write({ ...value, kind: next });
      }}
    />
  ) : null;

  if (value.kind === 'one_time') {
    const today = toIsoDateValue(new Date(now()));
    const at = oneTimeAt(value.date, value.time);
    const passed = at !== null && at <= now();
    return (
      <Stack gap="section" data-testid="schedule-setup">
        {kindControl}
        <FormField label="Date">
          {(control) => (
            <DateField
              {...control}
              value={value.date}
              min={today}
              disabled={readonly}
              data-testid="schedule-setup-date"
              onValueChange={(date): void => write({ ...value, date })}
            />
          )}
        </FormField>
        <FormField label="Time">
          {(control) => (
            <Select
              {...control}
              options={timeOptions(value.time, value.date)}
              value={value.time === '' ? null : value.time}
              placeholder="Choose a time"
              disabled={readonly}
              data-testid="schedule-setup-time"
              onValueChange={(time): void => write({ ...value, time })}
            />
          )}
        </FormField>
        {at === null ? null : passed ? (
          <FieldError id="schedule-setup-time-error">
            Choose a future time.
          </FieldError>
        ) : (
          <span className="text-xs fg-secondary">
            {value.date === today
              ? `Runs today, ${formatNextRun(at, now()).replace(/^Today, /, '')}.`
              : `Runs ${formatOneTimeTrigger(at)}.`}
          </span>
        )}
        <span className="text-xs fg-tertiary">{LOCAL_TIME_ZONE_NOTE}</span>
      </Stack>
    );
  }

  const read = readCronPreset(value.expression);
  const preset: CronPreset =
    customChosen && read.kind !== 'custom'
      ? { kind: 'custom', expression: value.expression }
      : read;
  const writePreset = (next: CronPreset): void => {
    const expression = writeCronPreset(next);
    if (expression !== null) write({ ...value, expression });
  };
  const current =
    problem === null &&
    cronText !== null &&
    preview?.expression === cronText &&
    preview.source === workOut
      ? preview
      : null;
  // Never a run that's gone, whatever the last scan found.
  const shownAt = now();
  const runs =
    current === null || current.runs === null
      ? null
      : current.runs.filter((run) => run > shownAt);
  // A cron that reads but never runs says so once typing pauses.
  const shownProblem = problem ?? current?.problem ?? null;
  const time = timeOf(preset);
  const timeField =
    preset.kind === 'daily' ||
    preset.kind === 'weekly' ||
    preset.kind === 'monthly' ? (
      <FormField label="Time">
        {(control) => (
          <Select
            {...control}
            options={timeOptions(`${pad(time.hour)}:${pad(time.minute)}`, null)}
            value={`${pad(time.hour)}:${pad(time.minute)}`}
            disabled={readonly}
            data-testid="schedule-setup-time"
            onValueChange={(next): void => {
              const [hour = 0, minute = 0] = next.split(':').map(Number);
              writePreset({ ...preset, hour, minute });
            }}
          />
        )}
      </FormField>
    ) : null;
  return (
    <Stack gap="section" data-testid="schedule-setup">
      {kindControl}
      <FormField label="Repeats">
        {(control) => (
          <Select
            {...control}
            options={REPEAT_OPTIONS}
            value={preset.kind}
            disabled={readonly}
            data-testid="schedule-setup-preset"
            onValueChange={(next): void => {
              if (!isPresetKind(next) || next === preset.kind) return;
              setCustomChosen(next === 'custom');
              // From the cron as it is: a preset it can be read as keeps
              // its time, days and day; Custom keeps the text.
              writePreset(presetOfKind(next, read));
            }}
          />
        )}
      </FormField>
      {preset.kind === 'hourly' ? (
        <FormField label="Minute past the hour">
          {(control) => (
            <Select
              {...control}
              options={MINUTE_OPTIONS(preset.minute)}
              value={String(preset.minute)}
              disabled={readonly}
              data-testid="schedule-setup-minute"
              onValueChange={(next): void =>
                writePreset({ ...preset, minute: Number(next) })
              }
            />
          )}
        </FormField>
      ) : null}
      {preset.kind === 'weekly' ? (
        <FormField label="Days">
          {() => (
            <div
              className="flex flex-wrap gap-3"
              data-testid="schedule-setup-days"
            >
              {DAY_LABELS.map((label, day) => {
                const checked = preset.days.includes(day);
                return (
                  <ChoiceField
                    key={label}
                    layout="row"
                    checked={checked}
                    // A weekly schedule runs on at least one day.
                    disabled={readonly || (checked && preset.days.length === 1)}
                    label={label}
                    data-testid={`schedule-setup-day-${String(day)}`}
                    onChange={(): void =>
                      writePreset({
                        ...preset,
                        days: checked
                          ? preset.days.filter((other) => other !== day)
                          : [...preset.days, day],
                      })
                    }
                  />
                );
              })}
            </div>
          )}
        </FormField>
      ) : null}
      {preset.kind === 'monthly' ? (
        <FormField label="Day of the month">
          {(control) => (
            <Select
              {...control}
              options={MONTH_DAYS}
              value={String(preset.day)}
              disabled={readonly}
              data-testid="schedule-setup-month-day"
              onValueChange={(next): void =>
                writePreset({ ...preset, day: Number(next) })
              }
            />
          )}
        </FormField>
      ) : null}
      {timeField}
      {preset.kind === 'custom' ? (
        <FormField
          label="Cron expression"
          description="Minute, hour, day of the month, month and day of the week."
          error={shownProblem ?? undefined}
        >
          {(control) => (
            <TextInput
              {...control}
              mono
              value={value.expression}
              placeholder="0 9 * * 1-5"
              disabled={readonly}
              data-testid="schedule-setup-cron"
              onChange={(event): void => {
                // Typed in, it stays the cron editor.
                setCustomChosen(true);
                write({ ...value, expression: event.target.value });
              }}
            />
          )}
        </FormField>
      ) : (
        <Button
          className="self-start"
          variant="ghost"
          size="compact"
          disabled={readonly}
          data-testid="schedule-setup-edit-cron"
          onClick={(): void => setCustomChosen(true)}
        >
          Edit as cron expression
        </Button>
      )}
      {preset.kind === 'custom' && describe !== undefined && !readonly ? (
        <FormField
          label="Describe"
          description="Say when it runs, and a cron expression is written for you."
          error={describeError ?? undefined}
        >
          {(control) => (
            <span className="flex gap-2">
              <TextInput
                {...control}
                value={description}
                placeholder="Every weekday at 9 AM"
                data-testid="schedule-setup-describe"
                onChange={(event): void => setDescription(event.target.value)}
              />
              <Button
                variant="secondary"
                size="compact"
                disabled={describing || description.trim() === ''}
                data-testid="schedule-setup-generate"
                onClick={(event): void => {
                  // Applies only to the cron it was asked for, while this
                  // Setup is open and shown and no save has started since.
                  const request = requests.request(
                    SCHEDULE_FIELD,
                    () =>
                      latest.current.value.kind === 'cron'
                        ? latest.current.value.expression
                        : null,
                    shownElement(event.currentTarget),
                  );
                  setDescribing(true);
                  setDescribeError(null);
                  void describe(description.trim())
                    .then((result) => {
                      const now = latest.current;
                      const dropped = request.settle();
                      if (dropped !== null) {
                        if (now.mounted) setDescribeError(dropped);
                        return;
                      }
                      if (result.ok) {
                        if (result.expression !== now.value.expression)
                          now.onChange({
                            ...now.value,
                            expression: result.expression,
                          });
                        setDescription('');
                      } else setDescribeError(result.error);
                    })
                    .finally(() => {
                      if (latest.current.mounted) setDescribing(false);
                    });
                }}
              >
                Generate
              </Button>
            </span>
          )}
        </FormField>
      ) : null}
      {runs !== null && runs.length > 0 ? (
        <Stack gap="inline" data-testid="schedule-setup-next-runs">
          <span className="text-xs fg-secondary">Next runs</span>
          {runs.slice(0, 3).map((run) => (
            <span key={run} className="text-xs fg-primary">
              {formatNextRun(run, now())}
            </span>
          ))}
        </Stack>
      ) : null}
      <span className="text-xs fg-tertiary">{cronTimeZoneNote}</span>
    </Stack>
  );
}
