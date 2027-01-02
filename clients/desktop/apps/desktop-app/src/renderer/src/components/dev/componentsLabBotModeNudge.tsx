import { useState, type JSX } from 'react';
import type { BotModeNudgeClass } from '@canopy/protocol/bots/bot-mode-nudge';
import {
  BOT_MODES,
  type BotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import {
  BotModeChangedLine,
  BotModeDialog,
  BotModeIntroCard,
  BotModeNudgeCard,
  BotModePicker,
  BotModeReadOnlyLabel,
  type BotModeView,
} from '@canopy/ui-app/bots';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const SAVE_MS = 1500;

type Phase =
  | 'offer'
  | 'confirming'
  | 'saving'
  | 'failed'
  | 'switched'
  | 'hidden';

function NudgeSample({
  action,
  count,
  fails = false,
}: {
  readonly action: BotModeNudgeClass;
  readonly count: number;
  readonly fails?: boolean;
}): JSX.Element {
  const [phase, setPhase] = useState<Phase>('offer');
  const [failedOnce, setFailedOnce] = useState(false);
  if (phase === 'switched')
    return <BotModeChangedLine mode="autopilot" announce />;
  if (phase === 'hidden')
    return (
      <span className="text-s fg-tertiary">
        Hidden for this streak.{' '}
        <Button variant="link" onClick={(): void => setPhase('offer')}>
          Reset
        </Button>
      </span>
    );
  return (
    <BotModeNudgeCard
      botName="Release Bot"
      action={action}
      count={count}
      confirming={phase !== 'offer'}
      saving={phase === 'saving'}
      saveFailed={phase === 'failed'}
      onSwitch={(): void => setPhase('confirming')}
      onCancel={(): void => setPhase('offer')}
      onConfirm={(): void => {
        setPhase('saving');
        setTimeout(() => {
          const fail = fails && !failedOnce;
          setFailedOnce(true);
          setPhase(fail ? 'failed' : 'switched');
        }, SAVE_MS);
      }}
      onNotNow={(): void => setPhase('hidden')}
      onSettings={(): void => undefined}
    />
  );
}

export function BotModeNudgeSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenCell label="Merges">
        <NudgeSample action="merge" count={5} />
      </SpecimenCell>
      <SpecimenCell label="Messages, save fails once">
        <NudgeSample action="send-message" count={7} fails />
      </SpecimenCell>
      <SpecimenCell label="Sharing, settings and deletes">
        <NudgeSample action="share-settings-delete" count={5} />
      </SpecimenCell>
      <SpecimenCell label="Recorded in the chat: a mode, and the default">
        <BotModeChangedLine mode="read-only" />
        <BotModeChangedLine mode={null} />
      </SpecimenCell>
    </SpecimenPanel>
  );
}

function sampleView(
  override: BotMode | null,
  orgMax: BotMode | null = null,
): BotModeView {
  const capped = (mode: BotMode): BotMode =>
    orgMax !== null && BOT_MODES.indexOf(mode) > BOT_MODES.indexOf(orgMax)
      ? orgMax
      : mode;
  const fallback: EffectiveBotMode = {
    mode: capped('decides-small-things'),
    source: 'personal-default',
    cappedByOrg: capped('decides-small-things') !== 'decides-small-things',
    orgMaxMode: orgMax,
  };
  return {
    effective:
      override === null
        ? fallback
        : {
            ...fallback,
            mode: capped(override),
            source: 'bot',
            cappedByOrg: capped(override) !== override,
          },
    override,
    max: orgMax,
    org: orgMax === null ? null : { name: 'Acme', known: true },
  };
}

function ModePickerSample({
  orgMax = null,
  loadFailed = false,
  saveFailed = false,
}: {
  readonly orgMax?: BotMode | null;
  readonly loadFailed?: boolean;
  readonly saveFailed?: boolean;
}): JSX.Element {
  const [override, setOverride] = useState<BotMode | null>(null);
  const [failed, setFailed] = useState(loadFailed);
  return (
    <div className="flex">
      <BotModePicker
        botName="Release Bot"
        view={failed ? null : sampleView(override, orgMax)}
        loadFailed={failed}
        saving={false}
        saveFailed={saveFailed}
        onRetry={(): void => setFailed(false)}
        onChange={setOverride}
      />
    </div>
  );
}

function IntroSample(): JSX.Element {
  const [phase, setPhase] = useState<Phase>('offer');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [override, setOverride] = useState<BotMode | null>(null);
  const dialog = dialogOpen ? (
    <BotModeDialog
      botName="Release Bot"
      view={sampleView(override)}
      loadFailed={false}
      saving={false}
      saveFailed={false}
      onRetry={(): void => undefined}
      onChange={setOverride}
      onClose={(): void => setDialogOpen(false)}
    />
  ) : null;
  if (phase === 'switched')
    return <BotModeChangedLine mode="autopilot" announce />;
  if (phase === 'hidden')
    return (
      <>
        <span className="text-s fg-tertiary">
          Gone for this Bot.{' '}
          <Button variant="link" onClick={(): void => setPhase('offer')}>
            Reset
          </Button>
        </span>
        {dialog}
      </>
    );
  return (
    <BotModeIntroCard
      confirming={phase !== 'offer'}
      saving={phase === 'saving'}
      saveFailed={phase === 'failed'}
      onSwitch={(): void => setPhase('confirming')}
      onCancel={(): void => setPhase('offer')}
      onConfirm={(): void => {
        setPhase('saving');
        setTimeout(() => setPhase('switched'), SAVE_MS);
      }}
      onNotNow={(): void => setPhase('hidden')}
      onDismiss={(): void => setPhase('hidden')}
      onSettings={(): void => {
        setPhase('hidden');
        setDialogOpen(true);
      }}
    />
  );
}

export function BotModeIntroSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenCell label="Offered once in a chat">
        <IntroSample />
      </SpecimenCell>
      <SpecimenCell label="Beside the permission selector">
        <ModePickerSample />
      </SpecimenCell>
      <SpecimenCell label="In an organization capped at Asks first">
        <ModePickerSample orgMax="asks-first" />
      </SpecimenCell>
      <SpecimenCell label="Couldn't save">
        <ModePickerSample saveFailed />
      </SpecimenCell>
      <SpecimenCell label="Couldn't load">
        <ModePickerSample loadFailed />
      </SpecimenCell>
      <SpecimenCell label="Read-only, on another computer">
        <BotModeReadOnlyLabel
          view={{
            mode: 'asks-first',
            source: 'bot',
            cappedByOrg: true,
            org: { name: 'Acme', known: true },
          }}
          onRetry={(): void => undefined}
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
