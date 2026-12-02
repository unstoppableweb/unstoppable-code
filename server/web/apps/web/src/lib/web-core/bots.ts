import 'server-only';
import {
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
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

/** Bots execute on desktop; these effect-free registrations expose the typed gap. */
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
  'core.bots.monitors.stop': defineWebCoreOperation(
    'core.bots.monitors.stop',
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.stop'],
    async () => unavailable(),
    permanentlyUnavailable,
  ),
};
