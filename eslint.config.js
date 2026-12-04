import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['tests/e2e/output/'] },
  js.configs.recommended,

  // Extension
  {
    files: ['settings.js', 'background.js', 'content.js', 'store/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser, ...globals.webextensions },
    },
  },
  {
    files: ['background.js'],
    languageOptions: {
      globals: { ...globals.serviceworker },
    },
  },
  {
    files: ['background.js', 'content.js'],
    languageOptions: {
      globals: { DEFAULT_SETTINGS: 'readonly', HEADER_MODES: 'readonly' },
    },
  },

  // Tooling
  {
    files: ['eslint.config.js', 'tests/**/*.mjs'],
    languageOptions: {
      globals: globals.node,
    },
  },

  // Code that Playwright runs in the page or the service worker
  {
    files: ['tests/e2e/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser, ...globals.webextensions },
    },
  },
];
