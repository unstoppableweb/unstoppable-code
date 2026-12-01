import { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';
import type { ChatSendAutomationDispatch } from '@canopy/desktop-shared/types';
import type { AgentSessionOptions } from './types';

/** The facts that mark a turn as an automation's own send. */
export interface AutomationTurnFacts {
  /** Main-only; set by an automation's send and a step of a run it started. */
  readonly automationDispatch?: ChatSendAutomationDispatch;
  /** The automation's name, which only an automation's send carries. */
  readonly automationName?: string;
}

/**
 * How a chat turn resolves a connector the person holds several accounts of
 * (CAN-6232). A turn an automation sent runs with no one to choose, so it
 * loads only the exact or the only account, never the default a person's
 * chat would reach. Every other turn keeps the attended rule, including a
 * retry, a resume or a delegate's delivery into a person's chat, which share
 * the `automation` initiation source but carry neither fact.
 */
export function turnAccountResolution(
  turn: AutomationTurnFacts,
): Pick<
  AgentSessionOptions,
  | 'accountResolution'
  | 'sharedConnectionWrites'
  | 'artifactRepublishAutomationId'
> {
  if (
    turn.automationDispatch === undefined &&
    turn.automationName === undefined
  )
    return {};
  // Its project's shared connections answer it with a scheduled claim
  // (CAN-6252), limited to the writes its automation allowed.
  const writes = turn.automationDispatch?.sharedConnectionWrites;
  // CAN-8019: only the automation's own send carries its republish context.
  const republish = turn.automationDispatch?.artifactRepublishAutomationId;
  return {
    accountResolution: 'unattended',
    ...(writes === undefined ? {} : { sharedConnectionWrites: writes }),
    ...(republish === undefined
      ? {}
      : { artifactRepublishAutomationId: republish }),
  };
}

/** A session's unattended facts for plugin resolution, when it has them. */
export function unattendedPluginOptions(
  opts: Pick<
    AgentSessionOptions,
    'accountResolution' | 'sharedConnectionWrites'
  >,
): {
  accountResolution?: 'unattended';
  sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
} {
  if (opts.accountResolution !== 'unattended') return {};
  return {
    accountResolution: 'unattended',
    ...(opts.sharedConnectionWrites === undefined
      ? {}
      : { sharedConnectionWrites: opts.sharedConnectionWrites }),
  };
}

/**
 * The part of a session's capability signature that keeps an automation's
 * unattended session and a person's attended one apart, so neither reuses
 * the other's resolved connectors.
 */
export function accountResolutionSignature(
  opts: Pick<
    AgentSessionOptions,
    | 'accountResolution'
    | 'sharedConnectionWrites'
    | 'artifactRepublishAutomationId'
  >,
): string {
  if (opts.accountResolution !== 'unattended') return '';
  // CAN-8019: a session holding one automation's republish grant never
  // serves a person's turn or another automation's.
  const republish =
    opts.artifactRepublishAutomationId === undefined
      ? ''
      : `@republish:${JSON.stringify(opts.artifactRepublishAutomationId)}`;
  // Two automations with different allowed writes never share a session.
  const writes = opts.sharedConnectionWrites;
  if (writes === undefined) return `@unattended${republish}`;
  const canonical = Object.keys(writes)
    .sort()
    .map((id) => [id, [...(writes[id] ?? [])].sort()]);
  return `@unattended:${JSON.stringify(canonical)}${republish}`;
}

/**
 * CAN-8019 (A3): the host-written note a turn holding an automation's
 * republish grant gets, so its agent knows the action. It is constant: no
 * artifact title (text another editor can change) or id reaches the prompt,
 * and the session signature already separates these turns.
 */
export const ARTIFACT_REPUBLISH_RUN_NOTE = `This turn runs a local automation that keeps one shared artifact updated. To publish new content to it, dispatch the shared_artifact.republish action with a source: a visual you showed in this chat or a file in this workspace. The automation already chose the artifact, so omit artifactId. If nothing changed, it publishes nothing. ${SHARED_ARTIFACT_SITE_GUIDANCE}`;

/** A turn's system prompt append with the republish note when it holds the grant. */
export function withArtifactRepublishRunNote(
  append: string | undefined,
  opts: Pick<AgentSessionOptions, 'artifactRepublishAutomationId'>,
): string | undefined {
  if (opts.artifactRepublishAutomationId === undefined) return append;
  return append
    ? `${append}\n\n${ARTIFACT_REPUBLISH_RUN_NOTE}`
    : ARTIFACT_REPUBLISH_RUN_NOTE;
}

/**
 * CAN-8019: the route and tool-runtime member a turn's session hands the
 * `shared_artifact.republish` port, from host-only session options. Every
 * provider's main session registration spreads this, so an automation's own
 * turn carries its automation and nothing else does; delegated children
 * register their own routes without it.
 */
export function artifactRepublishRuntimeFields(
  opts: Pick<AgentSessionOptions, 'artifactRepublishAutomationId'>,
): { automationRun?: { readonly automationId: string } } {
  return opts.artifactRepublishAutomationId
    ? { automationRun: { automationId: opts.artifactRepublishAutomationId } }
    : {};
}
