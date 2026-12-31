import type {
  WorkerAgentProviderId,
  WorkerAgentTurnCapabilities,
  WorkerAgentTurnCredentialRoute,
  WorkerAgentTurnShellVariables,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';

export interface NoAppWork {
  readonly owner: WorkOwner;
  readonly project?: {
    readonly projectId: string;
    readonly folder: string;
  };
  readonly runFolder: string;
  readonly agent: WorkerAgentProviderId;
  readonly model: string;
  readonly picks?: ChatTabPluginSelections;
  readonly turnedOff?: PluginSelectionTombstones;
  readonly inheritsProjectDefaults?: boolean;
  readonly mcpVariableNames?: readonly string[];
}

export type NoAppRefusalCode =
  | 'owner_unknown'
  | 'owner_unreadable'
  | 'owner_changed'
  | 'work_changed'
  | 'account_unreadable'
  | 'account_changed'
  | 'payer_changed'
  | 'sign_in_missing'
  | 'sign_in_only_in_app'
  | 'sign_in_unreadable'
  | 'model_policy_blocked'
  | 'model_policy_unreadable'
  | 'gateway_required'
  | 'gateway_unreadable'
  | 'shell_only_in_app'
  | 'shell_unreadable'
  | 'shell_unusable'
  | 'capabilities_unsupported'
  | 'capabilities_unreadable';

export interface NoAppRefusal {
  readonly kind: 'refused';
  readonly code: NoAppRefusalCode;
  readonly reason: string;
}

export type NoAppAnswer<Settings> =
  | { readonly kind: 'settings'; readonly settings: Settings }
  | { readonly kind: 'absent' }
  | NoAppRefusal;

export interface NoAppModelPolicy {
  readonly organizationId: string;
  readonly model: string;
}

export interface NoAppGateway {
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrl: string;
  readonly enforced: boolean;
}

export interface NoAppAnswers {
  readonly modelPolicy: NoAppAnswer<NoAppModelPolicy>;
  readonly gateway: NoAppAnswer<NoAppGateway>;
  readonly shell: NoAppAnswer<WorkerAgentTurnShellVariables>;
  readonly capabilities: NoAppAnswer<
    Omit<WorkerAgentTurnCapabilities, 'unprepared'>
  >;
}

export type NoAppPayer =
  | { readonly kind: 'nobody' }
  | {
      readonly kind: 'service';
      readonly route: WorkerAgentTurnCredentialRoute;
      readonly identityDigest: string;
    };

export interface NoAppDecision {
  readonly version: 1;
  readonly answeredBy: 'service';
  readonly owner: WorkOwner;
  readonly accountDigest: string | null;
  readonly agent: WorkerAgentProviderId;
  readonly model: string;
  readonly payer: NoAppPayer;
  readonly used: {
    readonly modelPolicyOrganizationId?: string;
    readonly gateway?: Pick<NoAppGateway, 'organizationId' | 'gatewayId'>;
    readonly shellVariableNames: readonly string[];
    readonly capabilities: readonly string[];
  };
}

export type NoAppReady = {
  readonly [Name in keyof NoAppAnswers]: Exclude<
    NoAppAnswers[Name],
    NoAppRefusal
  >;
};

export type NoAppOutcome =
  | {
      readonly kind: 'ready';
      readonly answers: NoAppReady;
      readonly decision: NoAppDecision;
    }
  | NoAppRefusal;

export interface NoAppAnswerer {
  shell(
    work: Pick<NoAppWork, 'mcpVariableNames'>,
    signal: AbortSignal,
  ): Promise<NoAppAnswers['shell']>;
  read(work: NoAppWork, signal: AbortSignal): Promise<NoAppAnswers>;
  decide(work: NoAppWork, signal: AbortSignal): Promise<NoAppOutcome>;
  confirm(
    decision: NoAppDecision,
    work: NoAppWork,
    signal: AbortSignal,
  ): Promise<NoAppOutcome>;
}

export interface NoAppReaders {
  readonly currentOwner: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<WorkOwner | NoAppRefusal>;
  readonly accountDigest: (
    signal: AbortSignal,
  ) => Promise<string | null | NoAppRefusal>;
  readonly payer: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<NoAppPayer | NoAppRefusal>;
  readonly modelPolicy: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<NoAppAnswers['modelPolicy']>;
  readonly gateway: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<NoAppAnswers['gateway']>;
  readonly shell: (
    work: Pick<NoAppWork, 'mcpVariableNames'>,
    signal: AbortSignal,
  ) => Promise<NoAppAnswers['shell']>;
  readonly capabilities: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<NoAppAnswers['capabilities']>;
}

export type CreateNoAppAnswerer = (readers: NoAppReaders) => NoAppAnswerer;

const REASONS: Readonly<Record<NoAppRefusalCode, string>> = {
  owner_unknown: 'Nothing on this computer says who owns this work.',
  owner_unreadable: "The record of who owns this work can't be read.",
  owner_changed: 'This work now belongs to someone else.',
  work_changed: 'The agent or model is not the one that was decided on.',
  account_unreadable:
    "The cloud account on this computer can't be read or confirmed.",
  account_changed: 'Another cloud account is now used on this computer.',
  payer_changed: 'Someone else would now pay for this work.',
  sign_in_missing:
    "The agent isn't signed in on this computer. Sign in to it here, then try again.",
  sign_in_only_in_app:
    'The service has no sign-in of its own that it can use for this agent.',
  sign_in_unreadable: "The agent's sign-in can't be checked.",
  model_policy_blocked: "The organization's rules don't allow this model.",
  model_policy_unreadable: "The organization's model rules can't be read.",
  gateway_required:
    "This work must go through an AI gateway, which the service can't use on its own.",
  gateway_unreadable: "The AI gateway settings can't be read.",
  shell_only_in_app:
    "The desktop app has used this service, and only the app knows the person's shell settings.",
  shell_unreadable:
    "The service can't tell whether the desktop app has ever used it.",
  shell_unusable:
    "A shell setting can't be passed on. It is too long or has a character that isn't allowed.",
  capabilities_unsupported:
    "The service can't load every skill, plugin or MCP server chosen for this work.",
  capabilities_unreadable:
    "The skills and plugins chosen for this work can't be read.",
};

export function noAppRefusal(code: NoAppRefusalCode): NoAppRefusal {
  return { kind: 'refused', code, reason: REASONS[code] };
}

export function isNoAppRefusal(value: unknown): value is NoAppRefusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'kind') === 'refused'
  );
}

