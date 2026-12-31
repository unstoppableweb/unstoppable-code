import { withPersonalProjectPreviewDeadline } from './personal-project-preview';
import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';
import type {
  PersonalProject,
  PersonalOrganizationPromotionOutcome,
  UpgradePersonalOrganizationRequest,
  UpgradePersonalOrganizationResult,
  SendOrganizationInviteRequest,
  OrganizationInviteResult,
  OrganizationInviteStatus,
} from '@canopy/protocol/organizations';

export interface UpgradeIdentity {
  accountId: string;
  epoch: number;
  credentials: CanopyCloudCredentialContext;
}

export interface PersonalOrganizationUpgradeDeps {
  onPromotion?(this: void, result: UpgradePersonalOrganizationResult): void;
  onInvite?(this: void, result: OrganizationInviteResult): void;
  identity(this: void): Promise<UpgradeIdentity>;
  previewProjects(this: void, signal?: AbortSignal): Promise<PersonalProject[]>;
  promote(
    this: void,
    request: UpgradePersonalOrganizationRequest,
    identity: UpgradeIdentity,
  ): Promise<UpgradePersonalOrganizationResult>;
  suppress(this: void, organizationId: string): Promise<void>;
  refreshAccount(
    this: void,
    identity: UpgradeIdentity,
  ): Promise<UpgradeIdentity>;
  switchContext(this: void, organizationId: string): Promise<void>;
  invite(
    this: void,
    organizationId: string,
    request: SendOrganizationInviteRequest,
    identity: UpgradeIdentity,
  ): Promise<OrganizationInviteResult>;
  inviteStatus(
    this: void,
    organizationId: string,
    email: string,
    identity: UpgradeIdentity,
  ): Promise<OrganizationInviteStatus>;
}

export interface PersonalOrganizationUpgradeService {
  inviteStatus(
    this: void,
    organizationId: string,
    email: string,
  ): Promise<OrganizationInviteStatus>;
  list(
    this: void,
    signal?: AbortSignal,
    bounded?: boolean,
  ): Promise<{ projects: PersonalProject[] }>;
  promote(
    this: void,
    request: UpgradePersonalOrganizationRequest,
  ): Promise<PersonalOrganizationPromotionOutcome>;
  invite(
    this: void,
    organizationId: string,
    request: SendOrganizationInviteRequest,
  ): Promise<OrganizationInviteResult>;
}

export function createPersonalOrganizationUpgradeService(
  deps: PersonalOrganizationUpgradeDeps,
): PersonalOrganizationUpgradeService {
  async function guard(identity: UpgradeIdentity): Promise<void> {
    const current = await deps.identity();
    if (
      current.accountId !== identity.accountId ||
      current.epoch !== identity.epoch
    )
      throw new Error('account-changed');
  }

  return {
    async list(
      signal?: AbortSignal,
      bounded = true,
    ): Promise<{ projects: PersonalProject[] }> {
      const discover = async (
        active?: AbortSignal,
      ): Promise<{ projects: PersonalProject[] }> => {
        active?.throwIfAborted();
        const identity = await deps.identity();
        active?.throwIfAborted();
        const projects = await deps.previewProjects(active);
        active?.throwIfAborted();
        await guard(identity);
        active?.throwIfAborted();
        return { projects };
      };
      // The original inline Portal request retains its broker window.
      return bounded || signal
        ? withPersonalProjectPreviewDeadline(discover, signal)
        : discover();
    },
    async promote(
      request: UpgradePersonalOrganizationRequest,
    ): Promise<PersonalOrganizationPromotionOutcome> {
      let identity = await deps.identity();
      await guard(identity);
      const promotion = await deps.promote(request, identity);
      try {
        deps.onPromotion?.(promotion);
      } catch {
        /* Confirmed creation survives observers. */
      }
      const warnings: PersonalOrganizationPromotionOutcome['warnings'] = [];
      let contextSwitched = false;
      try {
        await deps.suppress(promotion.organizationId);
      } catch {
        warnings.push('local-suppression-failed');
      }
      try {
        await guard(identity);
        identity = await deps.refreshAccount(identity);
      } catch {
        warnings.push('account-refresh-failed');
      }
      try {
        await guard(identity);
        await deps.switchContext(promotion.organizationId);
        await guard(identity);
        contextSwitched = true;
      } catch {
        warnings.push('context-switch-failed');
      }
      return { promotion, warnings, contextSwitched };
    },
    async invite(
      organizationId: string,
      request: SendOrganizationInviteRequest,
    ): Promise<OrganizationInviteResult> {
      const identity = await deps.identity();
      await guard(identity);
      const result = await deps.invite(organizationId, request, identity);
      try {
        deps.onInvite?.(result);
      } catch {
        /* Confirmed send survives observers. */
      }
      return result;
    },
    async inviteStatus(
      organizationId,
      email,
    ): Promise<OrganizationInviteStatus> {
      const identity = await deps.identity();
      const result = await deps.inviteStatus(organizationId, email, identity);
      await guard(identity);
      return result;
    },
  };
}
