import { useState, type JSX } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  applyBotTriggerChange,
  defaultBotTriggerLabel,
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import { BotTriggersPanel } from '@canopy/ui-app/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const BOT_NAME = 'Design Review';

const ALL_SET_UP: BotTriggerSettings = {
  linear: {
    events: { assigned: true, mentioned: false, labelled: true },
    label: defaultBotTriggerLabel(BOT_NAME),
  },
  github: {
    events: { ci_failed: false, pr_merged: false, review_requested: false },
  },
  webhook: { events: { call: true }, webhookId: null },
};

/**
 * One panel over local state; changes apply through the same
 * `applyBotTriggerChange` the settings writer uses.
 */
function TriggersSample({
  botId,
  initial,
  failure = null,
  loadFailed = false,
}: {
  readonly botId: string;
  readonly initial: BotTriggerSettings | null;
  readonly failure?: BotsWriteFailureReason | null;
  readonly loadFailed?: boolean;
}): JSX.Element {
  const [triggers, setTriggers] = useState(initial);
  return (
    <div className="w-full max-w-xl">
      <BotTriggersPanel
        botId={botId}
        botName={BOT_NAME}
        triggers={triggers}
        loadFailed={loadFailed}
        failure={failure}
        onRetry={(): void => undefined}
        onChange={(change): void =>
          setTriggers((current) =>
            current === null ? current : applyBotTriggerChange(current, change),
          )
        }
        hasPinnedProjects
        repositories={['canopy', 'canopy-docs']}
        linearAppUser="Unstoppable"
        linearLabels={['design', 'needs-design-review']}
        testIdPrefix={`lab-${botId}`}
      />
    </div>
  );
}

export function BotTriggersSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenCell label="Nothing set up">
        <TriggersSample
          botId="lab-triggers-empty"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
        />
      </SpecimenCell>
      <SpecimenCell label="Every source set up">
        <TriggersSample botId="lab-triggers-all" initial={ALL_SET_UP} />
      </SpecimenCell>
      <SpecimenCell label="A save failed">
        <TriggersSample
          botId="lab-triggers-failed"
          initial={ALL_SET_UP}
          failure="settings_unreadable"
        />
      </SpecimenCell>
      <SpecimenCell label="Loading">
        <TriggersSample botId="lab-triggers-loading" initial={null} />
      </SpecimenCell>
      <SpecimenCell label="Couldn’t load">
        <TriggersSample
          botId="lab-triggers-load-failed"
          initial={null}
          loadFailed
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
