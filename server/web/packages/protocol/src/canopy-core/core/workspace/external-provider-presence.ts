import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreWorkspaceErrorSchema } from './reads';

/*
 * `core.workspace.externalProviderPresence.get` (CAN-9912 L6): whether this
 * computer holds Claude, Codex, T3 Code or OpenCode project evidence that did
 * not come from Canopy itself. It gates the bulk project import's onboarding
 * step, Getting started entry and one-time invite. core-daemon reads the
 * provider stores read-only, excluding its own data roots, the OS temp roots
 * and the external folders of attached Cowork projects.
 */

export const CoreWorkspaceExternalProviderPresenceGetParamsSchema =
  z.strictObject({});
export type CoreWorkspaceExternalProviderPresenceGetParams = z.output<
  typeof CoreWorkspaceExternalProviderPresenceGetParamsSchema
>;

export const CoreWorkspaceExternalProviderPresenceSchema = z.strictObject({
  claude: z.boolean(),
  codex: z.boolean(),
  t3code: z.boolean(),
  opencode: z.boolean(),
});
export type CoreWorkspaceExternalProviderPresence = z.output<
  typeof CoreWorkspaceExternalProviderPresenceSchema
>;

export const CoreWorkspaceExternalProviderPresenceGetResultSchema =
  z.strictObject({
    providerStoresPresent: z.boolean(),
    providers: CoreWorkspaceExternalProviderPresenceSchema,
  });
export type CoreWorkspaceExternalProviderPresenceGetResult = z.output<
  typeof CoreWorkspaceExternalProviderPresenceGetResultSchema
>;

export const CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.externalProviderPresence.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspaceExternalProviderPresenceGetParamsSchema,
      result: CoreWorkspaceExternalProviderPresenceGetResultSchema,
      error: CoreWorkspaceErrorSchema,
    }),
  });
