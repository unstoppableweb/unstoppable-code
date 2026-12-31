import { forwardRef, type InputHTMLAttributes, type JSX } from 'react';

export const LabSlider = forwardRef<
  HTMLInputElement,
  Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
    readonly 'aria-label': string;
  }
>(function LabSlider(props, ref): JSX.Element {
  return <input ref={ref} type="range" {...props} />;
});

LabSlider.displayName = 'LabSlider';
