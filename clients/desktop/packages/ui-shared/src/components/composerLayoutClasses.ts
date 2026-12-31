import type { CSSProperties } from 'react';

export const ONE_LINE_COMPOSER_CLASS_NAMES = {
  box: 'flex items-end gap-2 p-2',
  expandedBox: 'flex flex-col justify-end',
  editor: 'order-3 min-w-0 flex-1',
  editorContainer:
    'max-h-8 min-h-8 cursor-text overflow-hidden px-1 py-1.5 [&_[data-slate-placeholder]]:truncate',
  leading: 'order-1',
} as const;

export const ONE_LINE_COMPOSER_BOX_STYLE: CSSProperties = {
  borderRadius: 24,
};
