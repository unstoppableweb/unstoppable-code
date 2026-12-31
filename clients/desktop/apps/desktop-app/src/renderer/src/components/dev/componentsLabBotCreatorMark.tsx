import type { JSX } from 'react';
import { BotCreatorMark } from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

const BOT_NAME = 'Research Bot';

interface MarkState {
  readonly label: string;
  /** Null when no mark renders: Bots off, or the Bot is deleted or archived. */
  readonly description: string | null;
  readonly canStop: boolean;
  readonly pending: boolean;
  readonly error: string | null;
}

// Copy mirrors BOT_CREATOR_COPY in @canopy/ui-app/bots.
const states: readonly MarkState[] = [
  {
    label: 'Monitoring',
    description: `${BOT_NAME} created this and is monitoring it.`,
    canStop: true,
    pending: false,
    error: null,
  },
  {
    label: 'Stopping',
    description: `${BOT_NAME} created this and is monitoring it.`,
    canStop: true,
    pending: true,
    error: null,
  },
  {
    label: 'Stop failed',
    description: `${BOT_NAME} created this and is monitoring it.`,
    canStop: true,
    pending: false,
    error: 'Monitoring could not be stopped. Try again.',
  },
  {
    label: 'Not monitoring',
    description: `${BOT_NAME} created this.`,
    canStop: false,
    pending: false,
    error: null,
  },
  {
    label: 'Monitoring unreadable',
    description: `${BOT_NAME} created this. Monitoring could not be checked.`,
    canStop: false,
    pending: false,
    error: null,
  },
  {
    label: 'Bots off or Bot absent',
    description: null,
    canStop: false,
    pending: false,
    error: null,
  },
];

export function BotCreatorMarkSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot creator mark"
      hint="Hover to read the card; focus and press ArrowDown to reach Stop monitoring. With Bots off, or for a deleted or archived Bot, the row renders without a mark."
    >
      {states.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <div className="group/sidebar-item flex items-center gap-2">
            <span className="text-s fg-primary">Bot-created task</span>
            {state.description !== null && (
              <BotCreatorMark
                glyph={{ kind: 'default' }}
                name={BOT_NAME}
                copy={{
                  open: 'Open',
                  description: state.description,
                  stopLabel: 'Stop monitoring',
                  stopError: state.error,
                }}
                onOpen={noop}
                {...(state.canStop ? { onStopMonitoring: noop } : {})}
                stopPending={state.pending}
              />
            )}
          </div>
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
