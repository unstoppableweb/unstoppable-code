import { useState, type JSX } from 'react';
import {
  Button,
  ChoiceField,
  ChoiceList,
  DialogModal,
  Notice,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SCOPE_COPY } from './bots-copy';

/** A scope a Bot can live in: Personal or one of the person's organizations. */
export interface BotScopeOption {
  /** An opaque key the host maps back to the scope. */
  readonly key: string;
  readonly label: string;
}

interface ScopeChoicesProps {
  readonly label: string;
  readonly options: readonly BotScopeOption[];
  readonly picked: string | null;
  readonly onPick: (key: string) => void;
  readonly describe?: (key: string) => string | null;
  readonly testIdPrefix: string;
  /** Pins a move to `picked` unpins; named before the person confirms. */
  readonly unpinned: readonly string[];
  readonly failed: boolean;
}

function ScopeChoices({
  label,
  options,
  picked,
  onPick,
  describe,
  testIdPrefix,
  unpinned,
  failed,
}: ScopeChoicesProps): JSX.Element {
  return (
    <>
      <ChoiceList aria-label={label} kind="radio">
        {options.map((option) => {
          const description = describe?.(option.key) ?? null;
          return (
            <ChoiceField
              key={option.key}
              kind="radio"
              layout="row"
              label={<span className={REPLAY_MASK_CLASS}>{option.label}</span>}
              {...(description === null
                ? {}
                : {
                    description: (
                      <span className={REPLAY_MASK_CLASS}>{description}</span>
                    ),
                  })}
              checked={picked === option.key}
              onChange={(): void => onPick(option.key)}
              data-testid={`${testIdPrefix}-${option.key}`}
            />
          );
        })}
      </ChoiceList>
      {unpinned.length > 0 && (
        <Notice
          intent="attention"
          title={BOT_SCOPE_COPY.unpinnedTitle}
          data-testid={`${testIdPrefix}-unpinned`}
        >
          <span className={REPLAY_MASK_CLASS}>{unpinned.join(', ')}</span>
        </Notice>
      )}
      {failed && (
        <Notice
          intent="destructive"
          errorSource="bot-scope-move"
          data-testid={`${testIdPrefix}-failed`}
        >
          {BOT_SCOPE_COPY.moveFailed}
        </Notice>
      )}
    </>
  );
}

/** A move that resolves whether it landed. */
type Move = (key: string) => Promise<boolean>;

function useMove(onMove: Move): {
  readonly pending: boolean;
  readonly failed: boolean;
  readonly run: (key: string) => Promise<boolean>;
  readonly reset: () => void;
} {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return {
    pending,
    failed,
    run: async (key) => {
      setPending(true);
      setFailed(false);
      const ok = await onMove(key).catch(() => false);
      setPending(false);
      setFailed(!ok);
      return ok;
    },
    reset: (): void => setFailed(false),
  };
}

export interface BotScopeFieldProps {
  /** Where the Bot lives now, as the workspace switcher names it. */
  readonly currentLabel: string;
  /** The other scopes it can move to; none hides Move to…. */
  readonly choices: readonly BotScopeOption[];
  /** Names of the pinned projects a move to `key` unpins. */
  readonly unpinnedNames: (key: string) => readonly string[];
  readonly onMove: Move;
  readonly disabled?: boolean;
}

/**
 * CAN-10684 rule H: where a custom Bot lives, in its settings, and Move to…,
 * which confirms first and names the pinned projects the move unpins.
 */
