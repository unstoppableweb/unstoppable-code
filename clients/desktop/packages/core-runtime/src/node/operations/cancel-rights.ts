import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  CORE_HOOK_QUEUE_GRANTS,
  CORE_HOOK_RUN_GRANTS,
  CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  CORE_INITIATED_WORK_RUN_KIND,
  CORE_SUMMARY_GRANTS,
  MANAGED_DELEGATION_GRANTS,
  OPERATION_LEDGER_GRANTS,
  WORKER_AGENT_GRANTS,
  WORKER_CATALOG_GRANTS,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_SCRIPT_GRANTS,
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';

type Rights = readonly string[];

const CHAT_STOP: Rights = ['core.chat.write'];
const SUBAGENT_STOP: Rights = [MANAGED_DELEGATION_GRANTS.control];
const HELPER_RUN: Rights = [WORKER_AGENT_GRANTS.execute];
const SIGN_IN: Rights = [WORKER_AGENT_GRANTS.auth];
const PIPELINE_CANCEL: Rights = [WORKER_PIPELINE_GRANTS.write];
const HOOK_QUEUE: Rights = [CORE_HOOK_QUEUE_GRANTS.owner];
const CATALOG_MATERIALIZE: Rights = [WORKER_CATALOG_GRANTS.write];

const ownRights = (
  definitions: Readonly<Record<string, { readonly requiredGrants: Rights }>>,
): [string, Rights][] =>
  Object.entries(definitions).map(([name, { requiredGrants }]) => [
    name,
    requiredGrants,
  ]);

const CANCEL_RIGHTS: ReadonlyMap<string, Rights> = new Map<string, Rights>([
  ...ownRights(WORKER_PIPELINE_INSTRUCTION_DEFINITIONS),
  ...ownRights(WORKER_SCRIPT_INSTRUCTION_DEFINITIONS),
  ['core.pipeline.run', PIPELINE_CANCEL],
  ['core.pipeline.cancel', PIPELINE_CANCEL],
  ['core.pipeline.control', PIPELINE_CANCEL],
  ['core.pipeline.recovery', [WORKER_PIPELINE_GRANTS.host]],
  ['core.script.run', [WORKER_SCRIPT_GRANTS.execute]],
  ['core.chat.turn.run', CHAT_STOP],
  ['worker.agent.turn.run', CHAT_STOP],
  ['worker.agent.turn.control', CHAT_STOP],
  ['worker.agent.turn.steer', CHAT_STOP],
  ['core.agent.deferredTools.reload', [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load]],
  [
    'core.agent.deferredTools.daemonReload',
    [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load],
  ],
  ['core.agent.subagent.run', SUBAGENT_STOP],
  ['worker.agent.subagent.run', SUBAGENT_STOP],
  ['core.helper.run', HELPER_RUN],
  ['core.helper.daemonRun', HELPER_RUN],
  ['worker.agent.helper.run', HELPER_RUN],
  ['worker.agent.helper.daemonRun', HELPER_RUN],
  ['core.signIn.run', SIGN_IN],
  ['worker.agent.signIn.run', SIGN_IN],
  [CORE_INITIATED_WORK_RUN_KIND, [CORE_HOOK_RUN_GRANTS.execute]],
  [CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND, [CORE_HOOK_RUN_GRANTS.execute]],
  [CORE_INITIATED_WORK_HOOK_CHAT_KIND, HOOK_QUEUE],
  [CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND, HOOK_QUEUE],
  [
    CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
    [OPERATION_LEDGER_GRANTS.owner],
  ],
  ['core.summary.regenerate', [CORE_SUMMARY_GRANTS.write]],
  ['core.catalog.materialization', CATALOG_MATERIALIZE],
  ['core.catalog.materialization.release', CATALOG_MATERIALIZE],
  ['worker.catalog.materialize', CATALOG_MATERIALIZE],
  ['worker.catalog.materialization.release', CATALOG_MATERIALIZE],
]);

export function mayCancelOperation(
  caller: Pick<CanopyCallerDescriptor, 'grants' | 'dispatchTagPrincipal'>,
  kind: string,
): boolean {
  if (isDesktopPeerCaller(caller)) return true;
  const held: ReadonlySet<string> = new Set(caller.grants);
  return CANCEL_RIGHTS.get(kind)?.every((right) => held.has(right)) === true;
}
