import { Fragment, type ReactNode } from 'react';
import { REPLAY_MASK_CLASS } from './replay-privacy';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
}

export function withMaskedNames(
  text: string,
  names: readonly (string | null)[],
  maskClassName: string = REPLAY_MASK_CLASS,
): ReactNode {
  const mentioned = names
    .filter((name): name is string => !!name && text.includes(name))
    .sort((a, b) => b.length - a.length);
  if (mentioned.length === 0 || maskClassName === '') return text;
  const pattern = new RegExp(`(${mentioned.map(escapeRegExp).join('|')})`);
  return text.split(pattern).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className={maskClassName}>
        {part}
      </span>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}
