import { forwardRef, type JSX } from 'react';
import { TextInput, type TextInputProps } from '@canopy/ui-shared/components';

type TextFieldProps = Omit<TextInputProps, 'density'>;

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(
  function TextField(props, ref): JSX.Element {
    return <TextInput ref={ref} {...props} />;
  },
);
