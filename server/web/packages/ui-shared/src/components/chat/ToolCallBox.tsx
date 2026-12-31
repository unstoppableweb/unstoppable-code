import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { CodeBlock } from '../../primitives/CodeBlock';

export const ToolCallBoxLabelContext = createContext<string | undefined>(
  undefined,
);

export function useToolCallBoxLabel(): string | undefined {
  return useContext(ToolCallBoxLabelContext);
}

function ToolCallBoxLabel({ children }: { children: string }): JSX.Element {
  return (
    <span
      className="block select-none pb-1 font-sans text-xs fg-tertiary"
      data-testid="tool-call-box-label"
    >
      {children}
    </span>
  );
}

export function ToolCallBox({
  label,
  children,
  dataTestId,
}: {
  label?: string;
  children: ReactNode;
  dataTestId?: string;
}): JSX.Element {
  return (
    <CodeBlock
      variant="output-preview"
      className="max-h-75"
      data-testid={dataTestId}
    >
      {label === undefined ? null : (
        <ToolCallBoxLabel>{label}</ToolCallBoxLabel>
      )}
      {children}
    </CodeBlock>
  );
}
