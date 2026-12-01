import type { ComponentProps, JSX } from 'react';
import {
  AgentSentReceivingContextProvider,
  AgentSentSenderOpenerProvider,
  AgentSentTitle,
  BotIdentityDirectoryProvider,
  createBotIdentityDirectory,
  LifetimeLimitNoticeDisplay,
  MessageEditSurface,
  UserBubble,
  botTintColor,
  type AgentSentReceivingContext,
  type AgentSentSenderOpener,
  type BotIdentitySource,
} from '@canopy/ui-shared';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const noop = (): void => undefined;

const AGENT_SENT: ComponentProps<typeof AgentSentTitle>['agentSent'] = {
  sender: {
    kind: 'bot',
    botId: APP_ADVISOR_BOT_ID,
    taskId: 'lab-task',
    chatId: 'lab-chat',
  },
  chatTitle: 'Review the release notes',
  projectLabel: 'Orchestrator',
};

const RECEIVING: AgentSentReceivingContext = {
  kind: 'project',
  projectId: 'lab-project',
};

const OPENER: AgentSentSenderOpener = { canOpen: () => true, open: noop };

// Seeded Bots for the `bot` sender kind (BOTS-10): a theme-colored icon, a
// custom-colored emoji, the default Bot, and one ID the directory lacks.
const RELEASE_BOT_ID = 'bot_01jbz3q8m2k4n6p8r0s2t4v6w8';
const DOCS_BOT_ID = 'bot_01jbz3q8m2k4n6p8r0s2t4v6w9';
const UNKNOWN_BOT_ID = 'bot_01jbz3q8m2k4n6p8r0s2t4v6wa';
const LAB_BOTS: readonly BotIdentitySource[] = [
  {
    botId: RELEASE_BOT_ID,
    name: 'Release Bot',
    glyph: {
      kind: 'icon',
      name: 'rocket',
      color: { kind: 'theme', key: 'categorical-3' },
    },
  },
  {
    botId: DOCS_BOT_ID,
    name: 'Docs Bot',
    glyph: {
      kind: 'emoji',
      emoji: '📚',
      color: { kind: 'custom', hex: '#c2410c' },
    },
  },
  {
    botId: APP_ADVISOR_BOT_ID,
    name: 'Orchestrator',
    glyph: { kind: 'default' },
  },
];
const LAB_BOT_DIRECTORY = createBotIdentityDirectory(LAB_BOTS);

function botSent(
  botId: string,
): ComponentProps<typeof AgentSentTitle>['agentSent'] {
  return {
    sender: { kind: 'bot', botId, taskId: 'lab-task', chatId: 'lab-chat' },
    chatTitle: 'Nightly release train',
    projectLabel: 'Orchestrator',
  };
}

const BOT_MESSAGE =
  'The release branch is cut. Run the smoke checks and report any failure here.';

function BotSentBubble({ botId }: { botId: string }): JSX.Element {
  const bot = LAB_BOT_DIRECTORY.get(botId);
  const tint = bot ? botTintColor(bot.glyph) : null;
  return (
    <div className="w-full">
      <UserBubble
        copyText={BOT_MESSAGE}
        variant={tint ? 'bot' : 'default'}
        botColor={tint}
        header={
          <AgentSentTitle
            agentSent={botSent(botId)}
            receivingContext={RECEIVING}
          />
        }
      >
        <p className={REPLAY_BLOCK_CLASS}>{BOT_MESSAGE}</p>
      </UserBubble>
    </div>
  );
}

const LIMIT_STATES: readonly {
  label: string;
  props: ComponentProps<typeof LifetimeLimitNoticeDisplay>;
}[] = [
  { label: 'Gated', props: { state: 'gated' } },
  { label: 'Unavailable', props: { state: 'unavailable' } },
  {
    label: 'Full, can extend',
    props: { state: 'full', canExtend: true, atCap: false, onExtend: noop },
  },
  {
    label: 'Full, extending',
    props: {
      state: 'full',
      canExtend: true,
      atCap: false,
      extension: 'pending',
      onExtend: noop,
    },
  },
  {
    label: 'Full, extension failed',
    props: {
      state: 'full',
      canExtend: true,
      atCap: false,
      extension: 'failed',
      onExtend: noop,
    },
  },
  {
    label: 'Full, outcome unknown',
    props: {
      state: 'full',
      canExtend: true,
      atCap: false,
      extension: 'uncertain',
      onExtend: noop,
    },
  },
  {
    label: 'Full, at the cap',
    props: { state: 'full', canExtend: false, atCap: true },
  },
];

