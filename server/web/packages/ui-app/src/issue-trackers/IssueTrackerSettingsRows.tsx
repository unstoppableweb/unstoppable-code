import type {
  ChangeEventHandler,
  FocusEventHandler,
  JSX,
  KeyboardEventHandler,
  ReactNode,
  Ref,
} from 'react';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import {
  Button,
  ProviderRowLabel,
  ProviderStatusDot,
  type ProviderStatusDotTone,
  SETTINGS_CONTROL_WIDTH_CLASS,
  SettingsMarkLabel,
  type SettingsRowFailure,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  TextInput,
  TRY_AGAIN_LABEL,
} from '@canopy/ui-shared/components';
import { EyeIcon, EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';

export type IssueTrackerKeyRowState = 'empty' | 'saved' | 'replacing';

export interface IssueTrackerKeyRowViewProps {
  readonly provider: IssueTrackerProviderDescriptor;
  readonly inputId: string;
  readonly tone: ProviderStatusDotTone | null;
  readonly hint: ReactNode;
  readonly state: IssueTrackerKeyRowState;
  readonly saving: boolean;
  readonly loaded: boolean;
  readonly draft: string;
  readonly draftVisible: boolean;
  readonly placeholder: string;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly eyeButtonRef?: Ref<HTMLButtonElement>;
  readonly removeButtonRef?: Ref<HTMLButtonElement>;
  readonly onDraftChange: ChangeEventHandler<HTMLInputElement>;
  readonly onEntryFocus: FocusEventHandler;
  readonly onEntryBlur: FocusEventHandler;
  readonly onKeyDown: KeyboardEventHandler<HTMLInputElement>;
  readonly onToggleVisible: () => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
  readonly onRemove: () => void;
  readonly children?: ReactNode;
}

export function IssueTrackerKeyRowView({
  provider,
  inputId,
  tone,
  hint,
  state,
  saving,
  loaded,
  draft,
  draftVisible,
  placeholder,
  inputRef,
  eyeButtonRef,
  removeButtonRef,
  onDraftChange,
  onEntryFocus,
  onEntryBlur,
  onKeyDown,
  onToggleVisible,
  onCancel,
  onSave,
  onRemove,
  children,
}: IssueTrackerKeyRowViewProps): JSX.Element {
  const testId = `settings-${provider.id}`;
  return (
    <SettingsRowsRow
      dataTestId={testId}
      htmlFor={inputId}
      label={
        <SettingsMarkLabel
          mark={
            <IssueTrackerIcon
              providerId={provider.id}
              size="md"
              className="shrink-0"
              aria-hidden
            />
          }
          title={provider.label}
          status={
            tone ? (
              <ProviderStatusDot tone={tone} data-testid={`${testId}-status`} />
            ) : undefined
          }
          subtitle={hint}
        />
      }
      control={
        <>
          <span
            className={`inline-flex shrink-0 ${SETTINGS_CONTROL_WIDTH_CLASS.wide}`}
          >
            <TextInput
              ref={inputRef}
              id={inputId}
              density="settings"
              mono={false}
              aria-label={
                state === 'empty'
                  ? `${provider.label} API key`
                  : `Replace saved ${provider.label} API key`
              }
              type={draftVisible ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={draft}
              onChange={onDraftChange}
              onFocus={onEntryFocus}
              onBlur={onEntryBlur}
              onKeyDown={onKeyDown}
              disabled={!loaded}
              placeholder={placeholder}
              data-testid={`${testId}-token-input`}
            />
          </span>
          <Button
            ref={eyeButtonRef}
            size="compact"
            variant="ghost"
            iconOnly
            aria-label={draftVisible ? 'Hide token' : 'Show token'}
            onFocus={onEntryFocus}
            onBlur={onEntryBlur}
            onClick={onToggleVisible}
          >
            {draftVisible ? (
              <EyeOffIcon size="sm" aria-hidden />
            ) : (
              <EyeIcon size="sm" aria-hidden />
            )}
          </Button>
          {state === 'replacing' ? (
            <>
              <Button
                size="compact"
                variant="ghost"
                disabled={saving}
                data-testid={`${testId}-token-cancel`}
                onClick={onCancel}
              >
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                disabled={saving || !draft.trim()}
                data-testid={`${testId}-token-save`}
                onClick={onSave}
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </>
          ) : state === 'saved' ? (
            <Button
              ref={removeButtonRef}
              size="compact"
              variant="ghost-destructive"
              disabled={saving}
              data-testid={`${testId}-token-remove`}
              onClick={onRemove}
            >
              Remove
            </Button>
          ) : null}
        </>
      }
    >
      {children}
    </SettingsRowsRow>
  );
}

export interface IssueTrackerAgentAccessStarter {
  readonly prompt: string;
  readonly busy: boolean;
  readonly onStart: () => void;
}

export interface IssueTrackerAgentAccessRowViewProps {
  readonly provider: Pick<IssueTrackerProviderDescriptor, 'id'>;
  readonly serverName: string;
  readonly tone: ProviderStatusDotTone | null;
  readonly description: string;
  readonly action: string;
  readonly onOpen: () => void;
  readonly opening?: boolean;
  readonly openFailure?: SettingsRowFailure | null;
  readonly starter?: IssueTrackerAgentAccessStarter;
  readonly loginEnded?: SettingsRowFailure | null;
  readonly failure?: SettingsRowFailure | null;
}

export function IssueTrackerAgentAccessRowView({
  provider,
  serverName,
  tone,
  description,
  action,
  onOpen,
  opening = false,
  openFailure = null,
  starter,
  loginEnded = null,
  failure = null,
}: IssueTrackerAgentAccessRowViewProps): JSX.Element {
  const testId = `settings-${provider.id}-agent-access`;
  const accessFailure = openFailure ?? loginEnded;
  return (
    <>
      <SettingsRowsRow
        dataTestId={testId}
        label={
          <ProviderRowLabel
            name={`${serverName} MCP server`}
            status={
              tone ? (
                <ProviderStatusDot
                  tone={tone}
                  data-testid={`${testId}-status`}
                />
              ) : undefined
            }
          />
        }
        description={
          accessFailure ? (
            <SettingsRowFailureText failure={accessFailure} />
          ) : (
            description
          )
        }
        control={
          <>
            {openFailure ? (
              <SettingsRowFailureActions failure={openFailure} />
            ) : null}
            <Button
              size="compact"
              variant="secondary"
              onClick={onOpen}
              loading={opening}
              loadingSpinnerOnly
              data-testid={`${testId}-open`}
            >
              {openFailure ? TRY_AGAIN_LABEL : action}
            </Button>
          </>
        }
      />
      {starter ? (
        <SettingsRowsRow
          dataTestId={`${testId}-starter`}
          label="Ask an agent"
          description={
            failure ? (
              <SettingsRowFailureText failure={failure} />
            ) : (
              `Start a chat with “${starter.prompt}”.`
            )
          }
          control={
            <>
              {failure ? <SettingsRowFailureActions failure={failure} /> : null}
              <Button
                size="compact"
                variant="primary"
                onClick={starter.onStart}
                loading={starter.busy}
                loadingLabel="Starting chat…"
                data-testid={`${testId}-start`}
              >
                Start chat
              </Button>
            </>
          }
        />
      ) : null}
    </>
  );
}
