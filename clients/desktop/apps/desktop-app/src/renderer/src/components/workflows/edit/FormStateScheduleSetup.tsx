import { useCallback, useRef, type JSX } from 'react';
import {
  ScheduleSetup,
  type ScheduleSetupPreview,
  type ScheduleSetupValue,
} from '@canopy/ui-app/workflows';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { FormState } from '@/components/automations/form/automationFormState';
import { buildTimeSlotOptions, passedTimeOn } from '@/lib/timeSlotOptions';
import type { ScheduleRunsIn } from '@/lib/scheduleRunsIn';
import {
  scheduleCronPreview,
  scheduleCronSyntaxProblem,
} from '@/lib/scheduleNextRuns';

function cronTimeZoneNote(runsIn: ScheduleRunsIn): string {
  if (runsIn.kind === 'local') return 'Times are in this computer’s time zone.';
  if (runsIn.kind === 'unknown')
    return 'Its next runs show once it’s known where it runs.';
  return runsIn.timeZone === undefined
    ? 'It runs in the cloud, which works out its time zone and next runs.'
    : `Times are in ${runsIn.timeZone}, where the cloud runs it. The cloud works out its next runs.`;
}

/** A one-time schedule's local day and time, as `buildTrigger` reads them. */
function oneTimeAt(date: string, time: string): number | null {
  if (date === '' || time === '') return null;
  const at = new Date(`${date}T${time}`).getTime();
  return Number.isNaN(at) ? null : at;
}

/** Both timings, as the form keeps them: a kind switch changes only the kind. */
function valueOf(state: FormState): ScheduleSetupValue {
  return {
    kind: state.triggerKind,
    expression: state.cronExpression,
    date: state.oneTimeDate,
    time: state.oneTimeTime,
  };
}

/**
 * The trigger's Setup over an automation form's schedule fields (CAN-7836
 * phase 07): what a workflow page's schedule or an automation saves, edited
 * in the Designer's panel, written to the same `FormState` the Trigger tab
 * edits, and saved the way it is today.
 */
export function FormStateScheduleSetup({
  state,
  onChange,
  allowKindChange = false,
  readonly = false,
  runsIn,
  active = true,
}: {
  readonly state: FormState;
  readonly onChange: (next: FormState) => void;
  readonly allowKindChange?: boolean;
  readonly readonly?: boolean;
  /** Where it runs (`scheduleRunsIn`): there's no default. */
  readonly runsIn: ScheduleRunsIn;
  /** Whether it's on screen: hidden (another section), it doesn't scan. */
  readonly active?: boolean;
}): JSX.Element {
  // Edits build on the form as it is now, never on the copy a render held.
  const latestState = useRef(state);
  latestState.current = state;
  const describe = useCallback(
    async (
      description: string,
    ): Promise<
      { ok: true; expression: string } | { ok: false; error: string }
    > => {
      try {
        const response = await window.api.automations.generateCron({
          description,
        });
        if (!response.ok) return { ok: false, error: response.error };
        const expression = response.expression.trim();
        // The save's check, in steps: a generated cron that never runs is
        // refused before it's written.
        const problem =
          scheduleCronSyntaxProblem(expression) ??
          (await scheduleCronPreview(expression, new Date()))?.problem ??
          null;
        return problem === null
          ? { ok: true, expression }
          : { ok: false, error: problem };
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, error: 'Couldn’t write a cron expression.' };
      }
    },
    [],
  );
  // The runs listed are this computer's scheduler's. The cloud's scheduler
  // works its own out, and differs (a fall-back hour's second pass), so a
  // cloud schedule lists none, whatever its zone, and nor does one whose
  // place isn't known. Each still says when its cron never runs.
  const listsRuns = runsIn.kind === 'local';
  const preview = useCallback(
    async (
      expression: string,
      signal: AbortSignal,
    ): Promise<ScheduleSetupPreview | null> => {
      const worked = await scheduleCronPreview(expression, new Date(), signal);
      if (worked === null) return null;
      return { runs: listsRuns ? worked.runs : null, problem: worked.problem };
    },
    [listsRuns],
  );
  return (
    <ScheduleSetup
      value={valueOf(state)}
      allowKindChange={allowKindChange}
      readonly={readonly}
      timeOptions={(keep, date) =>
        buildTimeSlotOptions({
          keep: [keep],
          passed: date === null ? null : passedTimeOn(date),
        })
      }
      preview={preview}
      active={active}
      cronTimeZoneNote={cronTimeZoneNote(runsIn)}
      // The syntax while typing; whether it ever runs (a scan, in steps)
      // once typing pauses, with the preview.
      cronProblem={scheduleCronSyntaxProblem}
      oneTimeAt={oneTimeAt}
      describe={describe}
      onChange={(next): void =>
        onChange({
          ...latestState.current,
          triggerKind: next.kind,
          cronExpression: next.expression,
          oneTimeDate: next.date,
          oneTimeTime: next.time,
        })
      }
    />
  );
}
