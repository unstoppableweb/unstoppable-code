import { useState, type JSX } from 'react';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  BotProposalCard,
  deriveBotProposalCardModel,
  deriveRoutineChangeLineModel,
  type BotProposalCardLocal,
  type BotProposalCardSource,
  type RoutineChangeCall,
  type RoutineChangeLineState,
} from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/** A fixed clock, so every state on the sheet is the same on each visit. */
const NOW_MS = Date.UTC(2026, 10, 10, 18);
const LATER = new Date(NOW_MS + 60 * 60 * 1000).toISOString();
const EARLIER = new Date(NOW_MS - 60 * 60 * 1000).toISOString();

const createSource: BotProposalCardSource = {
  kind: 'create',
  state: 'open',
  botName: null,
  name: 'QA Notes',
  description: 'Turns rough test notes into a clear checklist.',
  pinsAdded: ['Desktop client'],
  pinsRemoved: [],
  expiresAt: LATER,
  acceptInterrupted: false,
  refusal: null,
};

const updateSource: BotProposalCardSource = {
  kind: 'update',
  state: 'open',
  botName: 'QA Notes',
  name: 'QA Checklists',
  description: 'Writes a short checklist for each change.',
  pinsAdded: ['Desktop client'],
  pinsRemoved: ['Web client'],
  showInSidebar: true,
  pinnedToTop: false,
  expiresAt: LATER,
  acceptInterrupted: false,
  refusal: null,
};

// CAN-8925: the markdown Sergii's screenshot showed raw over five lines.
const instructionsSource: BotProposalCardSource = {
  kind: 'instructions',
  state: 'open',
  botName: 'Paperwork Explainer',
  pinsAdded: [],
  pinsRemoved: [],
  instructionsEdit: {
    op: 'append',
    text: '# Paperwork Explainer: product lead\n\nYou lead one startup: **Paperwork Explainer** ("Snap the letter, get the next step").\n\n## Source of truth\n\n- [Design doc](https://example.com/design)\n',
  },
  expiresAt: LATER,
  acceptInterrupted: false,
  refusal: null,
};

/** CAN-9953: a change applied without asking that can be taken back. */
const appliedSource: BotProposalCardSource = {
  kind: 'update',
  state: 'accepted',
  botName: 'QA Notes',
  description: 'Writes a short checklist for each change.',
  glyph: { kind: 'default' },
  pinsAdded: [],
  pinsRemoved: [],
  expiresAt: LATER,
  acceptInterrupted: false,
  refusal: null,
  appliedWithoutAsking: true,
  undo: 'available',
};

/** CAN-9969: the fields were saved and the pins were refused. */
const halfAppliedSource: BotProposalCardSource = {
  ...updateSource,
  showInSidebar: undefined,
  pinnedToTop: undefined,
  refusal: 'unknown_project',
  savedPart: {
    saved: ['name', 'description'],
    rest: ['pins'],
    restUnknown: false,
  },
};

const idle: BotProposalCardLocal = { pending: null, error: null };

const iconGlyph: BotGlyph = {
  kind: 'icon',
  name: 'rocket',
  color: { kind: 'theme', key: 'categorical-1' },
};
const emojiGlyph: BotGlyph = {
  kind: 'emoji',
  emoji: '📝',
  color: { kind: 'theme', key: 'categorical-2' },
};

const LONG_NAME =
  'Release readiness reviewer for every desktop and web change before it ships';
const LONG_TEXT =
  'Reads the pull request, the linked ticket and the test notes, then lists what is checked, what is not, and what a person still has to confirm by hand before the change goes out.';

/** One card, built through the real model builder and shown in a cell. */
function Cell({
  label,
  source,
  local = idle,
  answerable = true,
}: {
  readonly label: string;
  readonly source: BotProposalCardSource;
  readonly local?: BotProposalCardLocal;
  readonly answerable?: boolean;
}): JSX.Element {
  const model = deriveBotProposalCardModel(source, local, NOW_MS);
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full max-w-md">
        <BotProposalCard
          model={model}
          {...(answerable ? { onAnswer: noop, onUndo: noop } : {})}
        />
      </div>
    </SpecimenCell>
  );
}

