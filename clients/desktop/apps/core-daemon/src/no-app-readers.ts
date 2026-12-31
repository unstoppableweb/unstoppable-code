import { createHmac } from 'node:crypto';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import {
  cloudAccountExecutionUnknownReason,
  evaluateCloudModelPolicy,
} from '@canopy/core-runtime/node/cloud-account/availability';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/authority';
import {
  cloudAccountRouteIdentity,
  isGuestCloudAccount,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/record';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseOrgGatewayModelId } from '@canopy/protocol/model-gateway/owner-model';
import {
  requiresGateway,
  type DaemonGatewayRequirementDeps,
} from './agent-gateway-requirement';
import { isNativeClaudeModel } from './agent-host-worker';
import { claudeLoginProblemOf } from './agent-self-custody-claude';
import type { DaemonClaudeLoginProblem } from './agent-self-custody-refusal';
import {
  governedModelIdOf,
  type DaemonConnectorReadDecisionDeps,
} from './connector-read-helper-policy';
import {
  noAppRefusal,
  type NoAppReaders,
  type NoAppRefusal,
  type NoAppRefusalCode,
  type NoAppWork,
} from './no-app-answers';
import {
  createNoAppCapabilitiesReader,
  createNoAppShellReader,
  type NoAppCapabilityDeps,
  type NoAppShellDeps,
} from './no-app-setup';
import { isOllamaModel } from './preference-model-facts';

const SIGN_IN_REFUSALS: Readonly<
  Record<DaemonClaudeLoginProblem, NoAppRefusalCode>
> = {
  signed_out: 'sign_in_missing',
  unsupported: 'sign_in_only_in_app',
  unchecked: 'sign_in_unreadable',
};

export interface NoAppReaderDeps
  extends DaemonGatewayRequirementDeps, NoAppShellDeps, NoAppCapabilityDeps {
  readonly cloudAccount: DaemonConnectorReadDecisionDeps['cloudAccount'];
  readonly workOwnership: WorkOwnershipReader;
  readonly digestKey: () => Promise<Buffer>;
  readonly claudeSignIn?: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
}

type OkRead = Extract<CloudAccountAuthorityRead, { readonly kind: 'ok' }>;

type Account =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'account';
      readonly read: OkRead;
      readonly record: CloudAccountRecord;
    };

export function createNoAppReaders(deps: NoAppReaderDeps): NoAppReaders {
  const readAccount = async (
    owner: WorkOwner,
  ): Promise<Account | NoAppRefusal> => {
    const read = await deps.cloudAccount()?.read({ settleMutations: true });
    if (read?.kind === 'inactive') return { kind: 'none' };
    if (read?.kind !== 'ok') return noAppRefusal('account_unreadable');
    const { record } = read;
    if (record === null) return { kind: 'none' };
    const unknown = cloudAccountExecutionUnknownReason(read, owner);
    if (unknown === 'owner-unknown') return noAppRefusal('owner_unknown');
    return unknown !== null ||
      isGuestCloudAccount(record) ||
      read.credentialRefused === true ||
      read.policyUnavailable === true
      ? noAppRefusal('account_unreadable')
      : { kind: 'account', read, record };
  };

  const digest = async (
    kind: string,
    facts: readonly string[],
  ): Promise<string> =>
    createHmac('sha256', await deps.digestKey())
      .update(JSON.stringify([kind, ...facts]))
      .digest('hex');

  return {
    async currentOwner({ owner, project }) {
      if (project) {
        const recorded = await deps.workOwnership(project.projectId);
        if (recorded.kind !== 'unknown') return recorded;
        return noAppRefusal(
          recorded.unreadable ? 'owner_unreadable' : 'owner_unknown',
        );
      }
      if (owner.kind === 'personal') return owner;
      const account = await readAccount(owner);
      if (account.kind === 'refused') return account;
      return account.kind === 'none' ? noAppRefusal('owner_unknown') : owner;
    },

    async accountDigest() {
      const account = await readAccount({ kind: 'personal' });
      if (account.kind === 'refused') return account;
      return account.kind === 'none'
        ? null
        : digest('account', [cloudAccountRouteIdentity(account.record)]);
    },

    async payer(work, signal) {
      if (isOllamaModel(work.model)) return { kind: 'nobody' };
      if (
        work.agent !== 'claude' ||
        work.owner.kind !== 'personal' ||
        !deps.claudeSignIn
      )
        return noAppRefusal('sign_in_only_in_app');
      let identity: string | undefined;
      try {
        identity = await deps.claudeSignIn(work, signal);
      } catch (error) {
        const problem = claudeLoginProblemOf(error);
        if (problem === undefined) throw error;
        return noAppRefusal(SIGN_IN_REFUSALS[problem]);
      }
      return identity === undefined
        ? noAppRefusal('sign_in_missing')
        : {
            kind: 'service',
            route: 'native',
            identityDigest: await digest('payer', [work.agent, identity]),
          };
    },

    async modelPolicy({ owner, model }) {
      if (owner.kind === 'personal') return { kind: 'absent' };
      const account = await readAccount(owner);
      if (account.kind === 'refused') return account;
      if (account.kind === 'none')
        return noAppRefusal('model_policy_unreadable');
      const organizationId = owner.organizationId.trim().toLowerCase();
      const governs = account.record.enforcedSettings.some(
        (setting) =>
          setting.organizationId.trim().toLowerCase() === organizationId &&
          setting.policies.some((policy) => policy.kind === 'model-policy'),
      );
      if (!governs) return { kind: 'absent' };
      const settings = { organizationId, model };
      if (isOllamaModel(model)) return { kind: 'settings', settings };
      const governedModelId = governedModelIdOf(model);
      if (!governedModelId.includes('/'))
        return noAppRefusal('model_policy_unreadable');
      const answer = evaluateCloudModelPolicy({
        read: account.read,
        owner,
        scope: 'owner',
        governedModelId,
      });
      switch (answer.kind) {
        case 'allowed':
          return { kind: 'settings', settings };
        case 'blocked':
          return noAppRefusal('model_policy_blocked');
        case 'unknown':
          return noAppRefusal('model_policy_unreadable');
      }
    },

    async gateway({ owner, agent, model }) {
      const account = await readAccount(owner);
      if (account.kind === 'refused') return noAppRefusal('gateway_unreadable');
      if (parseOrgGatewayModelId(model))
        return noAppRefusal('gateway_required');
      if (
        agent === 'claude' &&
        !isOllamaModel(model) &&
        !isNativeClaudeModel(model)
      )
        return noAppRefusal('gateway_unreadable');
      const required = await requiresGateway(deps, {
        owner,
        record: account.kind === 'none' ? null : account.record,
      });
      if (required === 'unread') return noAppRefusal('gateway_unreadable');
      return required ? noAppRefusal('gateway_required') : { kind: 'absent' };
    },

    shell: createNoAppShellReader(deps),
    capabilities: createNoAppCapabilitiesReader(deps),
  };
}
