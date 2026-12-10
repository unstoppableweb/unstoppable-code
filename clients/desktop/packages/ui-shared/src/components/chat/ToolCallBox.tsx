import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { CodeBlock } from '../../primitives/CodeBlock';

/**
 * The name an opened step gives the output box it hands to a host's viewer,
 * such as "Output" or "Error", so that viewer draws it inside its own box.
 * Unset when the step shows one box and names nothing.
 */
export const ToolCallBoxLabelContext = createContext<string | undefined>(
  undefined,
);

/** The name of the output box a host viewer draws, when the step names it. */
export function useToolCallBoxLabel(): string | undefined {
  return useContext(ToolCallBoxLabelContext);
}

/**
 * The small name at the top of an opened step's box. It sits inside the box,
 * in the reading font, and is left out of a text selection so a copied
 * command or output carries only the box's text.
 */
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

/**
 * An opened step's box of text: its input or its output. With a label, the
 * box names itself on its first line.
 */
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
