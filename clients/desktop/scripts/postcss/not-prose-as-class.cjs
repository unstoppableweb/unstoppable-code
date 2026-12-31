const notProseAsClass = () => ({
  postcssPlugin: 'canopy-not-prose-as-class',
  OnceExit(root) {
    root.walkRules((rule) => {
      if (!rule.selector.includes('not-prose')) return;
      rule.selector = rule.selector.replace(
        /\[class~=(["']?)not-prose\1\]/g,
        '.not-prose',
      );
    });
  },
});
notProseAsClass.postcss = true;

module.exports = notProseAsClass;
