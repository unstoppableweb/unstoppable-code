import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  WORKFLOW_DESIGNER_ACTIONS,
  WorkflowDesigner,
  WorkflowDetailsPanel,
  type WorkflowDesignerAction,
  type WorkflowDesignerEntry,
  type WorkflowDesignerSelection,
} from '@canopy/ui-app/workflows';
import { Surface } from '@canopy/ui-shared/components';
import { FilterIcon, PlayIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { AutomationActionCardModel } from './automationDesignerModel';

const NO_ENTRIES: ReadonlyMap<string, WorkflowDesignerEntry> = new Map();
const NO_SELECTION: WorkflowDesignerSelection = { type: 'none' };
const FIELD_SELECTOR =
  'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])';

function ignore(): void {}

export interface AutomationDesignerSectionProps {
  readonly card: AutomationActionCardModel;
  readonly triggerTitle: string;
  readonly triggerSetup?: ReactNode;
  readonly onOpenTrigger: () => void;
  readonly condition?: { readonly title: string; readonly setup: ReactNode };
  readonly definitionError?: object | null;
  readonly onOpenWorkflow?: () => void;
  readonly onOpenRun?: () => void;
  readonly children: ReactNode;
}

type Selected = 'action' | 'trigger' | 'condition';

export function AutomationDesignerSection({
  card,
  triggerTitle,
  triggerSetup,
  onOpenTrigger,
  condition,
  definitionError = null,
  onOpenWorkflow,
  onOpenRun,
  children,
}: AutomationDesignerSectionProps): JSX.Element {
  const [chosen, setChosen] = useState<Selected>('action');
  const [shownError, setShownError] = useState(definitionError);
  if (shownError !== definitionError) {
    setShownError(definitionError);
    if (definitionError !== null) setChosen('action');
  }
  const selected: Selected =
    chosen === 'condition' && condition === undefined
      ? 'action'
      : chosen === 'trigger' && triggerSetup === undefined
        ? 'action'
        : chosen;
  const panelRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const focusPanel = useCallback((): void => {
    panelRef.current?.querySelector<HTMLElement>(FIELD_SELECTOR)?.focus();
  }, []);
  const focusOnShow = useRef(false);
  useLayoutEffect(() => {
    if (selected !== 'action' || !focusOnShow.current) return;
    focusOnShow.current = false;
    focusPanel();
  }, [selected, focusPanel]);
  const returnToCard = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        !(event.target instanceof Node) ||
        !event.currentTarget.contains(event.target)
      )
        return;
      const stack = stackRef.current;
      const cards = [
        ...(stack?.querySelectorAll<HTMLElement>(
          '[data-testid="workflow-designer-card"]',
        ) ?? []),
      ];
      const card =
        selected === 'trigger'
          ? (stack?.querySelector<HTMLElement>(
              '[data-testid="workflow-designer-trigger"]',
            ) ?? null)
          : selected === 'condition'
            ? (cards[0] ?? null)
            : (cards[cards.length - 1] ?? null);
      if (!card) return;
      event.preventDefault();
      card.focus();
    },
    [selected],
  );
  const link =
    card.workflow !== undefined && onOpenWorkflow
      ? { label: 'Open workflow', onOpen: onOpenWorkflow }
      : card.executionId !== undefined && onOpenRun
        ? { label: 'Open run', onOpen: onOpenRun }
        : undefined;
  const known = WORKFLOW_DESIGNER_ACTIONS[card.action];
  const ActionIcon = known.icon;
  const node: WorkflowDesignerAction = {
    kind: 'action',
    key: 'action',
    action: card.action,
    title: card.title,
    ...(card.detail !== undefined ? { detail: card.detail } : {}),
    selected: selected === 'action',
    onSelect: (): void => {
      if (selected === 'action') focusPanel();
      else {
        focusOnShow.current = true;
        setChosen('action');
      }
    },
    ...(link ? { link } : {}),
    addBlockedReason: card.addBlockedReason,
  };
  return (
    <div
      className="flex flex-col gap-6 lg:flex-row lg:items-start"
      data-testid="automation-designer"
    >
      <div ref={stackRef} className="min-w-0 lg:w-96 lg:shrink-0">
        <WorkflowDesigner
          stack={{
            nodes:
              condition === undefined
                ? [node]
                : [
                    {
                      kind: 'action',
                      key: 'condition',
                      action: 'only-continue-if',
                      title: condition.title,
                      selected: selected === 'condition',
                      onSelect: (): void => setChosen('condition'),
                    },
                    node,
                  ],
          }}
          selection={NO_SELECTION}
          onClearSelection={ignore}
          trigger={{
            title: triggerTitle,
            selected: selected === 'trigger',
            onSelect:
              triggerSetup === undefined
                ? onOpenTrigger
                : (): void => setChosen('trigger'),
            onDismiss: (): void => setChosen('action'),
            stepEntries: NO_ENTRIES,
          }}
        />
      </div>
      <Surface
        variant="section"
        className="min-w-0 flex-1"
        data-testid="automation-designer-panel"
        onKeyDown={returnToCard}
      >
        {selected === 'trigger' && triggerSetup !== undefined ? (
          <WorkflowDetailsPanel
            label="Trigger"
            eyebrow="Trigger"
            title={triggerTitle}
            icon={<PlayIcon size="sm" aria-hidden="true" />}
            setup={triggerSetup}
            tab="setup"
            onTabChange={ignore}
            onClose={(): void => setChosen('action')}
          />
        ) : null}
        {selected === 'condition' && condition !== undefined ? (
          <WorkflowDetailsPanel
            label="Only continue if"
            eyebrow="Only continue if"
            title={condition.title}
            icon={<FilterIcon size="sm" aria-hidden="true" />}
            setup={condition.setup}
            tab="setup"
            onTabChange={ignore}
            onClose={(): void => setChosen('action')}
          />
        ) : null}
        <div ref={panelRef} hidden={selected !== 'action'}>
          <WorkflowDetailsPanel
            label="Step 1"
            eyebrow={`1. ${known.label}`}
            title={card.title}
            icon={<ActionIcon size="sm" aria-hidden="true" />}
            setup={children}
            tab="setup"
            onTabChange={ignore}
          />
        </div>
      </Surface>
    </div>
  );
}
