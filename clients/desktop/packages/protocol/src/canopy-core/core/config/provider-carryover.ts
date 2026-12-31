import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

/*
 * `core.config.providerCarryover.get` (CAN-9909, accepted destination of
 * CAN-3745 RC-7): what a connected provider carries over from the user's own
 * setup, for the confirmation under its sign-in (CAN-3701). The daemon counts
 * the skills, commands and plugins a Claude, Codex or Cursor chat reads from
 * the user's home without an import step, and names the entries it found but
 * could not load. A read: nothing is written. Daemon-only: Electron main
 * composes no handler, and an outage is a refusal, never main's own read.
 */

export const CONFIG_PROVIDER_CARRYOVER_PROVIDERS = [
  'claude',
  'codex',
  'cursor',
] as const;

/** Labels past this many are dropped; the Marketplace lists the items. */
export const CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX = 500;

/** A label past this length is clipped. */
export const CONFIG_PROVIDER_CARRYOVER_LABEL_MAX = 4096;

/*
 * The daemon never answers `unavailable`: a source it cannot read counts as
 * nothing. The code is declared so the desktop's own refusal before any send
 * (this host, or the attached daemon, serves no summary) reads as this
 * operation's `unavailable` to its callers. The desktop's other refusal,
 * `core.config.providerCarryover.daemonUnavailable` (no daemon answered;
 * `details.reason` says why), is never on the wire. Nothing is read in
 * process.
 */
export const CONFIG_PROVIDER_CARRYOVER_GET_ERROR_CODES = [
  /** `unavailable`: the desktop has no daemon that serves the summary. */
  'core.config.providerCarryover.unavailable',
] as const;

export const ConfigProviderCarryoverGetParamsSchema = z.strictObject({
  provider: z.enum(CONFIG_PROVIDER_CARRYOVER_PROVIDERS),
});

export type ConfigProviderCarryoverGetParams = z.output<
  typeof ConfigProviderCarryoverGetParamsSchema
>;

const COUNT = z.number().int().min(0);

export const ConfigProviderCarryoverGetResultSchema = z.strictObject({
  provider: z.enum(CONFIG_PROVIDER_CARRYOVER_PROVIDERS),
  skills: COUNT,
  commands: COUNT,
  plugins: COUNT,
  /** Home entries found but not usable, as `~/.claude/skills/<name>` labels. */
  attention: z
    .array(z.string().min(1).max(CONFIG_PROVIDER_CARRYOVER_LABEL_MAX))
    .max(CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX),
});

export type ConfigProviderCarryoverGetResult = z.output<
  typeof ConfigProviderCarryoverGetResultSchema
>;

/** Daemon-only; never in the desktop's in-process registry. */
export const CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.providerCarryover.get': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      // Peer only: core.config.write reaches only the launching desktop's
      // proven peer, and each call may start Codex app-servers.
      requiredGrants: [CONFIG_GRANTS.read, CONFIG_GRANTS.write],
      params: ConfigProviderCarryoverGetParamsSchema,
      result: ConfigProviderCarryoverGetResultSchema,
      error: inherentOperationErrorSchema(
        CONFIG_PROVIDER_CARRYOVER_GET_ERROR_CODES,
      ),
    }),
  });
