export const AGENT_VISUAL_CONTROL_STYLES = `
:root {
  --shadow-sm: var(--shadow-surface-sm);
  --shadow-lg: var(--shadow-surface-lg);
}
:where(button, input, select, textarea, label, span[data-button]) {
  font-synthesis: none;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
:where(button, input, select, textarea) {
  font: inherit;
  accent-color: var(--bg-accent);
}
:where(label) {
  font: 450 13px/18px var(--font-sans);
}
:root
  :is(
    input:not([type]),
    input[type='text'],
    input[type='number'],
    input[type='email'],
    input[type='url'],
    input[type='search'],
    input[type='tel'],
    input[type='password'],
    textarea,
    select
  ):not([data-unstyled], [hidden]) {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  min-height: 36px;
  padding: 7px 11px;
  font: 400 14px/20px var(--font-sans);
  color: var(--fg-primary);
  background: transparent;
  border: 0.5px solid var(--line-base);
  border-radius: var(--radius-lg, 12px);
  &[type='number'] {
    font-variant-numeric: tabular-nums;
  }
  &::placeholder {
    color: var(--fg-tertiary);
  }
  &:focus {
    border-color: var(--fg-tertiary);
    outline: 4px solid var(--line-base);
    outline-offset: 0;
  }
  &[aria-invalid='true'] {
    border-color: var(--line-destructive);
  }
  &[aria-invalid='true']:focus {
    outline-color: var(--bg-destructive-muted);
  }
  &:disabled {
    background: var(--bg-disabled);
    color: var(--fg-disabled);
    cursor: not-allowed;
  }
  @media (pointer: coarse) {
    min-height: 44px;
    font: 400 16px/24px var(--font-sans);
  }
  @media (forced-colors: active) {
    &:focus {
      outline: 2px solid Highlight;
    }
  }
}

:root
  :is(
    button:where(:not([class], [role], th *)),
    button[data-button],
    span[data-button]
  ):not([data-unstyled], [hidden]) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  vertical-align: middle;
  box-sizing: border-box;
  max-width: 100%;
  min-height: 32px;
  padding: 6px 12px;
  font: 450 14px/20px var(--font-sans);
  border: 0;
  border-radius: 9999px;
  background: var(--bg-quaternary);
  color: var(--fg-primary);
  box-shadow: var(--shadow-sm);
  &:enabled {
    cursor: pointer;
  }
  &:enabled:is(:hover, [aria-expanded='true'], [aria-pressed='true']) {
    background-image: linear-gradient(var(--bg-subtle), var(--bg-subtle));
  }
  &[data-button='primary'] {
    color: var(--fg-emphasis);
    background: var(--bg-accent);
    box-shadow: none;
    &:enabled:is(:hover, [aria-pressed='true']) {
      background: var(--bg-accent-hover);
    }
  }
  &[data-button='ghost'] {
    color: var(--fg-secondary);
    background: transparent;
    box-shadow: none;
    &:enabled:is(:hover, [aria-expanded='true'], [aria-pressed='true']) {
      color: var(--fg-primary);
      background: var(--bg-subtle);
    }
  }
  &:has(> kbd:last-child) {
    padding-inline-end: 7px;
  }
  & > kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    box-sizing: border-box;
    margin: 0;
    margin-inline-start: 2px;
    padding: 0 5px;
    border-radius: 9999px;
    color: inherit;
    background: color-mix(in srgb, currentColor 10%, transparent);
    font: 400 11px/1 var(--font-sans);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  &:focus-visible {
    outline: 2px solid var(--line-focus);
    outline-offset: 2px;
  }
  &:disabled {
    color: var(--fg-disabled);
    box-shadow: none;
    cursor: not-allowed;
  }
  &:disabled:not([data-button='ghost']) {
    background: var(--bg-disabled);
  }
  @media (prefers-reduced-motion: no-preference) {
    transition: scale 150ms;
    &:enabled:active {
      scale: 0.97;
    }
  }
  @media (pointer: coarse) {
    min-height: 44px;
  }
  @media (forced-colors: active) {
    outline: thin solid ButtonText;
  }
}

:where(input[type='range']:not([data-unstyled], [hidden])) {
  display: block;
  margin: 0;
  width: 100%;
}
:root input[type='range']:not([data-unstyled], [hidden]) {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  height: 28px;
  padding: 0;
  cursor: pointer;
  accent-color: var(--bg-accent);
  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  &:focus-visible {
    outline: 2px solid var(--line-focus);
    outline-offset: 2px;
    border-radius: 9999px;
  }
  @media (pointer: coarse) {
    height: 44px;
  }
  @media (forced-colors: none) {
    appearance: none;
    background: transparent;
    overflow: visible;
    &::-webkit-slider-runnable-track {
      --fill-end: calc(14px + (100% - 28px) * var(--visual-range-progress, 0));
      height: 20px;
      border-radius: 9999px;
      background: linear-gradient(
        var(--visual-range-direction, to right),
        var(--bg-accent) var(--fill-end),
        transparent var(--fill-end)
      ) var(--bg-muted);
    }
    &:dir(rtl)::-webkit-slider-runnable-track {
      --visual-range-direction: to left;
    }
    &::-webkit-slider-thumb {
      appearance: none;
      box-sizing: border-box;
      width: 28px;
      height: 28px;
      margin-top: -4px;
      border-radius: 50%;
      background: var(--fg-emphasis);
      box-shadow: var(--shadow-lg);
    }
    &::-moz-range-track {
      height: 20px;
      border-radius: 9999px;
      background: var(--bg-muted);
    }
    &::-moz-range-progress {
      height: 20px;
      border-radius: 9999px;
      background: var(--bg-accent);
    }
    &::-moz-range-thumb {
      box-sizing: border-box;
      width: 28px;
      height: 28px;
      border: 0;
      border-radius: 50%;
      background: var(--fg-emphasis);
      box-shadow: var(--shadow-lg);
    }
  }
}
`;

