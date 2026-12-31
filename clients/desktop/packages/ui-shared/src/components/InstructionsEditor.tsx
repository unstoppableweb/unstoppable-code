'use client';

import { useId, type JSX, type ReactNode } from 'react';
import { TextArea } from '../primitives/Field';
import { Heading } from '../primitives/Heading';

export interface InstructionsEditorProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label: string;
  readonly showHeading?: boolean;
  readonly description?: ReactNode;
  readonly notices?: ReactNode;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly mono?: boolean;
  readonly spellCheck?: boolean;
  readonly textareaTestId?: string;
  readonly grow?: boolean;
}

export function InstructionsEditor({
  value,
  onChange,
  label,
  showHeading = false,
  description,
  notices,
  placeholder,
  disabled,
  mono,
  spellCheck,
  textareaTestId,
  grow = false,
}: InstructionsEditorProps): JSX.Element {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  const hasDescription =
    showHeading && description !== undefined && description !== null;
  const hasNotices = notices !== undefined && notices !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {showHeading && (
        <div className="flex flex-col gap-1">
          <Heading level={3} variant="title" id={labelId}>
            {label}
          </Heading>
          {hasDescription && (
            <p id={descriptionId} className="text-xs fg-secondary">
              {description}
            </p>
          )}
        </div>
      )}
      {hasNotices && <div className="flex flex-col gap-2">{notices}</div>}
      <TextArea
        mono={mono}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        spellCheck={spellCheck}
        {...(showHeading
          ? { 'aria-labelledby': labelId }
          : { 'aria-label': label })}
        {...(hasDescription ? { 'aria-describedby': descriptionId } : {})}
        data-testid={textareaTestId}
        autoGrow={grow ? 'tall' : false}
        className={grow ? '' : 'min-h-0 flex-1'}
        placeholder={placeholder}
      />
    </div>
  );
}
