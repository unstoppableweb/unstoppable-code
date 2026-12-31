import type { InputHTMLAttributes, JSX } from 'react';

export function LabComposerReplicaInput(
  props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
    readonly 'aria-label': string;
  },
): JSX.Element {
  return <input type="text" {...props} />;
}