/** CAN-9969: the card's buttons, answered as main answers them. */
function HalfAppliedCell({
  label,
  undoError = null,
}: {
  readonly label: string;
  readonly undoError?: BotProposalCardLocal['error'];
}): JSX.Element {
  const [source, setSource] = useState(halfAppliedSource);
  const [local, setLocal] = useState(idle);
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full max-w-md">
        <BotProposalCard
          model={deriveBotProposalCardModel(source, local, NOW_MS)}
          onAnswer={(answer): void => {
            if (answer === 'decline')
              setSource({
                ...halfAppliedSource,
                state: 'declined',
                refusal: null,
                undo: 'available',
              });
          }}
          onUndo={(): void => {
            setLocal({ pending: null, error: undoError });
            if (undoError === null) setSource({ ...source, undo: 'undone' });
          }}
        />
      </div>
    </SpecimenCell>
  );
}

/** CAN-9953: the same line for a routine change applied without asking. */
function RoutineCell({
  label,
  change,
  state,
  error = null,
}: {
  readonly label: string;
  readonly change: RoutineChangeCall['change'];
  readonly state: RoutineChangeLineState['state'];
  readonly error?: RoutineChangeLineState['error'];
}): JSX.Element {
  const model = deriveRoutineChangeLineModel(
    {
      undoId: 'specimen',
      routineId: 'specimen',
      name: 'Morning digest',
      change,
      changed: ['schedule', 'prompt'],
    },
    { state, pending: false, error },
  );
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full max-w-md">
        <BotProposalCard model={model} onUndo={noop} />
      </div>
    </SpecimenCell>
  );
}

