import { useRef, useState, type JSX } from 'react';
import { COMPUTER_NAME_LABEL } from '@canopy/protocol/ui-labels';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type {
  RemoteControlComputerName,
  RemoteControlComputerNameProblem,
} from '@canopy/desktop-shared/types';
import { FieldError } from '@canopy/ui-shared/components';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { SettingsRow, SettingsTextField } from './SettingsLayout';

export const COMPUTER_NAME_ROW_ID = 'settings-remote-access-computer-name-row';
const FIELD_ID = 'settings-remote-access-computer-name';
const ERROR_ID = 'settings-remote-access-computer-name-error';

const PROBLEMS: Record<RemoteControlComputerNameProblem, string> = {
  not_accepted:
    'Use up to 64 characters, without line breaks or hidden characters.',
  not_saved:
    "Couldn't save the name. Check that the disk isn't full and that only your account can open the app's data folder.",
  unconfirmed: "Couldn't confirm that the name was saved. Try again.",
  unreachable:
    "Couldn't save the name because the background service isn't answering. Try again, or restart the app.",
  other_version:
    "Couldn't save the name because the background service didn't accept this app. Quit all copies of the app, then reopen it.",
};
const UNREADABLE = "Couldn't read the saved name. Enter it again.";

export function ComputerNameRow({
  name,
}: {
  readonly name: RemoteControlComputerName;
}): JSX.Element {
  const save = useRemoteControlStore((store) => store.setComputerName);
  const saved = name.name ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] =
    useState<RemoteControlComputerNameProblem | null>(null);
  const saving = useRef<string | null>(null);
  const cancelled = useRef(false);

  const commit = async (): Promise<void> => {
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    if (draft === null || saving.current === draft) return;
    if (draft === saved && !name.unreadable) {
      setDraft(null);
      setProblem(null);
      return;
    }
    saving.current = draft;
    let outcome: RemoteControlComputerNameProblem | null;
    try {
      outcome = await save(draft);
    } catch (error) {
      if (!toAppError(resolveClientAppError(error))) return;
      outcome = 'unconfirmed';
    } finally {
      saving.current = null;
    }
    setProblem(outcome);
    if (outcome === null)
      setDraft((current) => (current === draft ? null : current));
  };

  const error = problem
    ? PROBLEMS[problem]
    : name.unreadable
      ? UNREADABLE
      : null;
  return (
    <SettingsRow
      label={COMPUTER_NAME_LABEL}
      description={
        <>
          Paired devices see{' '}
          <span
            className={`${POSTHOG_REPLAY_MASK_CLASS} break-words fg-primary`}
            data-testid="settings-remote-access-computer-name-shown"
          >
            {name.name ?? name.hostName}
          </span>
          . Leave the field empty to use the host name.
        </>
      }
      htmlFor={FIELD_ID}
      dataTestId={COMPUTER_NAME_ROW_ID}
      control={
        <SettingsTextField
          id={FIELD_ID}
          data-testid={FIELD_ID}
          value={draft ?? saved}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={error === null ? undefined : ERROR_ID}
          onChange={(event): void => {
            setDraft(event.target.value);
            setProblem(null);
          }}
          onKeyDown={(event): void => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key !== 'Escape' || draft === null) return;
            event.stopPropagation();
            cancelled.current = true;
            setDraft(null);
            setProblem(null);
            event.currentTarget.blur();
          }}
          onBlur={(): void => void commit()}
        />
      }
    >
      {error === null ? null : (
        <FieldError id={ERROR_ID} data-testid={ERROR_ID} announce>
          {error}
        </FieldError>
      )}
    </SettingsRow>
  );
}
