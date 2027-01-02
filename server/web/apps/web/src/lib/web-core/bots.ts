import 'server-only';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  BOT_DECISIONS_INSTRUCTION_DEFINITIONS,
  BOT_DECISIONS_QUERY_DEFINITIONS,
  BOT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  BOT_SIGN_IN_QUERY_DEFINITIONS,
  BOT_WORK_INSTRUCTION_DEFINITIONS,
  BOT_WORK_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { defineWebCoreOperation, refuse } from '@/lib/web-core/operations';

function unavailable(): never {
  throw refuse(
    'capability_unavailable',
    'Bot registry operations are served by the desktop core.',
    { retry: { kind: 'never' } },
  );
}

const permanentlyUnavailable = () => false;

export const WEB_CORE_BOT_OPERATIONS = {
  'core.bots.list': defineWebCoreOperation(
    'core.bots.list',
    BOT_QUERY_DEFINITIONS['core.bots.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.get': defineWebCoreOperation(
    'core.bots.get',
    BOT_QUERY_DEFINITIONS['core.bots.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.create': defineWebCoreOperation(
    'core.bots.create',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.create'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.update': defineWebCoreOperation(
    'core.bots.update',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.update'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.pins.set': defineWebCoreOperation(
    'core.bots.pins.set',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.pins.set'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.placement.update': defineWebCoreOperation(
    'core.bots.placement.update',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.update'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.placement.pins.set': defineWebCoreOperation(
    'core.bots.placement.pins.set',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.pins.set'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.delete': defineWebCoreOperation(
    'core.bots.delete',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.delete'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.archive': defineWebCoreOperation(
    'core.bots.archive',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.archive'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.unarchive': defineWebCoreOperation(
    'core.bots.unarchive',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.unarchive'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.archive.progress': defineWebCoreOperation(
    'core.bots.archive.progress',
    BOT_QUERY_DEFINITIONS['core.bots.archive.progress'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.monitors.list': defineWebCoreOperation(
    'core.bots.monitors.list',
    BOT_QUERY_DEFINITIONS['core.bots.monitors.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.heldTasks.list': defineWebCoreOperation(
    'core.bots.heldTasks.list',
    BOT_QUERY_DEFINITIONS['core.bots.heldTasks.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.monitors.stop': defineWebCoreOperation(
    'core.bots.monitors.stop',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.stop'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.sharedUpdates.check': defineWebCoreOperation(
    'core.bots.sharedUpdates.check',
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.check'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.sharedUpdates.review': defineWebCoreOperation(
    'core.bots.sharedUpdates.review',
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.review'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.sharedUpdates.dismiss': defineWebCoreOperation(
    'core.bots.sharedUpdates.dismiss',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.dismiss'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.settings.get': defineWebCoreOperation(
    'core.bots.settings.get',
    BOT_QUERY_DEFINITIONS['core.bots.settings.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.checkIns.get': defineWebCoreOperation(
    'core.bots.checkIns.get',
    BOT_QUERY_DEFINITIONS['core.bots.checkIns.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.triggers.get': defineWebCoreOperation(
    'core.bots.triggers.get',
    BOT_QUERY_DEFINITIONS['core.bots.triggers.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.browserProfile.get': defineWebCoreOperation(
    'core.bots.browserProfile.get',
    BOT_QUERY_DEFINITIONS['core.bots.browserProfile.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.settings.save': defineWebCoreOperation(
    'core.bots.settings.save',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.settings.save'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.sharedUpdates.apply': defineWebCoreOperation(
    'core.bots.sharedUpdates.apply',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.apply'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.monitors.start': defineWebCoreOperation(
    'core.bots.monitors.start',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.start'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.monitors.notify': defineWebCoreOperation(
    'core.bots.monitors.notify',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.notify'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.proposals.create': defineWebCoreOperation(
    'core.bots.proposals.create',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.create'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.proposals.get': defineWebCoreOperation(
    'core.bots.proposals.get',
    BOT_QUERY_DEFINITIONS['core.bots.proposals.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.proposals.answer': defineWebCoreOperation(
    'core.bots.proposals.answer',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.answer'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.legacyMigration.get': defineWebCoreOperation(
    'core.bots.legacyMigration.get',
    BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS['core.bots.legacyMigration.get'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.legacyMigration.list': defineWebCoreOperation(
    'core.bots.legacyMigration.list',
    BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS['core.bots.legacyMigration.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.legacyMigration.run': defineWebCoreOperation(
    'core.bots.legacyMigration.run',
    BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS[
      'core.bots.legacyMigration.run'
    ],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.list': defineWebCoreOperation(
    'core.bots.approvals.list',
    BOT_APPROVAL_QUERY_DEFINITIONS['core.bots.approvals.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.checkTool': defineWebCoreOperation(
    'core.bots.approvals.checkTool',
    BOT_APPROVAL_INSTRUCTION_DEFINITIONS['core.bots.approvals.checkTool'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.resolve': defineWebCoreOperation(
    'core.bots.approvals.resolve',
    BOT_APPROVAL_INSTRUCTION_DEFINITIONS['core.bots.approvals.resolve'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.claim': defineWebCoreOperation(
    'core.bots.approvals.claim',
    BOT_APPROVAL_INSTRUCTION_DEFINITIONS['core.bots.approvals.claim'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.answer': defineWebCoreOperation(
    'core.bots.approvals.answer',
    BOT_APPROVAL_INSTRUCTION_DEFINITIONS['core.bots.approvals.answer'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.approvals.removeRule': defineWebCoreOperation(
    'core.bots.approvals.removeRule',
    BOT_APPROVAL_INSTRUCTION_DEFINITIONS['core.bots.approvals.removeRule'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.signIns.list': defineWebCoreOperation(
    'core.bots.signIns.list',
    BOT_SIGN_IN_QUERY_DEFINITIONS['core.bots.signIns.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.signIns.record': defineWebCoreOperation(
    'core.bots.signIns.record',
    BOT_SIGN_IN_INSTRUCTION_DEFINITIONS['core.bots.signIns.record'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.signIns.resolve': defineWebCoreOperation(
    'core.bots.signIns.resolve',
    BOT_SIGN_IN_INSTRUCTION_DEFINITIONS['core.bots.signIns.resolve'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.work.list': defineWebCoreOperation(
    'core.bots.work.list',
    BOT_WORK_QUERY_DEFINITIONS['core.bots.work.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.work.apply': defineWebCoreOperation(
    'core.bots.work.apply',
    BOT_WORK_INSTRUCTION_DEFINITIONS['core.bots.work.apply'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.suggestions.claim': defineWebCoreOperation(
    'core.bots.suggestions.claim',
    BOT_WORK_INSTRUCTION_DEFINITIONS['core.bots.suggestions.claim'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.decisions.list': defineWebCoreOperation(
    'core.bots.decisions.list',
    BOT_DECISIONS_QUERY_DEFINITIONS['core.bots.decisions.list'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.decisions.readArtifact': defineWebCoreOperation(
    'core.bots.decisions.readArtifact',
    BOT_DECISIONS_QUERY_DEFINITIONS['core.bots.decisions.readArtifact'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.decisions.apply': defineWebCoreOperation(
    'core.bots.decisions.apply',
    BOT_DECISIONS_INSTRUCTION_DEFINITIONS['core.bots.decisions.apply'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
  'core.bots.decisions.answer': defineWebCoreOperation(
    'core.bots.decisions.answer',
    BOT_DECISIONS_INSTRUCTION_DEFINITIONS['core.bots.decisions.answer'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
};
