import { useCallback, useRef, type JSX } from 'react';
import {
  ScheduleSetup,
  type ScheduleSetupPreview,
  type ScheduleSetupValue,
} from '@canopy/ui-app/workflows';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { FormState } from '@/components/automations/form/automationFormState';
import { buildTimeSlotOptions, passedTimeOn } from '@/lib/timeSlotOptions';
import {
  scheduleTimeZoneNote,
  type ScheduleRunsIn,
} from '@/lib/scheduleRunsIn';
import {
  scheduleCronPreview,
  scheduleCronSyntaxProblem,
} from '@/lib/scheduleNextRuns';

function oneTimeAt(date: string, time: string): number | null {
  if (date === '' || time === '') return null;
  const at = new Date(`${date}T${time}`).getTime();
  return Number.isNaN(at) ? null : at;
}

function valueOf(state: FormState): ScheduleSetupValue {
  return {
    kind: state.triggerKind,
    expression: state.cronExpression,
    date: state.oneTimeDate,
    time: state.oneTimeTime,
  };
}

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
  readonly runsIn: ScheduleRunsIn;
  readonly active?: boolean;
}): JSX.Element {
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
      cronTimeZoneNote={scheduleTimeZoneNote(runsIn)}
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
