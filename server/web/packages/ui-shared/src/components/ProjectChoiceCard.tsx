import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';

export interface ProjectChoiceCardProps {
  readonly testId: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
  readonly icon: JSX.Element;
  readonly title: string;
  readonly description: string;
}

/** One option in the dialog's top row; Personal and organizations share it. */
export function ProjectChoiceCard({
  testId,
  selected,
  disabled,
  onSelect,
  icon,
  title,
  description,
}: ProjectChoiceCardProps): JSX.Element {
  return (
    <ControlButton
      type="button"
      data-testid={testId}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
      presentation="project-choice"
      appearance={{ selected }}
    >
      <span className="flex items-center gap-1.5 text-s font-medium fg-primary">
        {icon}
        {title}
      </span>
      <span className="text-xs wrap-anywhere">{description}</span>
    </ControlButton>
  );
}
