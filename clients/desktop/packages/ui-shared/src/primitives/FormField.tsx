'use client';

import {
  Children,
  Fragment,
  isValidElement,
  useId,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { FieldError } from './Field';
import { FormFieldContext } from './form-field-context';

export { useInFormField } from './form-field-context';

export const FORM_FIELD_LABEL_CLASS = 'text-xs font-medium fg-primary';

export const FORM_FIELD_DESCRIPTION_CLASS = 'text-xs text-pretty fg-tertiary';

export function ControlLabel({
  id,
  htmlFor,
  appearance,
  children,
  'aria-hidden': hidden,
}: {
  readonly id?: string;
  readonly htmlFor?: string;
  readonly appearance: 'field' | 'field-with-action' | 'inline';
  readonly children: ReactNode;
  readonly 'aria-hidden'?: boolean;
}): JSX.Element {
  const className =
    appearance === 'inline'
      ? undefined
      : `${FORM_FIELD_LABEL_CLASS}${appearance === 'field-with-action' ? ' col-start-1' : ''}`;
  if (htmlFor === undefined) {
    return (
      <span id={id} className={className} aria-hidden={hidden}>
        {children}
      </span>
    );
  }
  return (
    <label id={id} htmlFor={htmlFor} className={className} aria-hidden={hidden}>
      {children}
    </label>
  );
}

export interface FormFieldControlProps {
  readonly id: string;
  readonly 'aria-describedby': string | undefined;
  readonly 'aria-invalid': true | undefined;
}

export interface FormFieldProps {
  readonly label: ReactNode;
  readonly labelMeta?: ReactNode;
  readonly id?: string;
  readonly labelId?: string;
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly announce?: boolean;
  readonly errorId?: string;
  readonly trailingAction?: ReactNode;
  readonly dataTestId?: string;
  readonly children:
    | ReactNode
    | ((control: FormFieldControlProps) => ReactNode);
}

function hasContent(node: ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== '';
}

function hasActionContent(node: ReactNode): boolean {
  return Children.toArray(node).some((child) =>
    isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment
      ? hasActionContent(child.props.children)
      : hasContent(child),
  );
}

export function FormField({
  label,
  labelMeta,
  id,
  labelId,
  description,
  error,
  announce = false,
  errorId: errorIdProp,
  trailingAction,
  dataTestId,
  children,
}: FormFieldProps): JSX.Element {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const errorId = errorIdProp ?? `${controlId}-error`;
  const rendersControl = typeof children === 'function';
  const descriptionId = `${rendersControl ? controlId : generatedId}-description`;
  const contextLabelId = labelId ?? `${generatedId}-label`;
  const showError = hasContent(error);
  const showDescription = hasContent(description);
  const showTrailingAction = hasActionContent(trailingAction);
  const fieldContext = useMemo(
    () => ({
      controlId: id,
      labelId: contextLabelId,
      describedBy: showDescription ? descriptionId : undefined,
    }),
    [id, contextLabelId, showDescription, descriptionId],
  );
  const describedBy =
    [showError ? errorId : null, showDescription ? descriptionId : null]
      .filter((value): value is string => value !== null)
      .join(' ') || undefined;
  const errorContent = showError ? (
    <FieldError
      id={errorId}
      announce={announce}
      data-testid={dataTestId ? `${dataTestId}-error` : undefined}
    >
      {error}
    </FieldError>
  ) : null;
  return (
    <div
      className={
        showTrailingAction
          ? 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1.5'
          : 'flex flex-col gap-1.5'
      }
      data-testid={dataTestId}
    >
      <ControlLabel
        id={rendersControl ? labelId : contextLabelId}
        htmlFor={rendersControl ? controlId : id}
        appearance={showTrailingAction ? 'field-with-action' : 'field'}
      >
        {label}
        {hasActionContent(labelMeta) && (
          <span className="pl-2 empty:pl-0">{labelMeta}</span>
        )}
      </ControlLabel>
      <div
        className={`flex min-w-0${rendersControl ? ' flex-col' : ''}${showTrailingAction ? ' col-start-1 row-start-2 self-start' : ''}`}
      >
        {typeof children === 'function' ? (
          children({
            id: controlId,
            'aria-describedby': describedBy,
            'aria-invalid': showError ? true : undefined,
          })
        ) : (
          <FormFieldContext.Provider value={fieldContext}>
            {children}
          </FormFieldContext.Provider>
        )}
      </div>
      {showTrailingAction && (
        <div className="col-start-2 row-start-2 flex max-h-9 items-center self-stretch pointer-coarse:max-h-11">
          {trailingAction}
        </div>
      )}
      {showTrailingAction && errorContent ? (
        <div className="col-start-1">{errorContent}</div>
      ) : (
        errorContent
      )}
      {showDescription ? (
        <p
          id={descriptionId}
          className={`${FORM_FIELD_DESCRIPTION_CLASS}${showTrailingAction ? ' col-start-1' : ''}`}
        >
          {description}
        </p>
      ) : null}
    </div>
  );
}