export function answeredWithoutApp<T>(
  read: () => Promise<T | NoAppRefusal>,
  unreadable: NoAppRefusalCode,
  signal: AbortSignal,
): Promise<T | NoAppRefusal> {
  return new Promise((resolve) => {
    const refuse = (): void => resolve(noAppRefusal(unreadable));
    if (signal.aborted) {
      refuse();
      return;
    }
    signal.addEventListener('abort', refuse, { once: true });
    void Promise.resolve()
      .then(read)
      .then(
        (value) =>
          resolve(isNoAppRefusal(value) ? noAppRefusal(value.code) : value),
        refuse,
      )
      .finally(() => signal.removeEventListener('abort', refuse));
  });
}

const samePayer = (left: NoAppPayer, right: NoAppPayer): boolean =>
  left.kind === 'service' && right.kind === 'service'
    ? left.route === right.route && left.identityDigest === right.identityDigest
    : left.kind === right.kind;

function shellNames({ shell }: NoAppReady): string[] {
  if (shell.kind === 'absent') return [];
  const { variables, forMcpServers } = shell.settings;
  return [
    ...new Set([...Object.keys(variables), ...Object.keys(forMcpServers)]),
  ].sort();
}

function capabilityNames({ capabilities }: NoAppReady): string[] {
  if (capabilities.kind === 'absent') return [];
  const { skills, plugins, mcpServers = [] } = capabilities.settings;
  return [
    ...skills.map(({ name }) => `skill:${name}`),
    ...plugins.map(
      ({ marketplaceId, pluginName }) =>
        `plugin:${marketplaceId}/${pluginName}`,
    ),
    ...mcpServers.map(({ name }) => `mcp:${name}`),
  ].sort();
}

