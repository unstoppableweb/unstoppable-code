/**
 * What a trigger row's Delete writes (CAN-10653). The last event of a
 * source takes the source with it; while another event of that source is
 * on, only this event turns off. Pure: the host re-reads the saved
 * settings when Delete is confirmed and passes them with what this window
 * shows.
 */
import {
  botTriggerEventChange,
  type BotTriggerChange,
  type BotTriggerSource,
  type BotTriggersShown,
} from '@canopy/protocol/bots/bot-triggers';

export type BotTriggerDeletePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'turnOff'; readonly change: BotTriggerChange }
  | { readonly kind: 'remove'; readonly change: BotTriggerChange }
  /** The webhook's URL is revoked first; its host then removes the source. */
  | { readonly kind: 'revokeWebhook' };

function eventsOf(
  triggers: BotTriggersShown | null,
  source: BotTriggerSource,
): Readonly<Record<string, boolean>> | null {
  const settings = triggers?.[source];
  return settings === null || settings === undefined ? null : settings.events;
}

export function planBotTriggerDelete(input: {
  /** The saved settings read when Delete was confirmed; `null` if that read failed. */
  readonly saved: BotTriggersShown | null;
  /** What this window shows, its own unsaved changes included. */
  readonly shown: BotTriggersShown | null;
  readonly source: BotTriggerSource;
  readonly kind: string;
  /** The host can revoke the webhook's URL before removing it. */
  readonly webhookRevocable: boolean;
}): BotTriggerDeletePlan {
  const { source, kind } = input;
  const saved = eventsOf(input.saved, source);
  const shown = eventsOf(input.shown, source);
  // Set up neither where it's saved nor here: another window removed it.
  if (input.saved !== null && saved === null && shown === null)
    return { kind: 'none' };
  const othersOn = [saved, shown].some(
    (events) =>
      events !== null &&
      Object.entries(events).some(([other, on]) => other !== kind && on),
  );
  const off = botTriggerEventChange(source, kind, false);
  // Unsure what's saved, or another event still on: only this one goes.
  if (input.saved === null || othersOn)
    return off === null ? { kind: 'none' } : { kind: 'turnOff', change: off };
  if (source !== 'webhook')
    return { kind: 'remove', change: { op: 'remove', source } };
  if (input.webhookRevocable) return { kind: 'revokeWebhook' };
  // Never leave a live URL behind: turn the event off instead.
  return off === null ? { kind: 'none' } : { kind: 'turnOff', change: off };
}
