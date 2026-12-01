import type { JSX } from 'react';
import {
  ModelReplacedNotice,
  type ModelReplacedNoticeProps,
} from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => {};

type Case = Omit<ModelReplacedNoticeProps, 'onChooseModel' | 'onDismiss'> & {
  readonly label: string;
  readonly dismissible: boolean;
  readonly narrow?: boolean;
};

const cases: readonly Case[] = [
  {
    label: 'Settings row, unavailable: a cloud model, no step brings it back',
    storedModelLabel: 'Claude Opus 4.1',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'unavailable',
    localModel: false,
    scope: 'defaultModel',
    dismissible: false,
  },
  {
    label: 'Settings row, unavailable: an Ollama model, start Ollama',
    storedModelLabel: 'Llama 3.1 8B',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'unavailable',
    localModel: true,
    scope: 'smallTasks',
    dismissible: false,
  },
  {
    label: 'Settings row, checking: never says the model is missing',
    storedModelLabel: 'Llama 3.1 8B',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'checking',
    localModel: true,
    scope: 'codeReview',
    dismissible: false,
  },
  {
    label: 'Settings row: replaced by the automatic model',
    storedModelLabel: 'GPT-5 Codex',
    inUseModelLabel: null,
    status: 'unavailable',
    localModel: false,
    scope: 'gitWriting',
    dismissible: false,
  },
  {
    label: 'Composer (this chat), unavailable, dismissible',
    storedModelLabel: 'Llama 3.1 8B',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'unavailable',
    localModel: true,
    scope: 'thisChat',
    dismissible: true,
  },
  {
    label: 'Composer (this chat), checking, dismissible',
    storedModelLabel: 'Claude Opus 4.1',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'checking',
    localModel: false,
    scope: 'thisChat',
    dismissible: true,
  },
  {
    label: 'Orchestrator settings in Remote Control: the connected computer',
    storedModelLabel: 'Llama 3.1 8B',
    inUseModelLabel: 'Claude Sonnet 4.5',
    status: 'unavailable',
    localModel: true,
    scope: 'orchestrator',
    computerLabel: 'the connected computer',
    dismissible: false,
  },
  {
    label: 'Workflow monitor row, unavailable',
    storedModelLabel: 'Claude Opus 4.1',
    inUseModelLabel: 'Claude Haiku 4.5',
    status: 'unavailable',
    localModel: false,
    scope: 'workflowMonitor',
    dismissible: false,
  },
  {
    label: 'Credits chats, unavailable, long names at narrow width',
    storedModelLabel: 'Qwen 2.5 Coder 32B Instruct (quantized)',
    inUseModelLabel: 'Claude Sonnet 4.5 (1M context)',
    status: 'unavailable',
    localModel: false,
    scope: 'aiCredits',
    dismissible: false,
    narrow: true,
  },
];

export function ModelReplacedSpecimen(): JSX.Element {
  return (
    <SpecimenPanel title="ModelReplacedNotice: a saved model replaced by the default">
      {cases.map(({ label, dismissible, narrow, ...facts }) => (
        <SpecimenCell key={label} label={label} wide>
          <div className={narrow ? 'w-full max-w-64' : 'w-full max-w-sm'}>
            <ModelReplacedNotice
              {...facts}
              onChooseModel={noop}
              {...(dismissible ? { onDismiss: noop } : {})}
            />
          </div>
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
