import notProseAsClass from '../../scripts/postcss/not-prose-as-class.cjs';

// Turbopack takes plugins as an array of instances as well as by name.
// Viewport media queries stay as they are here, unlike in the desktop
// build: see "Style costs shared with desktop" in
// `docs/web-app-performance.md`.
const config = {
  plugins: [['@tailwindcss/postcss', {}], notProseAsClass()],
};

export default config;