export function BotScopeField({
  currentLabel,
  choices,
  unpinnedNames,
  onMove,
  disabled = false,
}: BotScopeFieldProps): JSX.Element {
  const [moving, setMoving] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const move = useMove(onMove);
  const close = (): void => {
    // A move in flight finishes first: its reply decides what happens.
    if (move.pending) return;
    setMoving(false);
    setTarget(null);
    move.reset();
  };
  return (
    <div
      className="flex items-center justify-between gap-3"
      data-testid="bot-scope-field"
    >
      <div className="flex flex-col">
        <span className="text-m fg-primary">{BOT_SCOPE_COPY.livesIn}</span>
        <span
          className={`text-s fg-secondary ${REPLAY_MASK_CLASS}`}
          data-testid="bot-scope-current"
        >
          {currentLabel}
        </span>
      </div>
      {choices.length === 0 ? null : (
        <Button
          variant="secondary"
          size="compact"
          disabled={disabled}
          onClick={(): void => setMoving(true)}
          data-testid="bot-scope-move"
        >
          {BOT_SCOPE_COPY.moveTo}
        </Button>
      )}
      {moving && (
        <DialogModal
          title={BOT_SCOPE_COPY.moveTitle}
          onClose={close}
          maxWidth="md"
          dataTestId="bot-scope-move-dialog"
          trapFocus
        >
          <div className="flex flex-col gap-4.5 pt-3">
            <ScopeChoices
              label={BOT_SCOPE_COPY.moveTitle}
              options={choices}
              picked={target}
              onPick={(key): void => {
                setTarget(key);
                move.reset();
              }}
              testIdPrefix="bot-scope-move"
              unpinned={target === null ? [] : unpinnedNames(target)}
              failed={move.failed}
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="secondary"
                size="compact"
                onClick={close}
                disabled={move.pending}
                data-testid="bot-scope-move-cancel"
              >
                {BOT_SCOPE_COPY.cancel}
              </Button>
              <Button
                variant="primary"
                size="compact"
                disabled={target === null || move.pending}
                onClick={(): void => {
                  if (target === null) return;
                  void move.run(target).then((ok) => {
                    if (ok) close();
                  });
                }}
                data-testid="bot-scope-move-confirm"
              >
                {move.pending ? BOT_SCOPE_COPY.moving : BOT_SCOPE_COPY.move}
              </Button>
            </div>
          </div>
        </DialogModal>
      )}
    </div>
  );
}

export interface ChooseBotScopeDialogProps {
  readonly botName: string;
  /** Personal and the person's organizations. */
  readonly options: readonly BotScopeOption[];
  /** The suggested choice's key, preselected; `null` preselects nothing. */
  readonly preselected: string | null;
  /** Why `preselected` is suggested, shown under it. */
  readonly reason: string | null;
  /** Names of the pinned projects a move to `key` unpins. */
  readonly unpinnedNames: (key: string) => readonly string[];
  /** Saves the choice; resolves whether it landed. */
  readonly onConfirm: Move;
  readonly onClose: () => void;
}

/**
 * CAN-10684 rule J: "Where does <Bot> belong?" for a Bot saved before
 * scopes that nothing places. The suggestion is preselected; Cancel changes
 * nothing. A failed save keeps the dialog open and says so.
 */
export function ChooseBotScopeDialog({
  botName,
  options,
  preselected,
  reason,
  unpinnedNames,
  onConfirm,
  onClose,
}: ChooseBotScopeDialogProps): JSX.Element {
  const [picked, setPicked] = useState<string | null>(preselected);
  const move = useMove(onConfirm);
  const title = BOT_SCOPE_COPY.belongsTitle(botName);
  // A move in flight finishes first: Cancel can't race its reply.
  const close = (): void => {
    if (!move.pending) onClose();
  };
  return (
    <DialogModal
      title={<span className={REPLAY_MASK_CLASS}>{title}</span>}
      onClose={close}
      maxWidth="md"
      dataTestId="bot-belongs-dialog"
      trapFocus
    >
      <div className="flex flex-col gap-4.5 pt-3">
        <p className="text-pretty text-m fg-secondary">
          {BOT_SCOPE_COPY.belongsDetail}
        </p>
        <ScopeChoices
          label={title}
          options={options}
          picked={picked}
          onPick={(key): void => {
            setPicked(key);
            move.reset();
          }}
          describe={(key): string | null =>
            key === preselected ? reason : null
          }
          testIdPrefix="bot-belongs"
          unpinned={picked === null ? [] : unpinnedNames(picked)}
          failed={move.failed}
        />
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={close}
            disabled={move.pending}
            data-testid="bot-belongs-cancel"
          >
            {BOT_SCOPE_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            size="compact"
            disabled={picked === null || move.pending}
            onClick={(): void => {
              if (picked !== null) void move.run(picked);
            }}
            data-testid="bot-belongs-confirm"
          >
            {move.pending ? BOT_SCOPE_COPY.moving : BOT_SCOPE_COPY.move}
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
