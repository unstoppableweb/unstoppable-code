import type { AppAdvisorProjectAgentAccess } from '@canopy/desktop-shared/types';
import {
  isProjectOwnerAllowedAppAdvisorAccess,
  normalizeAppAdvisorProjectAgentAccess,
} from '@canopy/desktop-shared/lib/app-advisor-project-agent-access';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { isBotsExperimentEnabled } from '../bots/gate';
import { logMainProcessWarn } from './main-process-logging';
import {
  resolveProjectSavedOwner,
  type ProjectOwnerTarget,
  type ResolvedProjectOwner,
} from './project-owner';
import { getWorkspaceContextService } from './workspace-context-service';

export const ADVISOR_ACCESS_DISABLED = 'advisor_access_disabled' as const;

export function advisorAccessLabel(): string {
  return `${isBotsExperimentEnabled() ? 'Bots' : ORCHESTRATOR_LABEL} access`;
}

export function advisorAccessDisabledMessage(): string {
  const label = advisorAccessLabel();
  return `${label} is turned off for agents in this project. The user controls this in Settings → Permissions → ${label}.`;
}

export function advisorOwnerUnknownMessage(): string {
  const actions = isBotsExperimentEnabled()
    ? 'Bot actions'
    : `${ORCHESTRATOR_LABEL} bot actions`;
  return `The project owner could not be determined. ${actions} are unavailable until the owner can be verified.`;
}

export function advisorWatcherOwnerUnknownMessage(): string {
  const subject = isBotsExperimentEnabled() ? 'Bot' : ORCHESTRATOR_LABEL;
  return `The project owner could not be confirmed, so ${subject} watcher access is denied for safety.`;
}

let currentAccess: AppAdvisorProjectAgentAccess =
  normalizeAppAdvisorProjectAgentAccess(undefined);
let accessRevision = 0;

export function getAppAdvisorProjectAgentAccessRevision(): number {
  return accessRevision;
}

const accessChangeListeners = new Set<() => void>();

export function setAppAdvisorProjectAgentAccess(value: unknown): void {
  const next = normalizeAppAdvisorProjectAgentAccess(value);
  if (JSON.stringify(next) === JSON.stringify(currentAccess)) return;
  currentAccess = next;
  accessRevision += 1;
  accessChangeListeners.forEach((listener) => {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[app-advisor-access] change listener failed', error);
    }
  });
}

export function onAppAdvisorProjectAgentAccessChange(
  listener: () => void,
): () => void {
  accessChangeListeners.add(listener);
  return () => accessChangeListeners.delete(listener);
}

export type AppAdvisorAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: 'advisor_access_disabled' | 'owner_unknown' };

export async function isCurrentOrganizationMember(
  organizationId: string,
): Promise<boolean> {
  try {
    const service = getWorkspaceContextService();
    await service.initialize();
    await service.whenIdle();
    const id = organizationId.toLowerCase();
    return service
      .getState()
      .organizations.some(
        (organization) => organization.id.toLowerCase() === id,
      );
  } catch (error) {
    logMainProcessWarn(
      '[app-advisor-access] organization membership could not be read; denying access',
      error,
    );
    return false;
  }
}

export async function decideAppAdvisorAccessForCaller(
  caller: ProjectOwnerTarget,
  resolvedCallerOwner?: ResolvedProjectOwner,
): Promise<AppAdvisorAccessDecision> {
  const owner = resolvedCallerOwner ?? (await resolveProjectSavedOwner(caller));
  if (owner.kind === 'none') return { allowed: true };
  if (owner.kind === 'unknown') {
    return { allowed: false, reason: 'owner_unknown' };
  }
  const member =
    owner.kind === 'organization' && currentAccess.mode === 'selected-owners'
      ? await isCurrentOrganizationMember(owner.organizationId)
      : undefined;
  const access = currentAccess;
  if (!isProjectOwnerAllowedAppAdvisorAccess(access, owner)) {
    return { allowed: false, reason: 'advisor_access_disabled' };
  }
  if (
    access.mode === 'selected-owners' &&
    owner.kind === 'organization' &&
    !(member ?? (await isCurrentOrganizationMember(owner.organizationId)))
  ) {
    return { allowed: false, reason: 'advisor_access_disabled' };
  }
  return { allowed: true };
}
