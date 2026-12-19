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
  BotModeHeaderButton,
  BotModeIntroCard,
  BotModeNudgeCard,
  type BotModeView,
} from '@canopy/ui-app/bots';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/** How long a sample save takes, so the saving state can be seen. */
const SAVE_MS = 1500;

type Phase =
  | 'offer'
  | 'confirming'
  | 'saving'
  | 'failed'
  | 'switched'
  | 'hidden';

/**
 * One card with the host's states, its saves faked: `fails` makes the save
 * fail once, then succeed.
 */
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
      {/* CAN-10204: the rows main records in a Bot's Primary chat. */}
      <SpecimenCell label="Recorded in the chat: a mode, and the default">
        <BotModeChangedLine mode="read-only" />
        <BotModeChangedLine mode={null} />
      </SpecimenCell>
    </SpecimenPanel>
  );
}

/**
 * CAN-10414: the one-time Bot modes tip as it sits among a chat's messages,
 * with the host's states and its save faked: ×, Not now and Settings end it.
 */
/**
 * A Bot on the default, Decides small things: in Personal, or in an
 * organization whose maximum caps it (`orgMax`).
 */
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

/**
 * CAN-10427: the Orchestrator's header badge and Bot mode dialog, the same
 * picker every Bot has; its save faked.
 */
function OrchestratorModeSample({
  orgMax = null,
}: {
  readonly orgMax?: BotMode | null;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [override, setOverride] = useState<BotMode | null>(null);
  const [writes, setWrites] = useState(0);
  const view = sampleView(override, orgMax);
  return (
    <div className="flex flex-col items-start gap-1">
      <BotModeHeaderButton
        mode={view.effective.mode}
        onOpen={(): void => setOpen(true)}
      />
      <span className="text-xs fg-tertiary">Saves: {writes}</span>
      {open ? (
        <BotModeDialog
          botName="Orchestrator"
          view={view}
          loadFailed={false}
          saving={false}
          saveFailed={false}
          onRetry={(): void => undefined}
          onChange={(mode): void => {
            setWrites((count) => count + 1);
            setOverride(mode);
          }}
          onClose={(): void => setOpen(false)}
        />
      ) : null}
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
      {/* CAN-10427: the Orchestrator has the same picker as every Bot. */}
      <SpecimenCell label="Orchestrator: badge and mode dialog">
        <OrchestratorModeSample />
      </SpecimenCell>
      <SpecimenCell label="Orchestrator in an organization capped at Asks first">
        <OrchestratorModeSample orgMax="asks-first" />
      </SpecimenCell>
      {/* CAN-10414: the chat header's mode badge, Autopilot friendly too. */}
      <SpecimenCell label="Chat header badge, each mode">
        <div className="flex flex-wrap items-center gap-2">
          {BOT_MODES.map((mode) => (
            <BotModeHeaderButton
              key={mode}
              mode={mode}
              onOpen={(): void => undefined}
            />
          ))}
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}
