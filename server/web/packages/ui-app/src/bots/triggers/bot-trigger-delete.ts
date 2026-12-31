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
  | { readonly kind: 'revokeWebhook' };

function eventsOf(
  triggers: BotTriggersShown | null,
  source: BotTriggerSource,
): Readonly<Record<string, boolean>> | null {
  const settings = triggers?.[source];
  return settings === null || settings === undefined ? null : settings.events;
}

export function planBotTriggerDelete(input: {
  readonly saved: BotTriggersShown | null;
  readonly shown: BotTriggersShown | null;
  readonly source: BotTriggerSource;
  readonly kind: string;
  readonly webhookRevocable: boolean;
}): BotTriggerDeletePlan {
  const { source, kind } = input;
  const saved = eventsOf(input.saved, source);
  const shown = eventsOf(input.shown, source);
  if (input.saved !== null && saved === null && shown === null)
    return { kind: 'none' };
  const othersOn = [saved, shown].some(
    (events) =>
      events !== null &&
      Object.entries(events).some(([other, on]) => other !== kind && on),
  );
  const off = botTriggerEventChange(source, kind, false);
  if (input.saved === null || othersOn)
    return off === null ? { kind: 'none' } : { kind: 'turnOff', change: off };
  if (source !== 'webhook')
    return { kind: 'remove', change: { op: 'remove', source } };
  if (input.webhookRevocable) return { kind: 'revokeWebhook' };
  return off === null ? { kind: 'none' } : { kind: 'turnOff', change: off };
}
