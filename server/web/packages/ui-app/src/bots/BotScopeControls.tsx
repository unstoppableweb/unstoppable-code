import { useState, type JSX } from 'react';
import {
  Button,
  ChoiceField,
  ChoiceList,
  DialogModal,
  Notice,
  SettingsFieldButton,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SCOPE_COPY } from './bots-copy';

export interface BotScopeOption {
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
  readonly currentLabel: string;
  readonly choices: readonly BotScopeOption[];
  readonly unpinnedNames: (key: string) => readonly string[];
  readonly onMove: Move;
  readonly disabled?: boolean;
}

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
    if (move.pending) return;
    setMoving(false);
    setTarget(null);
    move.reset();
  };
  return (
    <>
      <SettingsRowsRow
        label={BOT_SCOPE_COPY.livesIn}
        dataTestId="bot-scope-field"
        control={
          choices.length === 0 ? (
            <span
              className={`text-xs fg-secondary ${REPLAY_MASK_CLASS}`}
              data-testid="bot-scope-current"
            >
              {currentLabel}
            </span>
          ) : (
            <div className={`w-72 max-w-full ${REPLAY_MASK_CLASS}`}>
              <SettingsFieldButton
                aria-label={`${BOT_SCOPE_COPY.livesIn}: ${currentLabel}. ${BOT_SCOPE_COPY.moveTo}`}
                disabled={disabled}
                onClick={(): void => setMoving(true)}
                data-testid="bot-scope-move"
              >
                <span data-testid="bot-scope-current">{currentLabel}</span>
              </SettingsFieldButton>
            </div>
          )
        }
      />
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
    </>
  );
}

export interface ChooseBotScopeDialogProps {
  readonly botName: string;
  readonly options: readonly BotScopeOption[];
  readonly preselected: string | null;
  readonly reason: string | null;
  readonly unpinnedNames: (key: string) => readonly string[];
  readonly onConfirm: Move;
  readonly onClose: () => void;
}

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
