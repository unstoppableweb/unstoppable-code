'use client';

import {
  useActionState,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import {
  Stack,
  AgentAccessEditor,
  Button,
  Checkbox,
  McpServerLogo,
  Notice,
  Radio,
  SettingsRowsRow,
  SettingsSelect,
  TextInput,
  type SettingsSelectOption,
  Surface,
} from '@canopy/ui-shared/components';
import { EXTERNAL_AGENT_LABEL_MAX_LENGTH } from '@canopy/protocol/external-agents';
import {
  FactRow,
  HostAccessChoices,
  TextContentCompatibilityChoice,
} from '@canopy/ui-app/external-agents/external-agents-parts';
import {
  cloudProductName,
  TEXT_CONTENT_COMPATIBILITY_COPY,
} from '@canopy/ui-app/external-agents/display';
import {
  organizationChoiceUnavailable,
  type AccessModelSource,
} from '@canopy/ui-app/external-agents/access-model';
import { SettingsCard } from '@/components/settings/settings-card';
import { approveConsent, cancelConsent } from './actions';
import {
  applyPreset,
  buildConsentDecision,
  consentAccessState,
  countEnabledTools,
  countTools,
  hostsMissing,
  initialConsentFormState,
  setDeviceChoice,
  setDeviceSelected,
  setGroupLevel,
  setDestructive,
  setManagedHost,
  setToolEnabled,
  showsHosts,
  showsOrganizations,
  toEditorGroups,
  type ConsentFormState,
} from './consent-model';
import { ConsentActionFeedback } from './consent-states';
import {
  CONSENT_SERVER_COPY,
  type ConsentActionState,
  type ConsentGroupId,
  type ConsentViewModel,
} from './consent-types';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

const IDLE_ACTION_STATE: ConsentActionState = { status: 'idle' };

const subscribeToNothing = (): (() => void) => () => {};

function usePageReady(): boolean {
  return useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
}

const ACCESS_ENDS_OPTIONS: readonly SettingsSelectOption[] = [
  { value: 'never', label: 'When I remove it' },
  { value: '7', label: 'In 7 days' },
  { value: '30', label: 'In 30 days' },
  { value: '90', label: 'In 90 days' },
  { value: '365', label: 'In 365 days' },
];

function ChoiceRow({
  id,
  label,
  description,
  checked,
  onChange,
  kind,
  name,
  disabled = false,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: () => void;
  kind: 'radio' | 'checkbox';
  name?: string;
  disabled?: boolean;
}): JSX.Element {
  const input =
    kind === 'radio' ? (
      <Radio
        id={id}
        name={name}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
      />
    ) : (
      <Checkbox
        id={id}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
      />
    );

  return (
    <div className="py-3">
      <SettingsRowsRow
        label={label}
        description={description}
        htmlFor={id}
        control={input}
      />
    </div>
  );
}

function isConsentGroupId(
  value: string,
  vm: ConsentViewModel,
): value is ConsentGroupId {
  return vm.groups.some((group) => group.id === value);
}

function AccessFacts({ vm }: { vm: ConsentViewModel }): JSX.Element {
  return (
    <Surface variant="subtle">
      <div className="divide-y px-4 *:py-2.5">
        <FactRow label="Agent">
          {vm.client.name}, {vm.client.verified ? 'verified' : 'unverified'}
        </FactRow>
        {vm.client.from === null ? null : (
          <FactRow label="From">
            <span className="font-mono">{vm.client.from}</span>
          </FactRow>
        )}
        <FactRow
          label="Returns to"
          description={
            vm.client.loopback ? (
              <span data-testid="consent-loopback-note">
                An address on this computer. Any app running on it could receive
                the result.
              </span>
            ) : undefined
          }
        >
          <span className="font-mono">{vm.client.returnsTo}</span>
        </FactRow>
        <FactRow label="Signed in as">{vm.signedInAs}</FactRow>
      </div>
    </Surface>
  );
}

export function ConsentForm({ vm }: { vm: ConsentViewModel }): JSX.Element {
  const ready = usePageReady();

  return (
    <fieldset disabled={!ready} aria-busy={!ready} className="contents">
      <ConsentFormFields vm={vm} />
    </fieldset>
  );
}

function ConsentFormFields({ vm }: { vm: ConsentViewModel }): JSX.Element {
  const [formState, setFormState] = useState<ConsentFormState>(() =>
    initialConsentFormState(vm),
  );
  const [label, setLabel] = useState('');
  const [initialOrganizationIds] = useState(
    () => initialConsentFormState(vm).organizations.organizationIds,
  );
  const [approveState, approveAction, approvePending] = useActionState(
    approveConsent,
    IDLE_ACTION_STATE,
  );
  const [cancelState, cancelAction, cancelPending] = useActionState(
    cancelConsent,
    IDLE_ACTION_STATE,
  );
  const accessSource: AccessModelSource = {
    server: vm.server,
    groups: vm.groups,
    initialLevels: vm.initial.levels,
  };

  const decision = buildConsentDecision(vm, formState);
  const enabledTools = countEnabledTools(vm, formState);
  const overLimit = enabledTools > vm.maxTools;
  const noHost = hostsMissing(vm, formState);
  const actionState =
    approveState.status === 'idle' ? cancelState : approveState;
  const pending = approvePending || cancelPending;
  const editorGroups = toEditorGroups(vm, formState);
  const spendsCredits = editorGroups.some((group) =>
    group.tools.some(
      (tool) => tool.enabled && tool.markers.includes('spendsCredits'),
    ),
  );

  const setOrganizationMode = (mode: 'all' | 'selected'): void => {
    setFormState((current) => ({
      ...current,
      organizations: { ...current.organizations, mode },
    }));
  };

  const setOrganizationEnabled = (
    organizationId: string,
    enabled: boolean,
  ): void => {
    setFormState((current) => {
      const organizationIds = current.organizations.organizationIds.filter(
        (candidate) => candidate !== organizationId,
      );
      return {
        ...current,
        organizations: {
          ...current.organizations,
          organizationIds: enabled
            ? [...organizationIds, organizationId]
            : organizationIds,
        },
      };
    });
  };

  const serverCopy = CONSENT_SERVER_COPY[vm.server];

  return (
    <form
      action={approveAction}
      data-testid="consent-page"
      className="mx-auto flex w-full max-w-176 flex-col gap-6 pb-12 pt-8"
      aria-busy={pending}
    >
      <input type="hidden" name="snapshot" value={vm.snapshot} />
      <input type="hidden" name="decision" value={JSON.stringify(decision)} />

      <header className="flex items-start gap-4">
        <McpServerLogo
          name={vm.client.name}
          size={48}
          fallback="monogram"
          shape="squircle"
        />
        <Stack gap="tight" className="min-w-0">
          <Heading level={1} variant="page">
            {`Connect ${vm.client.name} to ${serverCopy.title}?`}
          </Heading>
          <p className="text-s text-pretty fg-secondary">
            {`${serverCopy.line} For your ${vm.productName} account, ${vm.client.name} can do only what you allow here. Change or remove its access at any time in External agents.`}
          </p>
        </Stack>
      </header>

      {!vm.client.verified ? (
        <Notice
          intent="attention"
          title="Unverified agent."
          data-testid="consent-unverified-notice"
        >
          Anyone can register an agent under this name. Continue only if you
          started this from an app you trust.
        </Notice>
      ) : null}

      <SettingsCard title="Who is asking">
        <AccessFacts vm={vm} />
        <div className="pt-3">
          <SettingsRowsRow
            label="Your name for it"
            description={`Optional. Shows as “Your name (${vm.client.name})” in External agents.`}
            htmlFor="consent-label"
            control={
              <div className="w-52 shrink-0">
                <TextInput
                  id="consent-label"
                  name="label"
                  density="settings"
                  maxLength={EXTERNAL_AGENT_LABEL_MAX_LENGTH}
                  autoComplete="off"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  disabled={pending}
                  data-testid="consent-label"
                />
              </div>
            }
          />
        </div>
      </SettingsCard>

      <SettingsCard
        title="Access"
        subtitle="Write includes read. An agent can never change billing, manage login, or create keys."
      >
        <AgentAccessEditor
          preset={formState.preset}
          onPresetChange={(preset) =>
            setFormState((current) => applyPreset(current, vm, preset))
          }
          groups={editorGroups}
          onLevelChange={(groupId, level) => {
            if (!isConsentGroupId(groupId, vm)) return;
            setFormState((current) =>
              setGroupLevel(current, vm, groupId, level),
            );
          }}
          onDestructiveChange={(groupId, enabled) => {
            setFormState((current) =>
              setDestructive(current, vm, groupId, enabled),
            );
          }}
          onToolChange={(groupId, toolName, enabled) => {
            const group = vm.groups.find(
              (candidate) => candidate.id === groupId,
            );
            const tool = group?.tools.find(
              (candidate) => candidate.name === toolName,
            );
            if (tool !== undefined) {
              setFormState((current) => setToolEnabled(current, tool, enabled));
            }
          }}
          toolCount={{
            enabled: enabledTools,
            total: countTools(vm),
            max: vm.maxTools,
          }}
        />
      </SettingsCard>

      {showsOrganizations(vm, formState) ? (
        <SettingsCard
          title="Organizations"
          subtitle="The agent can reach organization data only in the ones you choose."
          testId="consent-organizations"
        >
          <Surface variant="subtle">
            <div className="divide-y px-4">
              <ChoiceRow
                id="consent-organizations-all"
                label="All my organizations"
                description="Includes organizations you join later."
                checked={formState.organizations.mode === 'all'}
                onChange={() => setOrganizationMode('all')}
                kind="radio"
                name="consent-organization-scope"
              />
              <ChoiceRow
                id="consent-organizations-selected"
                label="Choose organizations"
                description="Choose which organizations this agent can reach."
                checked={formState.organizations.mode === 'selected'}
                onChange={() => setOrganizationMode('selected')}
                kind="radio"
                name="consent-organization-scope"
              />
              {formState.organizations.mode === 'selected'
                ? vm.organizations.map((organization) => {
                    const selected =
                      formState.organizations.organizationIds.includes(
                        organization.id,
                      );
                    const unavailable = organizationChoiceUnavailable(
                      organization,
                      {
                        selected,
                        initiallySelected: initialOrganizationIds.includes(
                          organization.id,
                        ),
                      },
                    );

                    return (
                      <ChoiceRow
                        key={organization.id}
                        id={`consent-organization-${organization.id}`}
                        label={organization.name}
                        description={
                          organization.unavailableReason ??
                          organization.roleLine
                        }
                        checked={selected}
                        onChange={() =>
                          setOrganizationEnabled(organization.id, !selected)
                        }
                        kind="checkbox"
                        disabled={unavailable}
                      />
                    );
                  })
                : null}
            </div>
          </Surface>
        </SettingsCard>
      ) : null}

      {showsHosts(vm, formState) ? (
        <SettingsCard
          title="Hosts"
          subtitle="The agent can reach only the hosts you choose."
          testId="consent-hosts"
        >
          <HostAccessChoices
            idPrefix="consent"
            source={accessSource}
            draft={consentAccessState(formState)}
            remoteControlEnabled={vm.remoteControlEnabled}
            cloudName={cloudProductName(vm.productName)}
            desktops={vm.desktops}
            onManagedChange={(managed) =>
              setFormState((current) => setManagedHost(current, managed))
            }
            onDeviceChoiceChange={(choice) =>
              setFormState((current) => setDeviceChoice(current, choice))
            }
            onDeviceChange={(remoteId, selected) =>
              setFormState((current) =>
                setDeviceSelected(current, remoteId, selected),
              )
            }
          />
        </SettingsCard>
      ) : null}

      {spendsCredits ? (
        <SettingsCard
          title="Spending"
          subtitle="Some enabled tools spend AI credits. The tools are marked above."
        />
      ) : null}

      <SettingsCard title="Duration" testId="consent-duration">
        <SettingsRowsRow
          label="Access ends"
          htmlFor="consent-access-ends"
          control={
            <SettingsSelect
              id="consent-access-ends"
              options={ACCESS_ENDS_OPTIONS}
              value={
                formState.durationDays === null
                  ? 'never'
                  : String(formState.durationDays)
              }
              onValueChange={(value) => {
                setFormState((current) => ({
                  ...current,
                  durationDays: value === 'never' ? null : Number(value),
                }));
              }}
            />
          }
        />
      </SettingsCard>

      <SettingsCard
        title={TEXT_CONTENT_COMPATIBILITY_COPY.title}
        testId="consent-compatibility"
      >
        <TextContentCompatibilityChoice
          idPrefix="consent"
          checked={formState.textContentCompatibility}
          onChange={(textContentCompatibility) =>
            setFormState((current) => ({
              ...current,
              textContentCompatibility,
            }))
          }
        />
      </SettingsCard>

      <ConsentActionFeedback
        state={actionState}
        overLimit={overLimit}
        maxTools={vm.maxTools}
      />

      <footer className="flex items-center justify-end gap-2">
        <Button
          type="submit"
          formAction={cancelAction}
          variant="secondary"
          size="compact"
          data-testid="consent-cancel"
          disabled={pending}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant="secondary"
          size="compact"
          data-testid="consent-connect"
          disabled={pending || overLimit || noHost}
        >
          {`Connect ${vm.client.name}`}
        </Button>
      </footer>
    </form>
  );
}
