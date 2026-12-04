import js from '@eslint/js';
import globals from 'globals';

export default [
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
];