export const AGENT_VISUAL_RANGE_SCRIPT = `
(() => {
  if (!CSS.supports('selector(input::-webkit-slider-runnable-track)')) return;
  const installed = new WeakSet();
  function paint(input) {
    if (input.type !== 'range' || input.hasAttribute('data-unstyled')) {
      input.style.removeProperty('--visual-range-progress');
      return;
    }
    const min = parseFloat(input.min) || 0;
    const upper = parseFloat(input.max);
    const max = Number.isFinite(upper) ? upper : 100;
    const progress = max > min ? (input.valueAsNumber - min) / (max - min) : 0;
    input.style.setProperty('--visual-range-progress', String(progress));
  }
  function install(input) {
    if (installed.has(input)) return paint(input);
    if (input.type !== 'range' || input.hasAttribute('data-unstyled')) return;
    installed.add(input);
    paint(input);
    input.addEventListener('input', () => paint(input));
    for (const key of ['value', 'valueAsNumber', 'stepUp', 'stepDown']) {
      if (!Object.isExtensible(input) || Object.hasOwn(input, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, key);
      const method = descriptor?.set ? 'set' : 'value';
      const native = descriptor?.[method];
      if (typeof native !== 'function') continue;
      descriptor[method] = function(...args) {
        const result = native.apply(this, args);
        paint(this);
        return result;
      };
      Object.defineProperty(input, key, { ...descriptor, enumerable: false });
    }
  }
  const scan = root => root.querySelectorAll('input[type="range"]').forEach(install);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof HTMLInputElement) {
        install(record.target);
      }
      for (const node of record.addedNodes) {
        if (node instanceof HTMLInputElement) install(node);
        else if (node.childElementCount) scan(node);
      }
    }
  }).observe(document, {
    subtree: true, childList: true,
    attributeFilter: ['type', 'min', 'max', 'step', 'value', 'data-unstyled']
  });
  document.addEventListener('reset', () => requestAnimationFrame(() => scan(document)), true);
})();
`;
