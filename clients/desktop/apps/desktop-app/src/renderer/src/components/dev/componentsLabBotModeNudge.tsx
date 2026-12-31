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
  BotModeReadOnlySetting,
  BotModeSetting,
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

function ModeSettingSample({
  layout = 'field',
  orgMax = null,
  loaded = true,
  loadFailed = false,
  saveFailed = false,
}: {
  readonly layout?: 'field' | 'row';
  readonly orgMax?: BotMode | null;
  readonly loaded?: boolean;
  readonly loadFailed?: boolean;
  readonly saveFailed?: boolean;
}): JSX.Element {
  const [override, setOverride] = useState<BotMode | null>(null);
  const [writes, setWrites] = useState(0);
  return (
    <div className="flex flex-col gap-1">
      <BotModeSetting
        layout={layout}
        view={loaded ? sampleView(override, orgMax) : null}
        loadFailed={loadFailed}
        saving={false}
        saveFailed={saveFailed}
        onRetry={(): void => undefined}
        onChange={(mode): void => {
          setWrites((count) => count + 1);
          setOverride(mode);
        }}
      />
      <span className="text-xs fg-tertiary">Saves: {writes}</span>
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
      <SpecimenCell label="In Bot settings">
        <ModeSettingSample />
      </SpecimenCell>
      <SpecimenCell label="In Orchestrator settings">
        <ModeSettingSample layout="row" />
      </SpecimenCell>
      <SpecimenCell label="In an organization capped at Asks first">
        <ModeSettingSample orgMax="asks-first" />
      </SpecimenCell>
      <SpecimenCell label="Couldn't save">
        <ModeSettingSample saveFailed />
      </SpecimenCell>
      <SpecimenCell label="Couldn't load">
        <ModeSettingSample loaded={false} loadFailed />
      </SpecimenCell>
      <SpecimenCell label="Read-only, on another computer">
        <BotModeReadOnlySetting
          layout="field"
          view={{
            mode: 'asks-first',
            source: 'bot',
            cappedByOrg: true,
            org: { name: 'Acme', known: true },
          }}
          loadFailed={false}
          onRetry={(): void => undefined}
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
