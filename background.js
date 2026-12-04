importScripts('settings.js');

// Toolbar icon
function iconPaths(on) {
  const state = on ? 'on' : 'off';
  return {
    16: `icons/icon-${state}-16.png`,
    32: `icons/icon-${state}-32.png`,
    48: `icons/icon-${state}-48.png`,
  };
}

function stateTitle(on) {
  return chrome.i18n.getMessage(on ? 'titleOn' : 'titleOff');
}

async function isChatBelow() {
  const { chatBelow } = await chrome.storage.sync.get({ chatBelow: DEFAULT_SETTINGS.chatBelow });
  return !!chatBelow;
}

async function updateIcon(on) {
  try {
    if (on === undefined) on = await isChatBelow();
    await chrome.action.setIcon({ path: iconPaths(on) });
  } catch (error) {
    console.warn('Could not update icon:', error);
  }
}

// Every Twitch tab follows the stored state through storage.onChanged.
async function toggle() {
  const on = !(await isChatBelow());
  await chrome.storage.sync.set({ chatBelow: on });
  updateIcon(on);
}

// Context menu
const HEADER_ITEM_PREFIX = 'header-';

async function createMenu() {
  const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  await new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
  chrome.contextMenus.create({ id: 'header', title: chrome.i18n.getMessage('menuHeader'), contexts: ['action'] });
  for (const mode of HEADER_MODES) {
    chrome.contextMenus.create({
      id: HEADER_ITEM_PREFIX + mode,
      parentId: 'header',
      type: 'radio',
      title: chrome.i18n.getMessage(`menuHeader_${mode}`),
      checked: settings.headerMode === mode,
      contexts: ['action'],
    });
  }
  chrome.contextMenus.create({
    id: 'hideSidebar',
    type: 'checkbox',
    title: chrome.i18n.getMessage('menuHideSidebar'),
    checked: !!settings.hideSidebar,
    contexts: ['action'],
  });
}

// Callbacks instead of promises, which contextMenus only returns in newer browser versions.
function updateMenuItem(id, checked) {
  chrome.contextMenus.update(id, { checked }, () => void chrome.runtime.lastError);
}

chrome.contextMenus.onClicked.addListener((info) => {
  const id = String(info.menuItemId);
  if (id.startsWith(HEADER_ITEM_PREFIX)) {
    chrome.storage.sync.set({ headerMode: id.slice(HEADER_ITEM_PREFIX.length) });
  } else if (id === 'hideSidebar') {
    chrome.storage.sync.set({ hideSidebar: !!info.checked });
  }
});

// Events
chrome.action.onClicked.addListener(toggle);

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-chat-below') toggle();
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'state' || sender.tab?.id === undefined) return;
  chrome.action.setTitle({ tabId: sender.tab.id, title: stateTitle(!!message.active) }).catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.chatBelow) updateIcon(!!changes.chatBelow.newValue);
  if (changes.headerMode) {
    updateMenuItem(HEADER_ITEM_PREFIX + (changes.headerMode.newValue ?? DEFAULT_SETTINGS.headerMode), true);
  }
  if (changes.hideSidebar) updateMenuItem('hideSidebar', !!changes.hideSidebar.newValue);
});

chrome.runtime.onInstalled.addListener(() => {
  updateIcon();
  createMenu();
});
chrome.runtime.onStartup.addListener(() => updateIcon());
updateIcon();
