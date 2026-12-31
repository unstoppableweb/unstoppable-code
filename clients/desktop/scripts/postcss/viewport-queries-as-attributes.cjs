const postcss = require('postcss');

const VIEWPORT_FEATURE = /\b(width|height|aspect-ratio|orientation)\b/;
const WRITTEN_PREFIX = /^:where\(html((?:\[data-vq-\d+\])+)\)\s+/;
const ROOT_COMPOUND = /^(:root|html)(?![\w-])/;
const TRANSPARENT_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'starting-style',
]);

const QUERIES_PROPERTY = '--canopy-viewport-queries';

function isViewportQuery(node) {
  return (
    node.type === 'atrule' &&
    node.name === 'media' &&
    VIEWPORT_FEATURE.test(node.params) &&
    !/["'|\\]/.test(node.params)
  );
}

function prefixSelector(selector, attribute) {
  const trimmed = selector.trim();
  const written = WRITTEN_PREFIX.exec(trimmed);
  if (written) {
    return `:where(html${written[1]}[${attribute}]) ${trimmed.slice(written[0].length)}`;
  }
  const root = ROOT_COMPOUND.exec(trimmed);
  if (root) {
    return `${root[1]}:where([${attribute}])${trimmed.slice(root[0].length)}`;
  }
  return `:where(html[${attribute}]) ${trimmed}`;
}

function canPrefixContents(container) {
  return (container.nodes ?? []).every((node) => {
    if (node.type === 'rule' || node.type === 'comment') return true;
    if (node.type === 'atrule') {
      return TRANSPARENT_AT_RULES.has(node.name) && canPrefixContents(node);
    }
    return false;
  });
}

function prefixContents(container, attribute) {
  for (const node of container.nodes ?? []) {
    if (node.type === 'rule') {
      node.selectors = node.selectors.map((selector) =>
        prefixSelector(selector, attribute),
      );
    } else if (node.type === 'atrule') {
      prefixContents(node, attribute);
    }
  }
}

function insideStyleRule(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'rule') return true;
  }
  return false;
}

module.exports = function viewportQueriesAsAttributes(options = {}) {
  const files = options.files ?? [];
  return {
    postcssPlugin: 'canopy-viewport-queries-as-attributes',
    OnceExit(root) {
      const file = (root.source?.input?.file ?? '').replace(/\\/g, '/');
      if (!files.some((name) => file.endsWith(name))) return;

      const conditions = [];
      const attributeFor = (params) => {
        const condition = params.replace(/\s+/g, ' ').trim();
        let index = conditions.indexOf(condition);
        if (index === -1) index = conditions.push(condition) - 1;
        return `data-vq-${index}`;
      };

      const splitRule = (rule) => {
        if (!rule.nodes?.some(isViewportQuery)) return [rule];
        if (insideStyleRule(rule)) return [rule];
        const parts = [];
        let own = rule.clone({ nodes: [] });
        for (const child of rule.nodes) {
          if (!isViewportQuery(child)) {
            own.append(child.clone());
            continue;
          }
          if (own.nodes.length > 0) parts.push(own);
          own = rule.clone({ nodes: [] });
          const under = rule.clone({ nodes: [] });
          const attribute = attributeFor(child.params);
          under.selectors = rule.selectors.map((selector) =>
            prefixSelector(selector, attribute),
          );
          for (const inner of child.nodes ?? []) under.append(inner.clone());
          parts.push(...splitRule(under));
        }
        if (own.nodes.length > 0) parts.push(own);
        return parts;
      };

      const rewriteNested = (rule, pseudoElement) => {
        const hasPseudoElement = pseudoElement || rule.selector.includes('::');
        for (const child of [...(rule.nodes ?? [])]) {
          if (child.type === 'rule') {
            rewriteNested(child, hasPseudoElement);
          } else if (
            isViewportQuery(child) &&
            !hasPseudoElement &&
            rule.parent?.type === 'rule'
          ) {
            const under = postcss.rule({
              selector: `:where(html[${attributeFor(child.params)}]) &`,
            });
            for (const inner of [...(child.nodes ?? [])]) under.append(inner);
            child.replaceWith(under);
            rewriteNested(under, hasPseudoElement);
          } else if (child.type === 'atrule') {
            for (const inner of child.nodes ?? []) {
              if (inner.type === 'rule') rewriteNested(inner, hasPseudoElement);
            }
          }
        }
      };

      const rewrite = (container) => {
        for (const node of [...(container.nodes ?? [])]) {
          if (node.type === 'rule') {
            const parts = splitRule(node);
            if (parts.length !== 1 || parts[0] !== node) {
              node.replaceWith(parts);
            }
            for (const part of parts) rewriteNested(part, false);
            continue;
          }
          if (node.type !== 'atrule') continue;
          if (isViewportQuery(node) && canPrefixContents(node)) {
            prefixContents(node, attributeFor(node.params));
            const lifted = node.nodes ?? [];
            const holder = postcss.root();
            for (const inner of [...lifted]) holder.append(inner);
            rewrite(holder);
            node.replaceWith(holder.nodes);
            continue;
          }
          rewrite(node);
        }
      };
      rewrite(root);

      if (conditions.length === 0) return;
      root.append(
        postcss.rule({
          selector: ':root',
          nodes: [
            postcss.decl({
              prop: QUERIES_PROPERTY,
              value: `"${conditions.join('|')}"`,
            }),
          ],
        }),
      );
    },
  };
};
module.exports.postcss = true;
