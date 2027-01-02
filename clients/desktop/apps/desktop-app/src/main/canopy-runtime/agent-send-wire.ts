import {
  CoreChatMessageSendAgentSendSchema,
  type CoreChatAutomationGrants,
} from '@canopy/protocol/canopy-core';

interface AgentSendFacts {
  readonly agentSent?: unknown;
  readonly agentSenderProvenance?: unknown;
  readonly hiddenContext?: unknown;
  readonly automationDispatch?: unknown;
  readonly turnOverride?: unknown;
  readonly agentSendSetup?: unknown;
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const NAME_MAX = 512;

const shownName = (name: unknown): unknown =>
  typeof name === 'string' ? name.slice(0, NAME_MAX) : name;

const GRANTS = [
  'packageOverlay',
  'sharedConnectionWrites',
  'artifactRepublishAutomationId',
] as const satisfies readonly (keyof CoreChatAutomationGrants)[];

function automationOnWire({
  automationDispatch: dispatch,
  turnOverride,
}: AgentSendFacts): object | undefined {
  if (dispatch === undefined) return undefined;
  const picks = field(turnOverride, 'pluginSelections');
  const optional = Object.fromEntries(
    ['scheduleId', 'executionContext', 'initiated', ...GRANTS].flatMap(
      (name) => {
        const value = field(dispatch, name);
        return value === undefined ? [] : [[name, value] as const];
      },
    ),
  );
  return {
    version: field(dispatch, 'version'),
    automationName: shownName(field(dispatch, 'automationName')),
    presentation: field(dispatch, 'presentation'),
    ...optional,
    ...(picks !== undefined && { pluginSelections: picks }),
    ...(field(turnOverride, 'approvalMode') !== undefined && {
      ownApprovals: true,
    }),
  };
}

export function agentSendOnWire(
  facts: AgentSendFacts,
  startsInDaemon: boolean,
  carriesSetup = false,
): ReturnType<typeof CoreChatMessageSendAgentSendSchema.safeParse> {
  const automationDispatch = startsInDaemon
    ? automationOnWire(facts)
    : undefined;
  return CoreChatMessageSendAgentSendSchema.safeParse({
    version: 1,
    agentSent: facts.agentSent,
    provenance: facts.agentSenderProvenance,
    hiddenContext: facts.hiddenContext,
    ...(automationDispatch && { automationDispatch }),
    ...(carriesSetup && { setup: facts.agentSendSetup }),
  });
}
