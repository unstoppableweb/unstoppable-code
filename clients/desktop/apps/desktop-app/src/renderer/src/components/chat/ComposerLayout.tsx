import { type JSX } from 'react';
import { type ChatComposerToolbarChipConfig } from '@canopy/ui-shared';
import {
  AutoIcon,
  ChatIcon,
  PlanModeIcon,
  PluginsIcon,
  ScheduleIcon,
  TerminalBorderedIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  buildStashMenuItem,
  type ComposerStashMenuOptions,
} from '@canopy/ui-app';
import type { ChatInterfaceMode } from '@canopy/desktop-shared/types';
import type { ComposerPlusMenuItem } from '@/components/shared/ComposerPlusMenu';
import {
  CHAT_INTERFACE_MODE_DESCRIPTIONS,
  CHAT_INTERFACE_MODE_NAMES,
  type ChatInterfaceModeOption,
} from './chatInterfaceModes';
import type { ComposerMenuController } from '@/hooks/useComposerMenu';
import type { ComposerAction } from '@/lib/composerCommands';

export * from '@canopy/ui-shared/components/ComposerLayout';

export interface ChatComposerPlusItemsOptions {
  onOpenPlugins?: () => void;
  hasPluginSelections: boolean;
  recommendedOff?: number;
  plan?: {
    on: boolean;
    readOnly: boolean;
    disabled: boolean;
    onToggle: () => void;
  };
  onSchedule?: () => void;
  stash?: Omit<ComposerStashMenuOptions, 'dataTestId'>;
  interfaceModes?: {
    options: readonly ChatInterfaceModeOption[];
    onSelect: (mode: ChatInterfaceMode) => void;
  };
}

const CHAT_INTERFACE_MODE_ICONS: Record<ChatInterfaceMode, JSX.Element> = {
  canopy: <ChatIcon size="sm" />,
  auto: <AutoIcon size="sm" />,
  'claude-code': <TerminalBorderedIcon size="sm" />,
};

export function buildChatComposerPlusItems({
  onOpenPlugins,
  hasPluginSelections,
  recommendedOff = 0,
  plan,
  onSchedule,
  stash,
  interfaceModes,
}: ChatComposerPlusItemsOptions): ComposerPlusMenuItem[] {
  const items: ComposerPlusMenuItem[] = [];
  if (onOpenPlugins) {
    items.push({
      id: 'plugins',
      label: 'Plugins',
      icon: <PluginsIcon size="sm" />,
      onSelect: onOpenPlugins,
      ariaChecked: hasPluginSelections,
      ...(recommendedOff > 0
        ? {
            description:
              recommendedOff === 1
                ? '1 recommended tool isn’t on'
                : `${recommendedOff} recommended tools aren’t on`,
          }
        : {}),
      dataTestId: 'chat-plugins-button',
    });
  }
  if (plan) {
    items.push({
      id: 'plan-mode',
      label: plan.readOnly ? 'Read-only mode' : 'Plan mode',
      description: plan.on ? 'Turn off' : 'Turn on',
      value: plan.on ? 'On' : undefined,
      icon: <PlanModeIcon size="sm" active={plan.on} />,
      onSelect: plan.onToggle,
      disabled: plan.disabled,
      selected: false,
      ariaChecked: plan.on,
      dataTestId: 'chat-input-plan-mode-button',
    });
  }
  if (onSchedule) {
    items.push({
      id: 'schedule',
      label: 'Schedule message',
      icon: <ScheduleIcon size="sm" />,
      onSelect: onSchedule,
      dataTestId: 'chat-input-schedule-button',
    });
  }
  const stashItem = stash
    ? buildStashMenuItem({ ...stash, dataTestId: 'chat-input-stash-button' })
    : null;
  if (stashItem) items.push(stashItem);
  for (const option of interfaceModes?.options ?? []) {
    const name = CHAT_INTERFACE_MODE_NAMES[option.mode];
    items.push({
      id: `interface-mode-${option.mode}`,
      group: 'view',
      label: name,
      description: CHAT_INTERFACE_MODE_DESCRIPTIONS[option.mode],
      icon: CHAT_INTERFACE_MODE_ICONS[option.mode],
      onSelect: (): void => {
        if (!option.active) interfaceModes?.onSelect(option.mode);
      },
      disabled: option.disabled,
      ...(option.busyReason
        ? { disabledTooltip: { title: name, description: option.busyReason } }
        : {}),
      checked: option.active,
      ariaChecked: option.active,
      dataTestId: `chat-interface-mode-option-${option.mode}`,
    });
  }
  return items;
}

export function buildPlanReadyChip({
  onOpen,
  compact = false,
}: {
  onOpen: () => void;
  compact?: boolean;
}): ChatComposerToolbarChipConfig {
  return {
    onClick: onOpen,
    active: true,
    activeTone: 'warning',
    ariaLabel: 'Plan ready, review it',
    title: 'Review the plan',
    icon: <PlanModeIcon size="sm" active />,
    ...(compact ? {} : { label: 'Plan ready' }),
    variant: 'capsule',
    dataTestId: 'chat-input-plan-ready-chip',
  };
}

export type ComposerActionHandlers = Partial<
  Record<ComposerAction, () => void>
>;

export function runComposerAction(
  action: ComposerAction,
  {
    controller,
    handlers,
    syncDraft,
    onUnavailable,
  }: {
    controller: ComposerMenuController;
    handlers: ComposerActionHandlers;
    syncDraft: () => void;
    onUnavailable: () => void;
  },
): void {
  if (action === 'help' || action === 'commands') {
    controller.consumeTrigger();
    controller.onOpenChange(true);
    syncDraft();
    return;
  }
  const handler = handlers[action];
  if (!handler) {
    onUnavailable();
    return;
  }
  controller.consumeTrigger();
  syncDraft();
  handler();
}