/** The title row of a message another agent sent, and the lifetime notice. */
export function AgentSentSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="AgentSentTitle">
        <AgentSentReceivingContextProvider receivingContext={RECEIVING}>
          <AgentSentSenderOpenerProvider opener={OPENER}>
            <SpecimenGrid min={280}>
              <SpecimenCell label="Block">
                <AgentSentTitle
                  agentSent={AGENT_SENT}
                  receivingContext={RECEIVING}
                />
              </SpecimenCell>
              <SpecimenCell label="Inline">
                <span className="text-xs">
                  <AgentSentTitle
                    agentSent={AGENT_SENT}
                    receivingContext={RECEIVING}
                    layout="inline"
                  />
                </span>
              </SpecimenCell>
              <SpecimenCell label="Steering">
                <AgentSentTitle
                  agentSent={AGENT_SENT}
                  receivingContext={RECEIVING}
                  steering
                />
              </SpecimenCell>
            </SpecimenGrid>
          </AgentSentSenderOpenerProvider>
        </AgentSentReceivingContextProvider>
      </SpecimenPanel>
      <SpecimenPanel title="Bot sender (Bots experiment on)">
        <BotIdentityDirectoryProvider directory={LAB_BOT_DIRECTORY}>
          <AgentSentReceivingContextProvider receivingContext={RECEIVING}>
            <AgentSentSenderOpenerProvider opener={OPENER}>
              <SpecimenGrid min={320}>
                <SpecimenCell label="Bubble, icon in a theme color">
                  <BotSentBubble botId={RELEASE_BOT_ID} />
                </SpecimenCell>
                <SpecimenCell label="Bubble, emoji in a custom color">
                  <BotSentBubble botId={DOCS_BOT_ID} />
                </SpecimenCell>
                <SpecimenCell label="Bubble, default Bot (no tint)">
                  <BotSentBubble botId={APP_ADVISOR_BOT_ID} />
                </SpecimenCell>
                <SpecimenCell label="Bubble, unknown or deleted Bot">
                  <BotSentBubble botId={UNKNOWN_BOT_ID} />
                </SpecimenCell>
                <SpecimenCell label="Inline (queued row)">
                  <span className="text-xs">
                    <AgentSentTitle
                      agentSent={botSent(RELEASE_BOT_ID)}
                      receivingContext={RECEIVING}
                      layout="inline"
                    />
                  </span>
                </SpecimenCell>
                <SpecimenCell label="Steering row">
                  <div className="w-full">
                    <MessageEditSurface
                      tone="bot"
                      botColor={botTintColor(
                        LAB_BOTS[0]?.glyph ?? { kind: 'default' },
                      )}
                    >
                      <AgentSentTitle
                        agentSent={botSent(RELEASE_BOT_ID)}
                        receivingContext={RECEIVING}
                        steering
                      />
                      <p className={REPLAY_BLOCK_CLASS}>{BOT_MESSAGE}</p>
                    </MessageEditSurface>
                  </div>
                </SpecimenCell>
              </SpecimenGrid>
            </AgentSentSenderOpenerProvider>
          </AgentSentReceivingContextProvider>
        </BotIdentityDirectoryProvider>
      </SpecimenPanel>
      <SpecimenPanel title="LifetimeLimitNoticeDisplay">
        {LIMIT_STATES.map(({ label, props }) => (
          <SpecimenCell key={label} label={label} wide>
            <div className="w-full">
              <LifetimeLimitNoticeDisplay {...props} />
            </div>
          </SpecimenCell>
        ))}
      </SpecimenPanel>
    </div>
  );
}