function usedBy(answers: NoAppReady): NoAppDecision['used'] {
  const { modelPolicy, gateway } = answers;
  return {
    ...(modelPolicy.kind === 'settings' && {
      modelPolicyOrganizationId: modelPolicy.settings.organizationId,
    }),
    ...(gateway.kind === 'settings' && {
      gateway: {
        organizationId: gateway.settings.organizationId,
        ...(gateway.settings.gatewayId !== undefined && {
          gatewayId: gateway.settings.gatewayId,
        }),
      },
    }),
    shellVariableNames: shellNames(answers),
    capabilities: capabilityNames(answers),
  };
}

export const createNoAppAnswerer: CreateNoAppAnswerer = (readers) => {
  const readShell: NoAppAnswerer['shell'] = (work, signal) =>
    answeredWithoutApp(
      async () => {
        const answer = await readers.shell(work, signal);
        return answer.kind === 'settings' && answer.settings.unusable.length > 0
          ? noAppRefusal('shell_unusable')
          : answer;
      },
      'shell_unreadable',
      signal,
    );
  const read: NoAppAnswerer['read'] = async (work, signal) => {
    const [modelPolicy, gateway, shell, capabilities] = await Promise.all([
      answeredWithoutApp(
        () => readers.modelPolicy(work, signal),
        'model_policy_unreadable',
        signal,
      ),
      answeredWithoutApp(
        () => readers.gateway(work, signal),
        'gateway_unreadable',
        signal,
      ),
      readShell(work, signal),
      answeredWithoutApp(
        () => readers.capabilities(work, signal),
        'capabilities_unreadable',
        signal,
      ),
    ]);
    return { modelPolicy, gateway, shell, capabilities };
  };

  const whoseNow = async (
    work: NoAppWork,
    signal: AbortSignal,
  ): Promise<{ readonly accountDigest: string | null } | NoAppRefusal> => {
    const owner = await answeredWithoutApp(
      () => readers.currentOwner(work, signal),
      'owner_unreadable',
      signal,
    );
    if (isNoAppRefusal(owner)) return owner;
    if (!isSameWorkspaceContext(owner, work.owner))
      return noAppRefusal('owner_changed');
    const accountDigest = await answeredWithoutApp(
      () => readers.accountDigest(signal),
      'account_unreadable',
      signal,
    );
    return isNoAppRefusal(accountDigest) ? accountDigest : { accountDigest };
  };

  const decide: NoAppAnswerer['decide'] = async (work, signal) => {
    const before = await whoseNow(work, signal);
    if (isNoAppRefusal(before)) return before;
    const { modelPolicy, gateway, shell, capabilities } = await read(
      work,
      signal,
    );
    if (modelPolicy.kind === 'refused') return modelPolicy;
    if (gateway.kind === 'refused') return gateway;
    if (shell.kind === 'refused') return shell;
    if (capabilities.kind === 'refused') return capabilities;
    const payer = await answeredWithoutApp(
      () => readers.payer(work, signal),
      'sign_in_unreadable',
      signal,
    );
    if (payer.kind === 'refused') return payer;
    const after = await whoseNow(work, signal);
    if (isNoAppRefusal(after)) return after;
    if (after.accountDigest !== before.accountDigest)
      return noAppRefusal('account_changed');
    const answers = { modelPolicy, gateway, shell, capabilities };
    return {
      kind: 'ready',
      answers,
      decision: {
        version: 1,
        answeredBy: 'service',
        owner: work.owner,
        accountDigest: after.accountDigest,
        agent: work.agent,
        model: work.model,
        payer,
        used: usedBy(answers),
      },
    };
  };

  return {
    shell: readShell,
    read,
    decide,
    async confirm(decision, work, signal) {
      if (decision.agent !== work.agent || decision.model !== work.model)
        return noAppRefusal('work_changed');
      if (!isSameWorkspaceContext(decision.owner, work.owner))
        return noAppRefusal('owner_changed');
      const now = await decide(work, signal);
      if (now.kind === 'refused') return now;
      if (now.decision.accountDigest !== decision.accountDigest)
        return noAppRefusal('account_changed');
      return samePayer(now.decision.payer, decision.payer)
        ? now
        : noAppRefusal('payer_changed');
    },
  };
};
