import { useState, type JSX } from 'react';
import type { ApprovalFileChange } from '@canopy/protocol/approvals';
import {
  ApprovalContentModal,
  ApprovalFileChangePreview,
  Button,
  ChatCopyAction,
  ChatReadAloudAction,
  ChatVoiceTurn,
  VoiceModeBar,
  VoiceModeButton,
  VoiceModeFocal,
  VoiceModeView,
  type VoiceModeIdentity,
  type VoiceModeRowPhase,
  ComposerIconButton,
  MessageEditBadge,
  MessageEditCancelSave,
  MessageEditCard,
  MessageEditNotice,
  MessageEditSurface,
  UnsavedMessageEdits,
  type ApprovalContentModalContent,
  type ComposerIconButtonTone,
} from '@canopy/ui-shared/components';
import {
  AttachmentIcon,
  MicIcon,
  PlusIcon,
  StopIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const noop = (): void => undefined;

function numbered(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join(
    '\n',
  );
}

const SMALL_EDIT: ApprovalFileChange = {
  kind: 'edit',
  oldText: 'const retries = 3;\nconst delay = 100;',
  newText: 'const retries = 5;\nconst delay = 250;',
};

const LONG_EDIT: ApprovalFileChange = {
  kind: 'edit',
  oldText: numbered('old line', 14),
  newText: numbered('new line', 16),
};

const WIDE_LINE: ApprovalFileChange = {
  kind: 'write',
  content: `export const value = '${'very-long-value-'.repeat(30)}';`,
};

const PREVIEW_CASES: readonly {
  readonly label: string;
  readonly change: ApprovalFileChange;
  readonly mode: 'compact' | 'expanded';
  readonly expandable?: boolean;
}[] = [
  { label: 'Edit, compact', change: SMALL_EDIT, mode: 'compact' },
  {
    label: 'Edit, replaces every occurrence',
    change: { ...SMALL_EDIT, replaceAll: true },
    mode: 'compact',
  },
  {
    label: 'Write, compact',
    change: { kind: 'write', content: 'line one\nline two\n' },
    mode: 'compact',
  },
  {
    label: 'Long edit: hidden rows offer Show all',
    change: LONG_EDIT,
    mode: 'compact',
    expandable: true,
  },
  { label: 'Long edit, expanded', change: LONG_EDIT, mode: 'expanded' },
  {
    label: 'Very wide line scrolls sideways',
    change: WIDE_LINE,
    mode: 'compact',
  },
  {
    label: 'Line endings: CRLF against LF',
    change: { kind: 'edit', oldText: 'a\r\nb\r\n', newText: 'a\nb\n' },
    mode: 'compact',
  },
  {
    label: 'Empty write',
    change: { kind: 'write', content: '' },
    mode: 'compact',
  },
  {
    label: 'Unchanged edit',
    change: { kind: 'edit', oldText: 'same', newText: 'same' },
    mode: 'compact',
  },
  {
    label: 'Cut before delivery, unavailable part noted',
    change: { kind: 'write', content: numbered('kept', 3), truncated: true },
    mode: 'compact',
  },
  {
    label: 'Cut before delivery and equal: no difference in the available text',
    change: { kind: 'edit', oldText: 'same', newText: 'same', truncated: true },
    mode: 'compact',
  },
];

export function ApprovalFileChangePreviewSheet(): JSX.Element {
  return (
    <SpecimenPanel title="Proposed file changes">
      <SpecimenGrid min={280}>
        {PREVIEW_CASES.map(({ label, change, mode, expandable }) => (
          <SpecimenCell key={label} label={label}>
            <div className="w-full min-w-0">
              <ApprovalFileChangePreview
                change={change}
                mode={mode}
                onExpand={expandable ? noop : undefined}
              />
            </div>
          </SpecimenCell>
        ))}
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

interface ModalCase {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: ApprovalContentModalContent;
}

const MODAL_CASES: readonly ModalCase[] = [
  {
    id: 'text',
    label: 'Open a script',
    title: 'Script to run',
    subtitle: '/repo/scripts/deploy.sh',
    content: { kind: 'text', text: 'set -e\nnpm run build\nnpm run deploy' },
  },
  {
    id: 'long',
    label: 'Open a long script',
    title: 'Script to run',
    subtitle: `/repo/${'nested/'.repeat(20)}run.sh`,
    content: { kind: 'text', text: numbered('echo step', 120) },
  },
  {
    id: 'change',
    label: 'Open a file change',
    title: 'Edit src/retry.ts',
    subtitle: 'src/retry.ts',
    content: { kind: 'change', change: LONG_EDIT },
  },
  {
    id: 'no-subtitle',
    label: 'Open without a subtitle',
    title: 'Rule target',
    content: { kind: 'text', text: 'npm run test -- --watch=false' },
  },
];

export function ApprovalContentModalSheet(): JSX.Element {
  const [openId, setOpenId] = useState<string | null>(null);
  const open = MODAL_CASES.find((item) => item.id === openId);
  return (
    <SpecimenPanel
      title="Full view of an approval’s content"
      hint="Opens a dialog"
    >
      <SpecimenCell label="Each button opens the real dialog; Escape or Close dismisses it">
        {MODAL_CASES.map((item) => (
          <Button
            key={item.id}
            variant="secondary"
            size="compact"
            onClick={(): void => setOpenId(item.id)}
          >
            {item.label}
          </Button>
        ))}
      </SpecimenCell>
      {open ? (
        <ApprovalContentModal
          title={open.title}
          subtitle={open.subtitle}
          content={open.content}
          onClose={(): void => setOpenId(null)}
        />
      ) : null}
    </SpecimenPanel>
  );
}

export function ChatCopyActionSheet(): JSX.Element {
  return (
    <SpecimenPanel title="Message Copy action">
      <SpecimenGrid min={220}>
        <SpecimenCell label="Press to see the check and Copied">
          <>
            <ChatCopyAction text="Reply text to copy" />
          </>
        </SpecimenCell>

        <SpecimenCell label="Custom label">
          <ChatCopyAction text="Plan text" label="Copy plan" />
        </SpecimenCell>
        <SpecimenCell label="Empty text">
          <ChatCopyAction text="" />
        </SpecimenCell>
        <SpecimenCell label="Long text (copies all of it)">
          <ChatCopyAction text={numbered('A long reply line', 400)} />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

/** A live specimen: the button cycles idle → playing → idle when pressed. */
function ReadAloudToggleSpecimen(): JSX.Element {
  const [playing, setPlaying] = useState(false);
  return (
    <ChatReadAloudAction
      state={playing ? { phase: 'playing' } : { phase: 'idle' }}
      onToggle={() => setPlaying((current) => !current)}
    />
  );
}

export function ChatReadAloudActionSheet(): JSX.Element {
  const noop = (): void => undefined;
  return (
    <SpecimenPanel title="Read aloud action">
      <SpecimenGrid min={260}>
        <SpecimenCell label="Idle (press to toggle playing)">
          <ReadAloudToggleSpecimen />
        </SpecimenCell>
        <SpecimenCell label="Getting ready, before the first progress">
          <ChatReadAloudAction
            state={{ phase: 'preparing', percent: null }}
            onToggle={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="Downloading the voices, 40%">
          <ChatReadAloudAction
            state={{ phase: 'preparing', percent: 40 }}
            onToggle={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="Starting the engine">
          <ChatReadAloudAction state={{ phase: 'loading' }} onToggle={noop} />
        </SpecimenCell>
        <SpecimenCell label="Playing (the button stops it)">
          <ChatReadAloudAction state={{ phase: 'playing' }} onToggle={noop} />
        </SpecimenCell>
        <SpecimenCell label="Failed, long reason">
          <ChatReadAloudAction
            state={{
              phase: 'failed',
              message:
                "Couldn't get the voice ready. This local-only build blocks download.moonshine.ai. Add it to allowedHosts in local-only.json, then try again.",
            }}
            onToggle={noop}
          />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

/** A live specimen: the button turns voice mode on and off when pressed. */
function VoiceModeToggleSpecimen(): JSX.Element {
  const [active, setActive] = useState(false);
  return (
    <VoiceModeButton
      active={active}
      onToggle={() => setActive((current) => !current)}
    />
  );
}

/** The voice view's specimens draw the product mark's stand-in. */
const VOICE_MODE_LAB_IDENTITY: VoiceModeIdentity = { kind: 'product' };

export function VoiceModeControlsSheet(): JSX.Element {
  const noop = (): void => undefined;
  const level = (): number => 0.5;
  const bar = (
    phase: VoiceModeRowPhase,
    {
      liveText = '',
      agentText = '',
      percent = null,
      startedAt = null,
      proposal = false,
      handoffWorking = false,
    }: {
      readonly liveText?: string;
      readonly agentText?: string;
      readonly percent?: number | null;
      readonly startedAt?: number | null;
      readonly proposal?: boolean;
      readonly handoffWorking?: boolean;
    } = {},
  ): JSX.Element => (
    <VoiceModeBar
      phase={phase}
      percent={percent}
      liveText={liveText}
      agentText={agentText}
      startedAt={startedAt}
      proposal={proposal}
      handoffWorking={handoffWorking}
      identity={VOICE_MODE_LAB_IDENTITY}
      readLevel={level}
      onMutedChange={noop}
      onStop={noop}
      onExpand={noop}
    />
  );
  const view = (
    phase: VoiceModeRowPhase,
    {
      agentText = '',
      liveText = '',
      proposal = null,
    }: {
      readonly agentText?: string;
      readonly liveText?: string;
      readonly proposal?: {
        readonly title: string;
        readonly request?: string;
      } | null;
    } = {},
  ): JSX.Element => (
    // The view covers its host; the cell stands in for a phone's chat.
    <div className="relative h-160 w-full overflow-hidden">
      <VoiceModeView
        phase={phase}
        percent={phase === 'preparing' ? 40 : null}
        agentText={agentText}
        liveText={liveText}
        startedAt={null}
        title="Settings dark mode"
        identity={VOICE_MODE_LAB_IDENTITY}
        proposal={proposal}
        answering={false}
        handoffWorking={false}
        readLevel={level}
        readOutputLevel={level}
        onMutedChange={noop}
        onEnd={noop}
        onMinimize={noop}
        onAnswerProposal={noop}
      />
    </div>
  );
  const focal = (
    phase: VoiceModeRowPhase,
    {
      percent = null,
      handoffWorking = false,
    }: {
      readonly percent?: number | null;
      readonly handoffWorking?: boolean;
    } = {},
  ): JSX.Element => (
    <VoiceModeFocal
      phase={phase}
      percent={percent}
      readLevel={level}
      readOutputLevel={level}
      handoffWorking={handoffWorking}
      identity={VOICE_MODE_LAB_IDENTITY}
    />
  );
  return (
    <SpecimenPanel title="Voice mode">
      <SpecimenGrid min={260}>
        <SpecimenCell label="Button, off (press to toggle)">
          <VoiceModeToggleSpecimen />
        </SpecimenCell>
        <SpecimenCell label="Button, on">
          <VoiceModeButton active onToggle={noop} />
        </SpecimenCell>
        <SpecimenCell label="Button, disabled">
          <VoiceModeButton active={false} disabled onToggle={noop} />
        </SpecimenCell>
      </SpecimenGrid>
      <SpecimenGrid min={520}>
        <SpecimenCell label="Bar, getting ready">
          {bar('preparing')}
        </SpecimenCell>
        <SpecimenCell label="Bar, downloading 40%">
          {bar('preparing', { percent: 40 })}
        </SpecimenCell>
        <SpecimenCell label="Bar, connecting">{bar('starting')}</SpecimenCell>
        <SpecimenCell label="Bar, listening">
          {bar('listening', { startedAt: Date.now() - 83_000 })}
        </SpecimenCell>
        <SpecimenCell label="Bar, live words">
          {bar('listening', {
            liveText: "Wow, that's really, really amazing.",
          })}
        </SpecimenCell>
        <SpecimenCell label="Bar, long live words">
          {bar('listening', {
            liveText:
              'Can you look at the settings page and add a dark mode toggle next to the theme picker, then make sure it remembers the choice after a restart?',
          })}
        </SpecimenCell>
        <SpecimenCell label="Bar, thinking">{bar('thinking')}</SpecimenCell>
        <SpecimenCell label="Bar, speaking">
          {bar('speaking', {
            agentText: "Sure. I'll hand that to the chat's agent.",
          })}
        </SpecimenCell>
        <SpecimenCell label="Bar, proposal waiting">
          {bar('listening', { proposal: true })}
        </SpecimenCell>
        <SpecimenCell label="Bar, handed-off work running">
          {bar('listening', { handoffWorking: true })}
        </SpecimenCell>
        <SpecimenCell label="Bar, muted">{bar('muted')}</SpecimenCell>
      </SpecimenGrid>
      <SpecimenGrid min={360}>
        <SpecimenCell label="View, downloading 40%">
          {view('preparing')}
        </SpecimenCell>
        <SpecimenCell label="View, listening">
          {view('listening', { liveText: 'Add a dark mode toggle' })}
        </SpecimenCell>
        <SpecimenCell label="View, speaking">
          {view('speaking', {
            agentText: "Sure. Do you want me to hand that to the chat's agent?",
          })}
        </SpecimenCell>
        <SpecimenCell label="View, proposal">
          {view('listening', {
            proposal: {
              title: 'Add a dark mode toggle',
              request:
                'Add a dark mode toggle next to the theme picker on the settings page, and remember the choice after a restart.',
            },
          })}
        </SpecimenCell>
        <SpecimenCell label="View, muted">{view('muted')}</SpecimenCell>
      </SpecimenGrid>
      <SpecimenGrid min={180}>
        <SpecimenCell label="Focal, downloading 40%">
          {focal('preparing', { percent: 40 })}
        </SpecimenCell>
        <SpecimenCell label="Focal, connecting">
          {focal('starting')}
        </SpecimenCell>
        <SpecimenCell label="Focal, listening">
          {focal('listening')}
        </SpecimenCell>
        <SpecimenCell label="Focal, thinking">{focal('thinking')}</SpecimenCell>
        <SpecimenCell label="Focal, speaking">{focal('speaking')}</SpecimenCell>
        <SpecimenCell label="Focal, handed-off work running">
          {focal('listening', { handoffWorking: true })}
        </SpecimenCell>
        <SpecimenCell label="Focal, muted">{focal('muted')}</SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

export function ChatVoiceTurnSheet(): JSX.Element {
  return (
    <SpecimenPanel title="Voice turn">
      <SpecimenGrid min={420}>
        <SpecimenCell label="The person's turn">
          <ChatVoiceTurn
            speaker="user"
            text="Hey, I just wanted to try out this voice mode."
          />
        </SpecimenCell>
        <SpecimenCell label="The voice agent's reply">
          <ChatVoiceTurn
            speaker="agent"
            text="Hello, lovely to hear from you! Voice mode's all set. What would you like to try first?"
          />
        </SpecimenCell>
        <SpecimenCell label="A handoff, long text">
          <ChatVoiceTurn
            speaker="agent"
            text="On it. I've handed that to the chat's agent. It's adding a dark mode toggle to the settings page and will make sure the choice is remembered after a restart, and I'll tell you when it's done."
          />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const TONES: readonly ComposerIconButtonTone[] = [
  'default',
  'strong',
  'pending',
  'warning',
  'destructive',
];

export function ComposerIconButtonSheet(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Tones" hint="Rest, active and disabled">
        <SpecimenGrid min={200}>
          {TONES.map((tone) => (
            <SpecimenCell key={tone} label={tone}>
              <ComposerIconButton aria-label={`${tone} action`} tone={tone}>
                <PlusIcon />
              </ComposerIconButton>
              <ComposerIconButton
                aria-label={`${tone} action, active`}
                tone={tone}
                active
              >
                <PlusIcon />
              </ComposerIconButton>
              <ComposerIconButton
                aria-label={`${tone} action, disabled`}
                tone={tone}
                disabled
              >
                <PlusIcon />
              </ComposerIconButton>
            </SpecimenCell>
          ))}
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel title="Geometry">
        <SpecimenGrid min={200}>
          <SpecimenCell label="Square, 28px">
            <ComposerIconButton aria-label="Attach file">
              <AttachmentIcon />
            </ComposerIconButton>
          </SpecimenCell>
          <SpecimenCell label="Square, wide (icon and disclosure)">
            <ComposerIconButton aria-label="Add" wide>
              <PlusIcon />
              <PlusIcon />
            </ComposerIconButton>
          </SpecimenCell>
          <SpecimenCell label="Capsule, 32px">
            <ComposerIconButton aria-label="Dictate" capsule>
              <MicIcon />
            </ComposerIconButton>
          </SpecimenCell>
          <SpecimenCell label="Capsule, wide">
            <ComposerIconButton aria-label="Add" capsule wide>
              <PlusIcon />
              <PlusIcon />
            </ComposerIconButton>
          </SpecimenCell>
          <SpecimenCell label="Capsule with a label (auto width)">
            <ComposerIconButton aria-label="Stop dictation" capsule autoWidth>
              <StopIcon />
              <span>Stop</span>
            </ComposerIconButton>
          </SpecimenCell>
          <SpecimenCell label="Capsule with a long label">
            <ComposerIconButton
              aria-label="Long label"
              capsule
              autoWidth
              tone="warning"
              active
            >
              <PlusIcon />
              <span>Needs your attention before sending</span>
            </ComposerIconButton>
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
    </div>
  );
}

const LONG_DRAFT = numbered('A long queued message line', 12);

function EditCardCase({
  label,
  initial,
  readOnly,
  withStatus,
  saveDisabled,
}: {
  readonly label?: string;
  readonly initial: string;
  readonly readOnly?: boolean;
  readonly withStatus?: boolean;
  readonly saveDisabled?: boolean;
}): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <MessageEditCard
      value={value}
      onChange={setValue}
      readOnly={readOnly}
      ariaLabel="Edit queued message"
      inputTestId="lab-edit-card-input"
      label={label}
      actions={
        <MessageEditCancelSave
          onCancel={noop}
          onSave={noop}
          saveDisabled={saveDisabled}
        />
      }
    >
      {withStatus ? (
        <p className="pt-1 text-3xs fg-secondary">
          This message is already sending.
        </p>
      ) : null}
    </MessageEditCard>
  );
}

export function MessageEditCardSheet(): JSX.Element {
  return (
    <SpecimenPanel title="Inline editor for a queued message">
      <SpecimenCell label="Editable, Cancel and Save" wide>
        <div className="w-full">
          <EditCardCase initial="Fix the failing build" />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Empty draft: Save disabled" wide>
        <div className="w-full">
          <EditCardCase initial="" saveDisabled />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Read-only, with a label (interrupted edit)" wide>
        <div className="w-full">
          <EditCardCase initial="Kept text" label="Unsaved edit" readOnly />
        </div>
      </SpecimenCell>
      <SpecimenCell label="With a status note and Save disabled" wide>
        <div className="w-full">
          <EditCardCase
            initial="Fix the failing build"
            withStatus
            saveDisabled
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Long draft grows, then scrolls" wide>
        <div className="w-full">
          <EditCardCase initial={LONG_DRAFT} />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}

export function MessageEditEntrySheet(): JSX.Element {
  const drafts = [
    { id: 'a', text: 'First change that was never saved' },
    { id: 'b', text: numbered('Second change line', 6) },
  ];
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Edit surface" hint="Double-click opens the editor">
        <SpecimenGrid min={260}>
          <SpecimenCell label="Message bubble, editable">
            <MessageEditSurface onEdit={noop}>
              Queued message
            </MessageEditSurface>
          </SpecimenCell>
          <SpecimenCell label="Message bubble, not editable (native selection)">
            <MessageEditSurface>Sent message</MessageEditSurface>
          </SpecimenCell>
          <SpecimenCell label="Info tone">
            <MessageEditSurface onEdit={noop} tone="info">
              Message from another agent
            </MessageEditSurface>
          </SpecimenCell>
          <SpecimenCell label="Draft variant">
            <MessageEditSurface onEdit={noop} variant="draft">
              Draft text
            </MessageEditSurface>
          </SpecimenCell>
          <SpecimenCell label="Draft variant, info tone">
            <MessageEditSurface onEdit={noop} variant="draft" tone="info">
              Draft text
            </MessageEditSurface>
          </SpecimenCell>
          <SpecimenCell label="Long text wraps">
            <MessageEditSurface onEdit={noop}>
              {'Queued message with a long body. '.repeat(10)}
            </MessageEditSurface>
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel title="Edit badge">
        <SpecimenGrid min={200}>
          <SpecimenCell label="Default">
            <MessageEditBadge
              label="Edit queued message"
              onEdit={noop}
              testId="lab-edit-badge"
            />
          </SpecimenCell>
          <SpecimenCell label="Disabled">
            <MessageEditBadge
              label="Edit queued message"
              onEdit={noop}
              testId="lab-edit-badge-disabled"
              disabled
            />
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel title="Rejected edit and interrupted edits">
        <SpecimenCell label="Notice after a rejected edit (dismissible)" wide>
          <div className="w-full">
            <MessageEditNotice
              message="This message is no longer available to edit."
              onDismiss={noop}
            />
          </div>
        </SpecimenCell>
        <SpecimenCell label="Long notice wraps" wide>
          <div className="w-full">
            <MessageEditNotice
              message={`This message is no longer available to edit. ${'It changed while you were editing. '.repeat(5)}`}
              onDismiss={noop}
            />
          </div>
        </SpecimenCell>
        <SpecimenCell label="Unsaved edits stay readable until dismissed" wide>
          <div className="flex w-full flex-col gap-2">
            <UnsavedMessageEdits drafts={drafts} onDismiss={noop} />
          </div>
        </SpecimenCell>
        <SpecimenCell label="No unsaved edits: renders nothing" wide>
          <div className="w-full min-h-4 text-2xs fg-tertiary">
            <UnsavedMessageEdits drafts={[]} onDismiss={noop} />
          </div>
        </SpecimenCell>
      </SpecimenPanel>
    </div>
  );
}
