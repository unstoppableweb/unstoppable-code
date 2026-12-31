import type { FieldsetHTMLAttributes, JSX, ReactNode, Ref } from 'react';
import { SPACE_ROLE_GAP_CLASS, type SpaceRole } from './Stack';

export interface FieldsetProps extends Omit<
  FieldsetHTMLAttributes<HTMLFieldSetElement>,
  'children' | 'className' | 'style'
> {
  readonly legend: ReactNode;
  readonly gap?: SpaceRole | 'control';
  readonly className?: string;
  readonly children?: ReactNode;
  readonly ref?: Ref<HTMLFieldSetElement>;
}

export function Fieldset({
  legend,
  gap = 'group',
  className,
  children,
  ref,
  ...attributes
}: FieldsetProps): JSX.Element {
  return (
    <fieldset
      {...attributes}
      ref={ref}
      className={`m-0 flex min-w-0 flex-col border-0 p-0 ${gap === 'control' ? 'gap-1.5' : SPACE_ROLE_GAP_CLASS[gap]}${className ? ` ${className}` : ''}`}
    >
      <legend className="float-left flex w-full p-0">{legend}</legend>
      {children}
    </fieldset>
  );
}
