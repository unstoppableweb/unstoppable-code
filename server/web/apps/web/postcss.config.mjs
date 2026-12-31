import notProseAsClass from '../../scripts/postcss/not-prose-as-class.cjs';

const config = {
  plugins: [['@tailwindcss/postcss', {}], notProseAsClass()],
};

export default config;
