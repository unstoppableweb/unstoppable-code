const notProseAsClass = require('./scripts/postcss/not-prose-as-class.cjs');
const viewportQueriesAsAttributes = require('./scripts/postcss/viewport-queries-as-attributes.cjs');

module.exports = {
  plugins: [
    require('@tailwindcss/postcss')(),
    notProseAsClass(),
    viewportQueriesAsAttributes({
      files: ['apps/desktop-app/src/renderer/src/styles/globals.css'],
    }),
  ],
};