/** The Bot proposal card in each state its model can reach. */
export function BotProposalCardSpecimen(): JSX.Element {
  const create = createSource;
  const update = updateSource;
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel
        title="Create proposal"
        hint="Not now and Create Bot while it waits; the card shows the answer once given."
      >
        <Cell label="Open" source={create} />
        <Cell
          label="Open, answer not saved"
          source={create}
          local={{ pending: null, error: 'try_again' }}
        />
        <Cell
          label="Accepting"
          source={create}
          local={{ pending: 'accept', error: null }}
        />
        <Cell
          label="Accepting after an interrupted answer"
          source={{ ...create, acceptInterrupted: true }}
          local={{ pending: 'accept', error: null }}
        />
        <Cell
          label="Declining"
          source={create}
          local={{ pending: 'decline', error: null }}
        />
        <Cell label="Accepted" source={{ ...create, state: 'accepted' }} />
        <Cell label="Declined" source={{ ...create, state: 'declined' }} />
        <Cell label="Expired" source={{ ...create, state: 'expired' }} />
        <Cell
          label="Expired by a lapsed time while still open"
          source={{ ...create, expiresAt: EARLIER }}
        />
        <Cell
          label="Outcome unknown after an interrupted accept"
          source={{ ...create, acceptInterrupted: true }}
        />
        <Cell
          label="Outcome unknown from a failed answer"
          source={create}
          local={{ pending: null, error: 'outcome_unknown' }}
        />
        <Cell
          label="Unavailable"
          source={create}
          local={{ pending: null, error: 'unavailable' }}
        />
      </SpecimenPanel>

      <SpecimenPanel
        title="Always allow"
        hint="Main offers it only on a change its rule allows. The sentence is the consent, so it always shows."
      >
        <Cell
          label="Create, offered"
          source={{ ...create, pinsAdded: [], offersAlwaysAllow: true }}
        />
        <Cell
          label="Change, offered"
          source={{ ...update, pinsAdded: [], offersAlwaysAllow: true }}
        />
        <Cell
          label="Change, offered, accepting"
          source={{ ...update, pinsAdded: [], offersAlwaysAllow: true }}
          local={{ pending: 'accept', error: null }}
        />
        <Cell
          label="Bot created without asking"
          source={{
            ...create,
            state: 'accepted',
            appliedWithoutAsking: true,
            createdBotId: 'specimen',
          }}
        />
      </SpecimenPanel>

      <SpecimenPanel title="Change proposal">
        <Cell label="Open" source={update} />
        <Cell
          label="Open, answer not saved"
          source={update}
          local={{ pending: null, error: 'try_again' }}
        />
        <Cell
          label="Accepting"
          source={update}
          local={{ pending: 'accept', error: null }}
        />
        <Cell
          label="Accepting after an interrupted answer"
          source={{ ...update, acceptInterrupted: true }}
          local={{ pending: 'accept', error: null }}
        />
        <Cell
          label="Declining"
          source={update}
          local={{ pending: 'decline', error: null }}
        />
        <Cell label="Accepted" source={{ ...update, state: 'accepted' }} />
        <Cell label="Declined" source={{ ...update, state: 'declined' }} />
        <Cell label="Expired" source={{ ...update, state: 'expired' }} />
        <Cell
          label="Expired by a lapsed time while still open"
          source={{ ...update, expiresAt: EARLIER }}
        />
        <Cell
          label="Outcome unknown after an interrupted accept"
          source={{ ...update, acceptInterrupted: true }}
        />
        <Cell
          label="Outcome unknown from a failed answer"
          source={update}
          local={{ pending: null, error: 'outcome_unknown' }}
        />
        <Cell
          label="Unavailable"
          source={update}
          local={{ pending: null, error: 'unavailable' }}
        />
      </SpecimenPanel>

      <SpecimenPanel
        title="Refused"
        hint="Name conflict and unknown project keep the primary action; the others offer Not now only."
      >
        <Cell
          label="Name conflict"
          source={{ ...create, refusal: 'name_conflict' }}
        />
        <Cell
          label="Unknown project"
          source={{ ...update, refusal: 'unknown_project' }}
        />
        <Cell
          label="Revision conflict"
          source={{ ...update, refusal: 'revision_conflict' }}
        />
        <Cell
          label="Unknown Bot"
          source={{ ...update, refusal: 'unknown_bot' }}
        />
        <Cell
          label="Default Bot protected"
          source={{ ...update, refusal: 'default_bot_protected' }}
        />
        <Cell
          label="Invalid input"
          source={{ ...create, refusal: 'invalid_input' }}
        />
        <Cell
          label="Chat archived: closed, no buttons"
          source={{ ...create, state: 'expired', refusal: 'chat_archived' }}
        />
      </SpecimenPanel>

      <SpecimenPanel
        title="Partly applied"
        hint="Every state says what was saved. Once it is closed, Undo takes that part back."
      >
        <Cell
          label="Waiting, name and description saved"
          source={halfAppliedSource}
        />
        <Cell
          label="Partly applied, outcome unknown"
          source={{
            ...halfAppliedSource,
            refusal: null,
            acceptInterrupted: true,
            savedPart: {
              saved: ['name', 'description'],
              rest: ['pins'],
              restUnknown: true,
            },
          }}
        />
        <HalfAppliedCell label="Not now, then Undo" />
        <HalfAppliedCell
          label="Not now, then Undo after a later edit"
          undoError="undo_changed"
        />
        <Cell
          label="Partly applied, expired"
          source={{
            ...halfAppliedSource,
            state: 'expired',
            refusal: null,
            undo: 'available',
          }}
        />
        <Cell
          label="Partly applied, chat archived"
          source={{
            ...halfAppliedSource,
            state: 'expired',
            refusal: 'chat_archived',
            undo: 'available',
          }}
        />
        <Cell
          label="Undo running"
          source={{
            ...halfAppliedSource,
            state: 'declined',
            refusal: null,
            undo: 'available',
          }}
          local={{ pending: 'undo', error: null }}
        />
        <Cell
          label="New Bot without its instructions"
          source={{
            ...create,
            refusal: 'instructions_changed',
            savedPart: {
              saved: ['bot'],
              rest: ['instructions', 'brief'],
              restUnknown: false,
            },
          }}
        />
        <Cell
          label="New Bot without its instructions, declined"
          source={{
            ...create,
            state: 'declined',
            savedPart: {
              saved: ['bot'],
              rest: ['instructions', 'brief'],
              restUnknown: false,
            },
          }}
        />
      </SpecimenPanel>

      <SpecimenPanel
        title="Read-only viewer"
        hint="Without an answer handler the card shows the proposal and its state, no buttons."
      >
        <Cell label="Open create proposal" source={create} answerable={false} />
        <Cell label="Open change proposal" source={update} answerable={false} />
      </SpecimenPanel>

      <SpecimenPanel title="Bot avatar">
        <Cell
          label="Default avatar"
          source={{ ...create, description: undefined, pinsAdded: [] }}
        />
        <Cell label="Icon avatar" source={{ ...create, glyph: iconGlyph }} />
        <Cell label="Emoji avatar" source={{ ...create, glyph: emojiGlyph }} />
        <Cell
          label="Change proposal: no avatar beside the title"
          source={{ ...update, glyph: iconGlyph }}
        />
      </SpecimenPanel>

      <SpecimenPanel title="Rows and content edge cases">
        <Cell
          label="Create with no description and no pins: no rows"
          source={{ ...create, description: undefined, pinsAdded: [] }}
        />
        <Cell
          label="Change with every row kind"
          source={{ ...update, glyph: iconGlyph }}
        />
        <Cell
          label="Change that removes the description"
          source={{
            ...update,
            name: undefined,
            description: null,
            pinsAdded: [],
            pinsRemoved: [],
            showInSidebar: undefined,
            pinnedToTop: undefined,
          }}
        />
        <Cell
          label="Sidebar: shown and kept at the top"
          source={{
            ...update,
            name: undefined,
            description: undefined,
            pinsAdded: [],
            pinsRemoved: [],
            showInSidebar: true,
            pinnedToTop: true,
          }}
        />
        <Cell
          label="Sidebar: hidden"
          source={{
            ...update,
            name: undefined,
            description: undefined,
            pinsAdded: [],
            pinsRemoved: [],
            showInSidebar: false,
            pinnedToTop: undefined,
          }}
        />
        <Cell
          label="Instructions change: first line, markdown removed, preview"
          source={instructionsSource}
        />
        <Cell
          label="Instructions change applied without asking: one line"
          source={{
            ...instructionsSource,
            state: 'accepted',
            appliedWithoutAsking: true,
          }}
        />
        <Cell
          label="Change applied without asking: Undo"
          source={appliedSource}
        />
        <Cell
          label="Undo didn't finish"
          source={appliedSource}
          local={{ pending: null, error: 'try_again' }}
        />
        <Cell
          label="Undo refused: changed since"
          source={appliedSource}
          local={{ pending: null, error: 'undo_changed' }}
        />
        <Cell label="Undone" source={{ ...appliedSource, undo: 'undone' }} />
        <RoutineCell label="New routine" change="create" state="available" />
        <RoutineCell label="Turned off" change="create" state="undone" />
        <RoutineCell label="Routine edit" change="update" state="available" />
        <RoutineCell
          label="Routine changed since"
          change="update"
          state="available"
          error="undo_changed"
        />
        <RoutineCell label="Routine paused" change="pause" state="available" />
        <RoutineCell
          label="Paused, with more than a plain prompt"
          change="pause"
          state="open"
        />
        <Cell
          label="Long title and long row values truncate"
          source={{
            ...create,
            name: LONG_NAME,
            description: LONG_TEXT,
            pinsAdded: [
              'Desktop client',
              'Web client',
              'Mobile client',
              'Release checklist for the next quarter',
            ],
          }}
        />
        <Cell
          label="Long title on a change proposal"
          source={{
            ...update,
            botName: LONG_NAME,
            name: LONG_NAME,
            description: LONG_TEXT,
          }}
        />
      </SpecimenPanel>
    </div>
  );
}
