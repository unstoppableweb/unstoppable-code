import { useEffect, useRef, useState, type JSX } from 'react';
import {
  BOT_APPROVAL_LINE_IDLE,
  BOT_MODE_ICON,
  deriveBotApprovalLineModel,
  type BotApprovalLineChoice,
  type BotApprovalLineLocal,
  type BotApprovalLineView,
} from '@canopy/ui-app/bots';
import { BotApprovalLine } from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/** How long a sample answer takes, so the waiting buttons can be seen. */
const ANSWER_MS = 1500;
const ASKED_AT = new Date(Date.now() - 5 * 60_000).toISOString();

const MERGE_CALL = {
  tool: 'MergePullRequest',
  input: { pullRequest: 412, method: 'squash', deleteBranch: true },
};

const WAITING: BotApprovalLineView = {
  state: 'pending',
  actionClass: 'merge',
  requestedMode: 'asks-first',
  createdAt: ASKED_AT,
  answer: null,
  details: MERGE_CALL,
  now: null,
  alwaysAllow: { offered: true, orgLimitApplies: false },
};

const LONG_CALL = {
  tool: 'SendMessage',
  input: {
    channel: 'release-notes',
    text: Array.from(
      { length: 40 },
      (_, line) =>
        `Line ${line + 1}: see https://example.com/notes/${line + 1} and **do not** render this as Markdown.`,
    ).join('\n'),
  },
};

interface Specimen {
  readonly label: string;
  readonly view: BotApprovalLineView;
  readonly local?: BotApprovalLineLocal;
}

const specimens: readonly Specimen[] = [
  { label: 'Waiting', view: WAITING },
  {
    label: 'Slow answer',
    view: { ...WAITING, actionClass: 'send-message' },
  },
  {
    label: 'Not offered',
    view: {
      ...WAITING,
      actionClass: 'shell',
      alwaysAllow: { offered: false },
    },
  },
  {
    label: 'Org limit',
    view: { ...WAITING, alwaysAllow: { offered: true, orgLimitApplies: true } },
  },
  {
    label: 'Always allow refused',
    view: WAITING,
    local: { ...BOT_APPROVAL_LINE_IDLE, alwaysAllowRefused: true },
  },
  {
    label: 'Mode allows it now',
    view: {
      ...WAITING,
      actionClass: 'local-change',
      now: { kind: 'allowed-now', mode: 'decides-small-things' },
    },
  },
  {
    label: "Mode won't run it",
    view: { ...WAITING, now: { kind: 'wont-run', mode: 'read-only' } },
  },
  {
    label: 'Organization caps the mode',
    view: { ...WAITING, now: { kind: 'capped-by-org', mode: 'asks-first' } },
  },
  {
    label: 'Other workspace',
    view: { ...WAITING, now: { kind: 'other-context' } },
  },
  { label: 'Bot gone', view: { ...WAITING, now: { kind: 'bot-gone' } } },
  {
    label: 'Lost reply',
    view: WAITING,
    local: { ...BOT_APPROVAL_LINE_IDLE, problem: 'checking' },
  },
  {
    label: 'Still waiting after a lost reply',
    view: WAITING,
    local: { ...BOT_APPROVAL_LINE_IDLE, problem: 'try-again' },
  },
  {
    label: 'Unavailable',
    view: WAITING,
    local: { ...BOT_APPROVAL_LINE_IDLE, problem: 'unavailable' },
  },
  {
    label: 'Approved',
    view: {
      ...WAITING,
      state: 'approved',
      answer: { decision: 'approved', alwaysAllow: false },
    },
  },
  {
    label: 'Always allowed',
    view: {
      ...WAITING,
      state: 'approved',
      answer: { decision: 'approved', alwaysAllow: true },
    },
  },
  {
    label: 'Always allowed under an org limit',
    view: {
      ...WAITING,
      state: 'approved',
      answer: { decision: 'approved', alwaysAllow: true },
      alwaysAllow: { offered: true, orgLimitApplies: true },
    },
  },
  {
    label: 'Approved, mode now blocks it',
    view: {
      ...WAITING,
      state: 'approved',
      answer: { decision: 'approved', alwaysAllow: false },
      now: { kind: 'wont-run', mode: 'read-only' },
    },
  },
  {
    label: 'Declined',
    view: {
      ...WAITING,
      state: 'declined',
      answer: { decision: 'declined', alwaysAllow: false },
    },
  },
  {
    label: 'Used',
    view: {
      ...WAITING,
      state: 'claimed',
      answer: { decision: 'approved', alwaysAllow: false },
    },
  },
  {
    label: 'Always allowed used',
    view: {
      ...WAITING,
      state: 'claimed',
      answer: { decision: 'approved', alwaysAllow: true },
    },
  },
  { label: 'Expired', view: { ...WAITING, state: 'expired' } },
  {
    label: 'Expired unused',
    view: {
      ...WAITING,
      state: 'expired',
      answer: { decision: 'approved', alwaysAllow: false },
    },
  },
  {
    label: 'Always allowed, expired unused',
    view: {
      ...WAITING,
      state: 'expired',
      answer: { decision: 'approved', alwaysAllow: true },
    },
  },
  {
    label: 'Expired before your answer',
    view: { ...WAITING, state: 'expired' },
    local: { ...BOT_APPROVAL_LINE_IDLE, problem: 'expired-before-answer' },
  },
  {
    label: 'Workspace changed',
    view: { ...WAITING, state: 'stale' },
  },
  {
    label: 'Long details',
    view: { ...WAITING, actionClass: 'send-message', details: LONG_CALL },
  },
];

function answered(
  view: BotApprovalLineView,
  choice: BotApprovalLineChoice,
): BotApprovalLineView {
  return {
    ...view,
    state: choice === 'decline' ? 'declined' : 'approved',
    answer: {
      decision: choice === 'decline' ? 'declined' : 'approved',
      alwaysAllow: choice === 'always-allow',
    },
  };
}

/** One row, answered locally after a pause the way a slow store would. */
function LiveLine({ specimen }: { readonly specimen: Specimen }): JSX.Element {
  const [view, setView] = useState(specimen.view);
  const [local, setLocal] = useState(specimen.local ?? BOT_APPROVAL_LINE_IDLE);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => (): void => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const answer = (choice: BotApprovalLineChoice): void => {
    if (local.sending !== null) return;
    setLocal({ ...local, sending: choice, problem: null });
    timer.current = setTimeout(() => {
      setView((current) => answered(current, choice));
      setLocal(BOT_APPROVAL_LINE_IDLE);
    }, ANSWER_MS);
  };
  const Icon = BOT_MODE_ICON[view.requestedMode];
  return (
    <BotApprovalLine
      content={deriveBotApprovalLineModel(view, local, Date.now())}
      icon={<Icon size={16} aria-hidden className="shrink-0 fg-secondary" />}
      onApprove={(): void => answer('approve')}
      onAlwaysAllow={(): void => answer('always-allow')}
      onDecline={(): void => answer('decline')}
    />
  );
}

export function BotApprovalLineSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot Waiting for you row"
      hint="A call a Bot mode held for the person. Waiting rows answer here after a short pause, so the busy buttons show; answered and closed rows show the store's outcome. Details shows the stored call as plain text."
    >
      {specimens.map((specimen) => (
        <SpecimenCell key={specimen.label} label={specimen.label}>
          <div className="max-w-140">
            <LiveLine specimen={specimen} />
          </div>
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
