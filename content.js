(() => {
  'use strict';

  // Constants
  const DEFAULT_CHAT_HEIGHT = 150;
  const FALLBACK_HEADER_HEIGHT = 40;
  const MIN_VIDEO_HEIGHT = 120;
  const DIVIDER_HEIGHT = 8;
  const ASPECT_RATIO = 16 / 9;
  // Twitch can show the theatre class for a moment, e.g. while it leaves fullscreen; only act once it stays.
  const THEATRE_GRACE_MS = 1000;
  // Twitch needs a moment to apply the click; clicking again before that would toggle back.
  const THEATRE_CLICK_COOLDOWN_MS = 1500;
  // Twitch only measures the player again on a window resize, so the layout change sends a few.
  const RESIZE_NUDGE_DELAYS_MS = [0, 150, 500];
  // Twitch sometimes moves the player with a transform only, which no observer reports.
  const SAFETY_UPDATE_INTERVAL_MS = 500;

  const CHAT_COLUMN = '.channel-root__right-column';
  const CONTROLS = '.player-controls__right-control-group';
  const SCROLLER = '[data-a-target="root-scroller"], .root-scrollable__content';
  const CHAT_AREAS = '.chat-room, .stream-chat, .video-chat';
  const root = document.documentElement;

  // State
  let active = false;
  let pageActive = false;
  let videoRatio = null;
  let displayOptions = { headerMode: DEFAULT_SETTINGS.headerMode, hideSidebar: DEFAULT_SETTINGS.hideSidebar };

  root.style.setProperty('--cbt-divider-h', DIVIDER_HEIGHT + 'px');

  // Button
  const btn = document.createElement('button');
  btn.id = 'cbt-toggle';
  btn.type = 'button';
  btn.title = chrome.i18n.getMessage('buttonTitle');
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggle();
  });

  function chatIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('fill', 'currentColor');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M2 3h16v10H9l-4 4v-4H2V3z');
    svg.appendChild(path);
    return svg;
  }

  function renderButton() {
    btn.classList.toggle('cbt-on', active);
    if (btn.classList.contains('cbt-in-player')) {
      if (!btn.firstElementChild) btn.replaceChildren(chatIcon());
    } else {
      // Setting the text replaces the text node even when it is unchanged, which the page observer would report.
      const label = chrome.i18n.getMessage(active ? 'buttonOn' : 'buttonOff');
      if (btn.textContent !== label) btn.textContent = label;
    }
  }

  // The player's control bar is not there on every page, so the button floats as a fallback.
  function placeButton() {
    const group = document.querySelector(CONTROLS);
    if (group) {
      if (btn.parentElement !== group) {
        btn.className = 'cbt-in-player';
        btn.replaceChildren();
        group.prepend(btn);
      }
    } else if (btn.parentElement !== document.body) {
      btn.className = 'cbt-floating';
      btn.replaceChildren();
      document.body.appendChild(btn);
    }
    btn.hidden = !isStreamPage();
    renderButton();
  }

  // Divider
  const divider = document.createElement('div');
  divider.id = 'cbt-divider';
  divider.title = chrome.i18n.getMessage('dividerTitle');
  let dragging = false;

  function placeDivider() {
    if (!divider.isConnected) document.body.appendChild(divider);
  }

  function ratioFromPointer(clientY) {
    const player = findPlayer();
    if (!player) return videoRatio;
    const height = clientY - player.getBoundingClientRect().top - DIVIDER_HEIGHT / 2;
    return Math.max(MIN_VIDEO_HEIGHT, height) / window.innerHeight;
  }

  divider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    divider.classList.add('cbt-dragging');
    divider.setPointerCapture(e.pointerId);
  });

  divider.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    videoRatio = ratioFromPointer(e.clientY);
    scheduleUpdate();
  });

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove('cbt-dragging');
    chrome.storage.sync.set({ videoHeightRatio: videoRatio }).catch(() => {});
  }

  divider.addEventListener('pointerup', endDrag);
  divider.addEventListener('pointercancel', endDrag);

  divider.addEventListener('dblclick', () => {
    videoRatio = null;
    scheduleUpdate();
    chrome.storage.sync.remove('videoHeightRatio').catch(() => {});
  });

  // Theatre mode
  let theatreLeftAt = 0;
  let theatreSeenAt = 0;

  // Twitch's button has no stable attribute, but its label contains the Alt+T shortcut.
  function theatreButton() {
    return [...document.querySelectorAll('.player-controls button')].find((b) =>
      /alt\s*\+\s*t/i.test(b.getAttribute('aria-label') || ''),
    );
  }

  function leaveTheatreMode() {
    const button = theatreButton();
    if (button && !button.hasAttribute('data-cbt-hide')) button.setAttribute('data-cbt-hide', '');
    if (!button || !document.querySelector('.persistent-player--theatre')) {
      theatreSeenAt = 0;
      return;
    }
    const now = Date.now();
    if (!theatreSeenAt) theatreSeenAt = now;
    if (now - theatreSeenAt < THEATRE_GRACE_MS || now - theatreLeftAt < THEATRE_CLICK_COOLDOWN_MS) return;
    theatreLeftAt = now;
    button.click();
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (pageActive && e.altKey && e.code === 'KeyT') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );

  // Page
  function isStreamPage() {
    return !!document.querySelector('.channel-root--watch');
  }

  function findPlayer() {
    return document.querySelector('.persistent-player') || document.querySelector('video');
  }

  function minChatHeight() {
    const header = document.querySelector(CHAT_COLUMN + ' .stream-chat-header');
    return header ? Math.ceil(header.getBoundingClientRect().height) : FALLBACK_HEADER_HEIGHT;
  }

  function syncPageState() {
    const next = active && isStreamPage() && !document.fullscreenElement;
    if (next === pageActive) return;
    pageActive = next;
    document.body.classList.toggle('cbt-active', next);
    nudgeLayout();
  }

  // Twitch's elements have no stable class names, so the ones the stylesheet needs are marked here.
  function markChatChain(col) {
    let el = col.querySelector('.stream-chat, .video-chat');
    while (el && el !== col) {
      if (!el.hasAttribute('data-cbt-fill')) el.setAttribute('data-cbt-fill', '');
      el = el.parentElement;
    }
  }

  function markStreamPreview(col) {
    const video = col.querySelector('video');
    if (!video) return;
    let el = video;
    while (
      el.parentElement &&
      el.parentElement !== col &&
      !el.parentElement.querySelector('.chat-scrollable-area__message-container, .chat-input')
    ) {
      el = el.parentElement;
    }
    if (!el.hasAttribute('data-cbt-preview')) el.setAttribute('data-cbt-preview', '');
  }

  // Fallback in case Twitch changes the data-a-target the stylesheet hides the collapse button by.
  function hideCollapseButton() {
    const area = document.querySelector('.right-column') || document;
    area.querySelectorAll('button[aria-label]').forEach((b) => {
      if (/^(einklappen|collapse)/i.test(b.getAttribute('aria-label') || '')) {
        b.setAttribute('data-cbt-hide', '');
      }
    });
  }

  function markPageFrame() {
    const nav = document.querySelector('.top-nav');
    if (nav && nav.offsetHeight > 0) root.style.setProperty('--cbt-nav-h', nav.offsetHeight + 'px');

    const main = document.querySelector('.twilight-main');
    const sidebar = document.querySelector('.side-nav, #side-nav, [data-a-target^="side-nav-bar"]');
    if (!main || !sidebar || main.contains(sidebar)) return;
    let el = sidebar;
    while (el.parentElement && !el.parentElement.contains(main)) el = el.parentElement;
    if (!el.hasAttribute('data-cbt-sidebar')) el.setAttribute('data-cbt-sidebar', '');
  }

  // Layout
  const resizeObserver = new ResizeObserver(() => scheduleUpdate());
  let observedPlayer = null;

  // The player grows once the chat column is gone, which changes the layout again.
  function observePlayer(player) {
    if (observedPlayer === player) return;
    resizeObserver.disconnect();
    if (player) resizeObserver.observe(player);
    observedPlayer = player;
  }

  function update() {
    placeButton();
    const player = findPlayer();
    observePlayer(player);
    syncPageState();
    if (!pageActive || !player) return;
    leaveTheatreMode();

    // Scrolling would move the bottom edge of the video the chat is placed at.
    const scroller = document.querySelector(SCROLLER);
    if (scroller && scroller.scrollTop !== 0) scroller.scrollTop = 0;

    const availableWidth = scroller ? scroller.clientWidth : 0;
    const playerTop = player.getBoundingClientRect().top;
    const chatHeight = videoRatio ? minChatHeight() : DEFAULT_CHAT_HEIGHT;
    let maxHeight = window.innerHeight - playerTop - DIVIDER_HEIGHT - chatHeight;
    if (videoRatio) maxHeight = Math.min(maxHeight, videoRatio * window.innerHeight);
    maxHeight = Math.max(MIN_VIDEO_HEIGHT, maxHeight);
    if (availableWidth > 0) {
      const width = Math.round(Math.min(availableWidth, maxHeight * ASPECT_RATIO));
      root.style.setProperty('--cbt-w', width + 'px');
      root.style.setProperty('--cbt-left', Math.round((availableWidth - width) / 2) + 'px');
    }

    const bottom = Math.round(player.getBoundingClientRect().bottom);
    const top = Math.max(0, Math.min(bottom, window.innerHeight - chatHeight - DIVIDER_HEIGHT));
    root.style.setProperty('--cbt-top', top + 'px');
    placeDivider();

    const col = document.querySelector(CHAT_COLUMN);
    if (col) {
      markChatChain(col);
      markStreamPreview(col);
    }
    hideCollapseButton();
    markPageFrame();
  }

  function nudgeLayout() {
    for (const ms of RESIZE_NUDGE_DELAYS_MS) {
      setTimeout(() => window.dispatchEvent(new Event('resize')), ms);
    }
  }

  let updateQueued = false;
  function scheduleUpdate() {
    if (updateQueued) return;
    updateQueued = true;
    requestAnimationFrame(() => {
      updateQueued = false;
      update();
    });
  }

  // Display options
  function applyDisplayOptions(options) {
    displayOptions = { ...displayOptions, ...options };
    document.body.classList.toggle('cbt-header-hidden', displayOptions.headerMode === 'hidden');
    document.body.classList.toggle('cbt-header-transparent', displayOptions.headerMode === 'transparent');
    document.body.classList.toggle('cbt-sidebar-hidden', !!displayOptions.hideSidebar);
  }

  // Switching
  function apply() {
    syncPageState();
    update();
    nudgeLayout();
    chrome.runtime.sendMessage({ type: 'state', active }).catch(() => {});
  }

  function toggle() {
    active = !active;
    apply();
    chrome.storage.sync.set({ chatBelow: active }).catch(() => {});
  }

  // Page events
  window.addEventListener('resize', scheduleUpdate);
  document.addEventListener('fullscreenchange', () => {
    if (active) apply();
  });

  // Twitch is a single-page app; changes inside the chat are very frequent and do not affect the layout.
  new MutationObserver((mutations) => {
    const relevant = mutations.some((m) => {
      const el = m.target.nodeType === Node.ELEMENT_NODE ? m.target : m.target.parentElement;
      return !el?.closest(CHAT_AREAS) && el !== btn;
    });
    if (relevant) scheduleUpdate();
  }).observe(document.body, { childList: true, subtree: true });

  setInterval(() => {
    if (active) update();
  }, SAFETY_UPDATE_INTERVAL_MS);

  // Storage sync with the toolbar icon, the keyboard shortcut and other tabs
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.videoHeightRatio && !dragging) {
      videoRatio = changes.videoHeightRatio.newValue ?? null;
      scheduleUpdate();
    }
    if (changes.headerMode || changes.hideSidebar) {
      const options = {};
      if (changes.headerMode) options.headerMode = changes.headerMode.newValue;
      if (changes.hideSidebar) options.hideSidebar = changes.hideSidebar.newValue;
      applyDisplayOptions(options);
      if (active) nudgeLayout();
    }
    if (changes.chatBelow && !!changes.chatBelow.newValue !== active) {
      active = !!changes.chatBelow.newValue;
      apply();
    }
  });

  // Start
  chrome.storage.sync.get(DEFAULT_SETTINGS).then((settings) => {
    active = !!settings.chatBelow;
    videoRatio = settings.videoHeightRatio;
    applyDisplayOptions({ headerMode: settings.headerMode, hideSidebar: settings.hideSidebar });
    apply();
  });

  placeButton();
})();
