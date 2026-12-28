const js = require('@eslint/js');
const globals = require('globals');

const unused = { argsIgnorePattern: '^(_|next|req)', varsIgnorePattern: '^[A-Z]' };

module.exports = [
  { ignores: ['**/node_modules/', '**/dist/', '**/coverage/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'no-unused-vars': ['error', unused] },
  },
  {
    files: ['**/test/**/*.js', 'tests/**/*.js'],
    languageOptions: { globals: { ...globals.jest } },
  },
  {
    files: ['web/**/*.{js,jsx}'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: { 'no-unused-vars': ['error', unused] },
  },
];
