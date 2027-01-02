import type { Plugin } from 'vite';

export function componentsLabScriptedPointer(): Plugin {
  return {
    name: 'components-lab-scripted-pointer',
    transform(code, id) {
      if (!/\.css(?:$|\?)/.test(id)) return null;
      return code
        .replace(/(?<!\\):hover\b/g, ':is(:hover,[data-hover])')
        .replace(/(?<!\\):active\b/g, ':is(:active,[data-pressed])');
    },
  };
}
