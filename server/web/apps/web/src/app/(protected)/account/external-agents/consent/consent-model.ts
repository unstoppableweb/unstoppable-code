import type { ExternalAgentAccessDecision } from '@canopy/protocol/external-agents';
import {
  accessHostsMissing,
  applyAccessPreset,
  buildAccess,
  countAccessTools,
  countEnabledAccessTools,
  initialAccessHostsState,
  setAccessDestructive,
  setAccessDeviceChoice,
  setAccessDeviceSelected,
  setAccessGroupLevel,
  setAccessManagedHost,
  setAccessToolEnabled,
  showsAccessHosts,
  showsAccessOrganizations,
  toAccessEditorGroups,
  type AccessDeviceChoice,
  type AccessFormState,
  type AccessModelSource,
} from '@canopy/ui-app/external-agents/access-model';
import type { AgentAccessGroupRow } from '@canopy/ui-shared/components';
import type {
  ConsentGroupId,
  ConsentLevel,
  ConsentToolView,
  ConsentViewModel,
} from './consent-types';

export type ConsentFormState = {
  preset: 'read' | 'write' | 'custom';
  levels: Partial<Record<ConsentGroupId, ConsentLevel>>;
  destructiveGroups: ConsentGroupId[];
  disabledTools: string[];
  enabledDefaultOff: string[];
  organizations: { mode: 'all' | 'selected'; organizationIds: string[] };
  hosts: {
    managed: boolean;
    devices: AccessDeviceChoice;
    remoteIds: string[];
    exposeNames: boolean;
  };
  durationDays: number | null;
  textContentCompatibility: boolean;
};

export type ConsentDecisionPayload = ExternalAgentAccessDecision;

function accessSource(vm: ConsentViewModel): AccessModelSource {
  return {
    server: vm.server,
    groups: vm.groups,
    initialLevels: vm.initial.levels,
  };
}

function accessState(state: ConsentFormState): AccessFormState {
  return {
    preset: state.preset,
    levels: state.levels,
    destructiveGroups: state.destructiveGroups,
    disabledTools: state.disabledTools,
    enabledDefaultOff: state.enabledDefaultOff,
    organizations: state.organizations,
    hosts: state.hosts,
  };
}

function consentState(
  state: AccessFormState,
  previous: ConsentFormState,
): ConsentFormState {
  return {
    preset: state.preset,
    levels: { ...state.levels },
    destructiveGroups: [...state.destructiveGroups],
    disabledTools: [...state.disabledTools],
    enabledDefaultOff: [...state.enabledDefaultOff],
    organizations: {
      mode: state.organizations.mode,
      organizationIds: [...state.organizations.organizationIds],
    },
    hosts: {
      managed: state.hosts.managed,
      devices: state.hosts.devices,
      remoteIds: [...state.hosts.remoteIds],
      exposeNames: state.hosts.exposeNames,
    },
    durationDays: previous.durationDays,
    textContentCompatibility: previous.textContentCompatibility,
  };
}

export function initialConsentFormState(
  vm: ConsentViewModel,
): ConsentFormState {
  const personalOrganization = vm.organizations.find(
    (organization) => organization.personal,
  );

  return {
    preset: vm.initial.preset,
    levels: { ...vm.initial.levels },
    destructiveGroups: [],
    disabledTools: [],
    enabledDefaultOff: [],
    organizations: {
      mode: 'selected',
      organizationIds:
        personalOrganization === undefined ? [] : [personalOrganization.id],
    },
    hosts: {
      ...initialAccessHostsState(),
      remoteIds: [],
    },
    durationDays: null,
    textContentCompatibility: vm.initial.textContentCompatibility,
  };
}

export function applyPreset(
  state: ConsentFormState,
  vm: ConsentViewModel,
  preset: 'read' | 'write' | 'custom',
): ConsentFormState {
  if (preset === 'custom') return state;

  return consentState(
    applyAccessPreset(accessState(state), accessSource(vm), vm.presets, preset),
    state,
  );
}

export function setGroupLevel(
  state: ConsentFormState,
  vm: ConsentViewModel,
  groupId: ConsentGroupId,
  level: ConsentLevel,
): ConsentFormState {
  if (!vm.groups.some((group) => group.id === groupId)) return state;

  return consentState(
    setAccessGroupLevel(accessState(state), accessSource(vm), groupId, level),
    state,
  );
}

export function setToolEnabled(
  state: ConsentFormState,
  tool: ConsentToolView,
  enabled: boolean,
): ConsentFormState {
  return consentState(
    setAccessToolEnabled(accessState(state), tool, enabled),
    state,
  );
}

export function setDestructive(
  state: ConsentFormState,
  vm: ConsentViewModel,
  groupId: string,
  enabled: boolean,
): ConsentFormState {
  return consentState(
    setAccessDestructive(
      accessState(state),
      accessSource(vm),
      groupId,
      enabled,
    ),
    state,
  );
}

export function setManagedHost(
  state: ConsentFormState,
  managed: boolean,
): ConsentFormState {
  return consentState(setAccessManagedHost(accessState(state), managed), state);
}

export function setDeviceChoice(
  state: ConsentFormState,
  choice: AccessDeviceChoice,
): ConsentFormState {
  return consentState(setAccessDeviceChoice(accessState(state), choice), state);
}

export function setDeviceSelected(
  state: ConsentFormState,
  remoteId: string,
  selected: boolean,
): ConsentFormState {
  return consentState(
    setAccessDeviceSelected(accessState(state), remoteId, selected),
    state,
  );
}

export function countTools(vm: ConsentViewModel): number {
  return countAccessTools(accessSource(vm));
}

export function countEnabledTools(
  vm: ConsentViewModel,
  state: ConsentFormState,
): number {
  return countEnabledAccessTools(accessSource(vm), accessState(state));
}

export function toEditorGroups(
  vm: ConsentViewModel,
  state: ConsentFormState,
): AgentAccessGroupRow[] {
  return toAccessEditorGroups(accessSource(vm), accessState(state), {
    verified: vm.client.verified,
  });
}

export function buildConsentDecision(
  vm: ConsentViewModel,
  state: ConsentFormState,
): ConsentDecisionPayload {
  return {
    ...buildAccess(accessSource(vm), accessState(state)),
    durationDays: state.durationDays,
    textContentCompatibility: state.textContentCompatibility,
  };
}

export function showsOrganizations(
  vm: ConsentViewModel,
  state: ConsentFormState,
): boolean {
  return showsAccessOrganizations(accessSource(vm), accessState(state));
}

/** The Hosts section shows: Tasks access is Read or Write (Tasks server). */
export function showsHosts(
  vm: ConsentViewModel,
  state: ConsentFormState,
): boolean {
  return showsAccessHosts(accessSource(vm), accessState(state));
}

/** Connecting is blocked: Cloud agents off and no devices. */
export function hostsMissing(
  vm: ConsentViewModel,
  state: ConsentFormState,
): boolean {
  return accessHostsMissing(accessSource(vm), accessState(state));
}

/** The shared access model's view of the consent form, for shared UI. */
export function consentAccessState(state: ConsentFormState): AccessFormState {
  return accessState(state);
}
