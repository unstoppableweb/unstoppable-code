/**
 * Share a Bot (CAN-9525) in Electron main: the person's Share, re-share and
 * Stop sharing for a custom Bot from this computer's app window, and the Add
 * of a shared Bot (CAN-9527).
 *
 * - The share state machine is core-runtime's
 *   (`@canopy/core-runtime/node/bots/share/handlers`; its rules are written
 *   there). Where core-daemon serves sharing (CAN-9910,
 *   `daemon-bots-share-route.ts`) the daemon is the share record's one
 *   writer and main never makes these handlers; elsewhere main composes
 *   them here, in process, on its own settings store and cloud client.
 * - The sender must be the live main frame of one of this computer's app
 *   windows, as for `bot-create.ts`; every channel is `blocked` for Remote
 *   Control and no agent action, tool or CLI command maps to them. Agents
 *   may only open the dialog (`sharing.open_dialog`).
 * - CAN-9527: the person's Add of a shared Bot, from the same windows only
 *   (`bots/share/import-shared-bot.ts`). With Bots off, the share is still
 *   read for the install modal, but nothing on this computer is.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  SHARED_BOT_MAX_BYTES,
  SHARED_BOT_MAX_ROUTINE_ID_LENGTH,
  SHARED_BOT_MAX_ROUTINES,
} from '@canopy/protocol/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import type {
  BotShareImportResponse,
  BotShareInspectImportResponse,
} from '@canopy/protocol/bots/share-desktop';
import {
  createBotShareHandlers as createCoreBotShareHandlers,
  type BotShareErrorClasses,
  type BotShareHandlerDependencies as CoreBotShareHandlerDependencies,
  type BotShareHandlers as CoreBotShareHandlers,
} from '@canopy/core-runtime/node/bots/share/handlers';
import type { SharedBotImporter } from '../bots/share/import-shared-bot';
import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';

export type { BotShareErrorClasses };

export type BotShareHandlerDependencies = CoreBotShareHandlerDependencies<
  IpcMainInvokeEvent,
  CanopyCloudCredentialContext
>;

export type BotShareHandlers = CoreBotShareHandlers<IpcMainInvokeEvent>;

export function createBotShareHandlers(
  dependencies: BotShareHandlerDependencies,
): BotShareHandlers {
  return createCoreBotShareHandlers(dependencies);
}

const customBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);

const shareSourceId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const importSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('public'), externalId: shareSourceId }),
  z.strictObject({ kind: z.literal('shared'), sharedBotId: shareSourceId }),
]);
const inspectImportRequestSchema = z.strictObject({
  source: importSourceSchema,
});
const importRequestSchema = z.strictObject({
  source: importSourceSchema,
  expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/),
  addAnotherCopy: z.boolean(),
  idempotencyKey: z
    .string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/),
  // CAN-9652 Rule I: the account the review was read as; null signed out.
  reviewerDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  linkAudience: z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']).optional(),
  // CAN-9819: the routines the dialog listed with "Turn on routines" ticked.
  routinesConsent: z
    .strictObject({
      contentHash: z.string().regex(/^[0-9a-f]{64}$/),
      routineIds: z
        .array(z.string().min(1).max(SHARED_BOT_MAX_ROUTINE_ID_LENGTH))
        .max(SHARED_BOT_MAX_ROUTINES),
    })
    .optional(),
  // CAN-9774: the missing set the review listed, and Install missing
  // plugins. Each key comes from a distinct ref of a document within
  // SHARED_BOT_MAX_BYTES; every ref's JSON is over 16 bytes and a key is at
  // most twice its ref's JSON, so no share that previews is refused here.
  installMissing: z
    .strictObject({
      reviewedMissingRefs: z
        .array(z.string().min(1))
        .max(Math.floor(SHARED_BOT_MAX_BYTES / 16))
        .refine(
          (keys) =>
            keys.reduce((total, key) => total + key.length, 0) <=
            2 * SHARED_BOT_MAX_BYTES,
        ),
      install: z.boolean(),
    })
    .optional(),
  // CAN-10048: "Open it" names the copy it opens; main creates nothing.
  openBotId: customBotId.optional(),
});

export interface BotShareImportHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  importer: () => Promise<SharedBotImporter>;
  /**
   * Called once each Add has answered, whatever the outcome (CAN-9818): the
   * organization's suggested Bots are narrowed again by the copies now here.
   */
  onImportAnswered?: () => void;
}

export interface BotShareImportHandlers {
  inspect: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareInspectImportResponse>;
  importBot: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareImportResponse>;
}

export function createBotShareImportHandlers(
  dependencies: BotShareImportHandlerDependencies,
): BotShareImportHandlers {
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Shared Bots are added only in this computer’s app window.',
      );
  };
  return {
    inspect: async (event, request) => {
      admit(event);
      const parsed = inspectImportRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid shared Bot request.');
      return (await dependencies.importer()).inspect(parsed.data.source);
    },
    importBot: async (event, request) => {
      admit(event);
      const parsed = importRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid shared Bot request.');
      return (await dependencies.importer()).importBot(parsed.data);
    },
  };
}
