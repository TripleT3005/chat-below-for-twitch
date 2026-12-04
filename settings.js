/* exported DEFAULT_SETTINGS, HEADER_MODES */

// Loaded as a classic script by the content script and the service worker, which share these values.
const HEADER_MODES = Object.freeze(['normal', 'transparent', 'hidden']);

// The property names are the keys in chrome.storage.sync and must not change.
const DEFAULT_SETTINGS = Object.freeze({
  chatBelow: false,
  videoHeightRatio: null,
  headerMode: 'normal',
  hideSidebar: false,
});
