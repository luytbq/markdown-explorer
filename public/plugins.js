/**
 * The page half of plugins: the dock that holds their views, and the ctx each
 * plugin's client module is activated with. app.js owns the document, the event
 * stream and the banner; it hands this module an adapter for them, and tells it
 * when the stream opens, fails or brings a plugin event.
 *
 * Everything a plugin passes in (titles, summaries, toast text) reaches the DOM
 * through textContent. Every callback a plugin gives ctx runs inside a guard, so
 * a throwing plugin breaks its own view and nothing else.
 */

const ACTIVATE_MS = 5000;
const PROVIDER_WAIT_MS = 5000;
const TOAST_MS = 4000;
const BADGE_MS = 1000;
const SUMMARY_MAX = 40;
const DOCK_KEY = 'mdx:dock';
const DEFAULT_HEIGHT = 240;
const MIN_HEIGHT = 120;
const MOBILE = matchMedia('(max-width: 760px)');

const FEATURES = new Set([
  'container:dock',
  'document.save',
  'document.open',
  'document.selection',
  'document.isComposing',
  'ui.toast',
]);
const LEVELS = new Set(['ok', 'attention', 'critical']);
const MARKS = { ok: '✓', attention: '▲', critical: '✕' };

const BASE_CSS = `
:host { color: var(--mdv-fg); font: 14px/1.45 var(--mdv-font-ui); }
* { box-sizing: border-box; }
.mdv-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--mdv-space-2); }
.mdv-stack { display: flex; flex-direction: column; gap: var(--mdv-space-2); }
.mdv-muted { color: var(--mdv-fg-muted); }
.mdv-button {
  padding: 4px 12px; border: 1px solid var(--mdv-border); border-radius: var(--mdv-radius);
  background: var(--mdv-bg); color: var(--mdv-fg); font: inherit; cursor: pointer;
}
.mdv-button:hover:not(:disabled) { background: var(--mdv-hover); }
.mdv-button:disabled { opacity: 0.55; cursor: default; }
.mdv-button--primary { border-color: var(--mdv-accent); background: var(--mdv-accent); color: var(--mdv-bg); }
.mdv-button--primary:hover:not(:disabled) { background: var(--mdv-accent); filter: brightness(1.08); }
.mdv-button--danger { border-color: var(--mdv-critical); color: var(--mdv-critical); }
.mdv-input, .mdv-textarea {
  width: 100%; padding: 6px 8px; border: 1px solid var(--mdv-border); border-radius: var(--mdv-radius);
  background: var(--mdv-bg); color: var(--mdv-fg); font: inherit;
}
.mdv-textarea { min-height: 4.5em; resize: vertical; }
.mdv-input:focus, .mdv-textarea:focus { outline: 2px solid var(--mdv-accent-bg); border-color: var(--mdv-accent); }
.mdv-status--ok { color: var(--mdv-ok); }
.mdv-status--attention { color: var(--mdv-attention); }
.mdv-status--critical { color: var(--mdv-critical); }
`;

const baseSheet = new CSSStyleSheet();
baseSheet.replaceSync(BASE_CSS);

/** A Disposable that does nothing: what a plugin in error gets for a late registration. */
const NOOP = Object.freeze({ dispose() {} });

const once = (fn) => {
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      fn();
    },
  };
};

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const readJson = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const writeJson = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode or full: the dock still works, it just forgets
  }
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * @param adapter {
 *   api(rel): url,  mainEl, contentEl,
 *   readOnly(): boolean,  theme(): 'light'|'dark',
 *   showBanner(text, actions),
 *   document: { path(), mode(), isDirty(), isComposing(), selection(), open(path, opts), save() },
 * }
 */
export function createPluginPage(adapter) {
  const plugins = new Map(); // name --> record
  const views = []; // every dock view, in tab order
  const commands = new Map(); // id --> { plugin, handler }
  const retained = new Map(); // `${plugin}\0${type}` --> data
  const lastSeq = new Map(); // `${plugin}\0${type}` --> `${instance}:${seq}` of the last event delivered
  let streamState = 'connecting';
  let everOpened = false;
  let brokenSinceOpen = false;
  let pluginListKey = null;
  let dock = null;
  const stateListeners = new Set();
  const themeListeners = new Set();
  const docListeners = new Set();
  let lastDoc = null;

  // Toasts ------------------------------------------------------------------

  const toastsEl = el('div', 'mdx-toasts');
  toastsEl.setAttribute('role', 'status');
  toastsEl.setAttribute('aria-live', 'polite');
  document.body.append(toastsEl);

  function toast(text, { level = null } = {}) {
    const item = el('div', `mdx-toast${LEVELS.has(level) ? ` mdx-toast--${level}` : ''}`, String(text));
    toastsEl.append(item);
    setTimeout(() => item.remove(), TOAST_MS);
  }

  // Errors ------------------------------------------------------------------

  function report(plugin, where, err) {
    console.error(`[mdv plugin ${plugin.name}] ${where}:`, err);
    if (plugin.reported) return;
    plugin.reported = true;
    toast(`Plugin ${plugin.displayName} hit an error`, { level: 'critical' });
  }

  /** Runs a plugin callback; a throw or a rejection is reported, never propagated. */
  function guard(plugin, where, fn, ...args) {
    try {
      const result = fn(...args);
      if (result && typeof result.then === 'function') result.catch((err) => report(plugin, where, err));
      return result;
    } catch (err) {
      report(plugin, where, err);
      return undefined;
    }
  }

  // Theme -------------------------------------------------------------------

  new MutationObserver(() => themeListeners.forEach((fn) => fn())).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => themeListeners.forEach((fn) => fn()));

  // The dock ----------------------------------------------------------------

  function buildDock() {
    const saved = readJson(DOCK_KEY, {});
    const root = el('section', 'mdx-dock');
    root.setAttribute('aria-label', 'Plugins');
    const resize = el('div', 'mdx-dock-resize');
    resize.setAttribute('aria-hidden', 'true');
    const bar = el('div', 'mdx-dock-bar');
    const scrollLeft = el('button', 'mdx-dock-scroll', '‹');
    const scrollRight = el('button', 'mdx-dock-scroll', '›');
    for (const b of [scrollLeft, scrollRight]) {
      b.type = 'button';
      b.tabIndex = -1;
      b.setAttribute('aria-hidden', 'true');
    }
    const tabs = el('div', 'mdx-dock-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Plugin views');
    const toggle = el('button', 'mdx-dock-toggle');
    toggle.type = 'button';
    const panels = el('div', 'mdx-dock-panels');
    const live = el('div', 'mdx-dock-live');
    live.setAttribute('aria-live', 'polite');
    bar.append(scrollLeft, tabs, scrollRight, toggle);
    root.append(resize, bar, panels, live);
    document.body.append(root);

    dock = {
      root,
      tabs,
      panels,
      toggle,
      live,
      collapsed: saved.collapsed === true,
      selected: typeof saved.selected === 'string' ? saved.selected : null,
      height: Number.isFinite(saved.height) ? saved.height : DEFAULT_HEIGHT,
    };

    scrollLeft.addEventListener('click', () => tabs.scrollBy({ left: -160 }));
    scrollRight.addEventListener('click', () => tabs.scrollBy({ left: 160 }));
    const refreshScrollers = () => {
      const overflow = tabs.scrollWidth > tabs.clientWidth + 1;
      scrollLeft.hidden = !overflow;
      scrollRight.hidden = !overflow;
    };
    tabs.addEventListener('scroll', refreshScrollers);
    new ResizeObserver(refreshScrollers).observe(tabs);

    toggle.addEventListener('click', () => setCollapsed(!dock.collapsed));

    tabs.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const shown = views.filter((v) => v.tab);
      const at = shown.findIndex((v) => v.tab === document.activeElement);
      if (at === -1) return;
      const next = shown[(at + (event.key === 'ArrowRight' ? 1 : -1) + shown.length) % shown.length];
      event.preventDefault();
      next.tab.focus();
      select(next);
    });

    // Escape that no view handled: back to the document.
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      document.activeElement?.blur?.();
      adapter.contentEl.focus({ preventScroll: true });
    });

    resize.addEventListener('pointerdown', (event) => {
      if (dock.collapsed) return;
      event.preventDefault();
      resize.setPointerCapture(event.pointerId);
      const startY = event.clientY;
      const startH = dock.height;
      const move = (e) => applyHeight(startH + (startY - e.clientY));
      const up = () => {
        resize.removeEventListener('pointermove', move);
        resize.removeEventListener('pointerup', up);
        persist();
      };
      resize.addEventListener('pointermove', move);
      resize.addEventListener('pointerup', up);
    });

    // Floats over the middle column, as wide as it is.
    const place = () => {
      if (MOBILE.matches) {
        root.style.left = '';
        root.style.width = '';
        return;
      }
      const box = adapter.mainEl.getBoundingClientRect();
      root.style.left = `${box.left}px`;
      root.style.width = `${box.width}px`;
    };
    new ResizeObserver(place).observe(adapter.mainEl);
    addEventListener('resize', place);
    MOBILE.addEventListener('change', () => {
      place();
      applyHeight(dock.height);
    });
    place();

    // The document and the editor keep their last line clear of the dock.
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--mdv-dock-h', `${root.offsetHeight}px`);
    }).observe(root);

    applyHeight(dock.height);
    applyCollapsed();
  }

  function maxHeight() {
    return Math.round(innerHeight * (MOBILE.matches ? 0.7 : 0.6));
  }

  function applyHeight(h) {
    dock.height = Math.max(MIN_HEIGHT, Math.min(maxHeight(), Math.round(h)));
    dock.panels.style.height = `${dock.height}px`;
  }

  function persist() {
    writeJson(DOCK_KEY, { collapsed: dock.collapsed, selected: dock.selected, height: dock.height });
  }

  function applyCollapsed() {
    dock.root.dataset.collapsed = String(dock.collapsed);
    dock.panels.hidden = dock.collapsed;
    dock.toggle.textContent = dock.collapsed ? '▴' : '▾';
    dock.toggle.setAttribute('aria-expanded', String(!dock.collapsed));
    dock.toggle.setAttribute('aria-label', dock.collapsed ? 'Open the dock' : 'Collapse the dock');
    dock.toggle.title = `${dock.collapsed ? 'Open' : 'Collapse'} the dock  \``;
    refreshVisibility();
  }

  function setCollapsed(collapsed) {
    if (!dock || dock.collapsed === collapsed) return;
    dock.collapsed = collapsed;
    applyCollapsed();
    persist();
  }

  function select(view) {
    dock.selected = view.decl.id;
    for (const v of views) {
      v.tab.setAttribute('aria-selected', String(v === view));
      v.tab.tabIndex = v === view ? 0 : -1;
      v.panel.hidden = v !== view;
    }
    persist();
    refreshVisibility();
  }

  function refreshVisibility() {
    for (const view of views) {
      const visible = !dock.collapsed && dock.selected === view.decl.id;
      if (visible) ensureResolved(view);
      if (visible === view.visible) continue;
      view.visible = visible;
      for (const fn of [...view.visibilityListeners]) guard(view.plugin, 'onDidChangeVisibility', fn, visible);
    }
  }

  function addViewTab(plugin, decl) {
    const index = views.length;
    const tab = el('button', 'mdx-dock-tab');
    tab.type = 'button';
    tab.id = `mdx-dock-tab-${index}`;
    tab.setAttribute('role', 'tab');
    const mark = el('span', 'mdx-dock-mark');
    mark.setAttribute('aria-hidden', 'true');
    const title = el('span', 'mdx-dock-title', decl.title);
    const summary = el('span', 'mdx-dock-summary');
    const detail = el('span', 'mdx-dock-detail');
    tab.append(mark, title, summary, detail);

    const panel = el('div', 'mdx-dock-panel');
    panel.id = `mdx-dock-panel-${index}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.tabIndex = -1;
    tab.setAttribute('aria-controls', panel.id);
    const host = el('div', 'mdx-dock-host');
    const message = el('div', 'mdx-dock-message');
    message.hidden = true;
    panel.append(host, message);

    const view = {
      plugin,
      decl,
      tab,
      panel,
      host,
      message,
      parts: { mark, summary, detail },
      provider: null,
      resolved: false,
      resolving: false,
      visible: false,
      visibilityListeners: new Set(),
      badge: null,
      badgeTimer: null,
      badgeDrawnAt: 0,
      shadow: null,
      api: null,
    };
    tab.addEventListener('click', () => {
      select(view);
      if (dock.collapsed) setCollapsed(false);
    });
    views.push(view);
    return view;
  }

  function showMessage(view, text, level = null) {
    view.message.textContent = text;
    view.message.hidden = false;
    view.host.hidden = true;
    if (level) drawBadge(view, { summary: '', detail: '', level });
  }

  function hideMessage(view) {
    view.message.hidden = true;
    view.host.hidden = false;
  }

  function drawBadge(view, badge) {
    const { mark, summary, detail } = view.parts;
    const level = LEVELS.has(badge.level) ? badge.level : null;
    mark.textContent = level ? MARKS[level] : '';
    mark.className = `mdx-dock-mark${level ? ` mdx-dock-mark--${level}` : ''}`;
    if (summary.textContent !== badge.summary) {
      summary.textContent = badge.summary;
      if (badge.summary) dock.live.textContent = `${view.decl.title}: ${badge.summary}`;
    }
    detail.textContent = badge.detail;
    view.badgeDrawnAt = performance.now();
  }

  // At most one redraw a second, whatever the plugin's rate; the last badge wins.
  function setBadge(view, { summary = '', detail = '', level = null } = {}) {
    view.badge = {
      summary: String(summary ?? '').slice(0, SUMMARY_MAX),
      detail: String(detail ?? '').slice(0, SUMMARY_MAX),
      level,
    };
    if (view.badgeTimer) return;
    const wait = Math.max(0, BADGE_MS - (performance.now() - view.badgeDrawnAt));
    view.badgeTimer = setTimeout(() => {
      view.badgeTimer = null;
      if (view.plugin.failed) return;
      drawBadge(view, view.badge);
    }, wait);
  }

  function makeViewApi(view) {
    return Object.freeze({
      id: view.decl.id,
      container: view.decl.container,
      root: view.shadow,
      get visible() {
        return view.visible;
      },
      onDidChangeVisibility(fn) {
        if (view.plugin.failed) return NOOP;
        view.visibilityListeners.add(fn);
        return once(() => view.visibilityListeners.delete(fn));
      },
      setBadge: (badge) => {
        if (!view.plugin.failed) setBadge(view, badge);
      },
      reveal({ focus = false } = {}) {
        if (view.plugin.failed) return;
        select(view);
        setCollapsed(false);
        if (focus) view.panel.focus();
      },
    });
  }

  function ensureResolved(view) {
    const { plugin } = view;
    if (view.resolved || view.resolving || plugin.failed) return;
    if (!plugin.hasClient) return showMessage(view, `Plugin ${plugin.displayName} has no page half`);
    if (!view.provider) {
      if (plugin.activated && plugin.providerDeadlinePassed) return showMessage(view, 'The plugin does not provide this view');
      return showMessage(view, 'Loading…');
    }
    view.resolving = true;
    hideMessage(view);
    view.shadow ??= view.host.attachShadow({ mode: 'open' });
    view.api ??= makeViewApi(view);
    Promise.resolve()
      .then(() => view.provider.resolve(view.api))
      .then(
        () => {
          view.resolving = false;
          view.resolved = true;
        },
        (err) => {
          view.resolving = false;
          console.error(`[mdv plugin ${plugin.name}] resolve ${view.decl.id}:`, err);
          view.shadow.replaceChildren();
          showMessage(view, `The view could not be drawn: ${err?.message ?? err}`, 'critical');
        },
      );
  }

  // A plugin that failed to start ------------------------------------------

  function fail(plugin, err) {
    if (plugin.failed) return;
    plugin.failed = true;
    for (const sub of [...plugin.subscriptions].reverse()) {
      try {
        sub?.dispose?.();
      } catch {
        // the plugin is already in error
      }
    }
    plugin.subscriptions.length = 0;
    plugin.activation.resolve(false);
    for (const view of views.filter((v) => v.plugin === plugin)) {
      view.shadow?.replaceChildren();
      showMessage(view, `Plugin ${plugin.displayName} failed to start: ${err?.message ?? err}`, 'critical');
    }
    console.error(`[mdv plugin ${plugin.name}] activate:`, err);
  }

  // ctx ---------------------------------------------------------------------

  function makeCtx(plugin) {
    const { name, manifest } = plugin;
    const declared = (list, id) => (manifest.contributes[list] ?? []).some((c) => c.id === id);

    const request = async (method, routePath, body, query) => {
      const qs = query && Object.keys(query).length > 0 ? `?${new URLSearchParams(query)}` : '';
      const init = { method, headers: {} };
      if (method === 'POST') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body === undefined ? {} : body);
      }
      const res = await fetch(adapter.api(`api/plugin/${name}/${routePath}${qs}`), init);
      if (res.status === 204) return undefined;
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const message = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
        throw Object.assign(new Error(message), { status: res.status });
      }
      return data;
    };

    const subscribe = (set, fn) => {
      if (plugin.failed) return NOOP;
      set.add(fn);
      return once(() => set.delete(fn));
    };

    return Object.freeze({
      subscriptions: plugin.subscriptions,
      mdv: Object.freeze({
        version: plugin.appVersion,
        apiVersion: manifest.apiVersion,
        get readOnly() {
          return adapter.readOnly();
        },
        supports: (feature) => FEATURES.has(feature),
      }),
      views: Object.freeze({
        registerProvider(viewId, provider) {
          if (plugin.failed) return NOOP;
          if (!declared('views', viewId)) throw new Error(`view ${viewId} is not in the manifest`);
          if (!provider || typeof provider.resolve !== 'function') throw new Error('a provider needs resolve(view)');
          const view = views.find((v) => v.decl.id === viewId);
          if (plugin.providers.has(viewId)) throw new Error(`view ${viewId} already has a provider`);
          plugin.providers.set(viewId, provider);
          if (view) {
            view.provider = { resolve: (api) => provider.resolve(api) };
            if (provider.resolveEarly && !plugin.activated) plugin.early.push(view);
            const shown = !dock.collapsed && dock.selected === viewId;
            if (shown || (provider.resolveEarly && plugin.activated)) ensureResolved(view);
          }
          return once(() => {
            plugin.providers.delete(viewId);
            if (!view) return;
            view.provider = null;
            view.resolved = false;
            view.shadow?.replaceChildren();
            showMessage(view, 'The plugin does not provide this view');
          });
        },
      }),
      commands: Object.freeze({
        register(id, handler) {
          if (plugin.failed) return NOOP;
          if (!declared('commands', id)) throw new Error(`command ${id} is not in the manifest`);
          if (typeof handler !== 'function') throw new Error('a command handler must be a function');
          if (commands.has(id)) throw new Error(`command ${id} already has a handler`);
          const entry = { plugin, handler };
          commands.set(id, entry);
          return once(() => {
            if (commands.get(id) === entry) commands.delete(id);
          });
        },
        execute: (id, ...args) => executeCommand(id, args),
      }),
      document: makeDocument(plugin),
      server: Object.freeze({
        call: (routePath, body, query) => request('POST', routePath, body, query),
        get: (routePath, query) => request('GET', routePath, undefined, query),
        on(type, fn) {
          if (plugin.failed) return NOOP;
          let set = plugin.eventListeners.get(type);
          if (!set) plugin.eventListeners.set(type, (set = new Set()));
          set.add(fn);
          const key = `${name}\0${type}`;
          if (retained.has(key)) {
            const data = retained.get(key);
            queueMicrotask(() => {
              if (set.has(fn)) guard(plugin, `event ${type}`, fn, data);
            });
          }
          return once(() => set.delete(fn));
        },
        get state() {
          return streamState;
        },
        onDidChangeState: (fn) => subscribe(plugin.stateListeners, fn),
      }),
      ui: Object.freeze({ toast: (text, opts) => toast(text, opts) }),
      storage: Object.freeze({
        get: (key) => readJson(`mdx:plugin:${name}:${key}`, undefined),
        set: (key, value) => writeJson(`mdx:plugin:${name}:${key}`, value),
      }),
      theme: Object.freeze({
        get kind() {
          return adapter.theme();
        },
        baseSheet,
        onDidChange: (fn) => subscribe(plugin.themeListeners, fn),
      }),
      decorations: Object.freeze({ tree: Object.freeze({ register: () => null }) }),
      menus: null,
    });
  }

  function makeDocument(plugin) {
    const d = adapter.document;
    return Object.freeze({
      get path() {
        return d.path();
      },
      get mode() {
        return d.mode();
      },
      get isDirty() {
        return d.isDirty();
      },
      get isComposing() {
        return d.isComposing();
      },
      selection: () => d.selection(),
      onDidChange(fn) {
        if (plugin.failed) return NOOP;
        const entry = { plugin, fn };
        docListeners.add(entry);
        return once(() => docListeners.delete(entry));
      },
      open: (path, opts) => d.open(path, opts ?? {}),
      save: () => d.save(),
    });
  }

  /**
   * A command that already has a handler runs at once, even while its plugin
   * is still activating: a plugin calling its own command from activate would
   * otherwise wait on itself until the deadline. Only a command whose handler
   * is not there yet waits for its plugin to finish activating.
   */
  async function executeCommand(id, args) {
    const notFound = () => Object.assign(new Error(`command ${id} is not available`), { name: 'CommandNotFound' });
    let entry = commands.get(id);
    if (!entry) {
      const owner = [...plugins.values()].find((p) => (p.manifest.contributes.commands ?? []).some((c) => c.id === id));
      if (!owner || owner.failed) throw notFound();
      await owner.activation.promise;
      entry = commands.get(id);
      if (!entry || entry.plugin.failed) throw notFound();
    }
    if (entry.plugin.failed) throw notFound();
    try {
      return await entry.handler(...args);
    } catch (err) {
      report(entry.plugin, `command ${id}`, err);
      throw err;
    }
  }

  // Loading -----------------------------------------------------------------

  async function activatePlugin(plugin) {
    try {
      const module = await import(adapter.api(plugin.client));
      if (typeof module.activate !== 'function') throw new Error('the client module does not export activate');
      plugin.module = module;
      await withTimeout(Promise.resolve(module.activate(plugin.ctx)), ACTIVATE_MS, 'activate took longer than 5 seconds');
    } catch (err) {
      return fail(plugin, err);
    }
    if (plugin.failed) return;
    plugin.activated = true;
    plugin.activation.resolve(true);
    for (const view of plugin.early) ensureResolved(view);
    setTimeout(() => {
      plugin.providerDeadlinePassed = true;
      for (const view of views.filter((v) => v.plugin === plugin && !v.provider)) {
        if (view.visible) showMessage(view, 'The plugin does not provide this view');
      }
    }, PROVIDER_WAIT_MS);
  }

  const listKey = (list) => list.map((p) => `${p.name}@${p.version}`).join(',');

  function load(config) {
    const list = Array.isArray(config.plugins) ? config.plugins : [];
    pluginListKey = listKey(list);
    if (list.length === 0) return;

    for (const p of list) {
      let resolveActivation;
      const promise = new Promise((resolve) => (resolveActivation = resolve));
      const plugin = {
        name: p.name,
        displayName: p.displayName ?? p.name,
        manifest: { apiVersion: p.apiVersion, contributes: p.contributes ?? {} },
        appVersion: config.appVersion,
        client: p.client,
        hasClient: typeof p.client === 'string',
        subscriptions: [],
        providers: new Map(),
        early: [],
        eventListeners: new Map(),
        stateListeners: new Set(),
        themeListeners: new Set(),
        failed: false,
        activated: false,
        providerDeadlinePassed: false,
        reported: false,
        activation: { promise, resolve: resolveActivation },
      };
      if (!plugin.hasClient) plugin.activation.resolve(false);
      plugin.ctx = makeCtx(plugin);
      plugins.set(p.name, plugin);
    }

    const dockViews = [];
    for (const plugin of plugins.values()) {
      for (const decl of plugin.manifest.contributes.views ?? []) {
        if (decl.container === 'dock') dockViews.push({ plugin, decl });
      }
    }
    dockViews.sort(
      (a, b) =>
        (a.decl.order ?? 100) - (b.decl.order ?? 100) ||
        a.plugin.name.localeCompare(b.plugin.name) ||
        a.decl.id.localeCompare(b.decl.id),
    );

    if (dockViews.length > 0) {
      buildDock();
      for (const { plugin, decl } of dockViews) {
        const view = addViewTab(plugin, decl);
        dock.tabs.append(view.tab);
        dock.panels.append(view.panel);
      }
      const chosen = views.find((v) => v.decl.id === dock.selected) ?? views[0];
      select(chosen);
    }

    themeListeners.add(() => {
      for (const plugin of plugins.values()) {
        for (const fn of [...plugin.themeListeners]) guard(plugin, 'theme.onDidChange', fn, adapter.theme());
      }
    });

    // In parallel: a plugin that runs another plugin's command during activate
    // must not wait for a turn that comes only after its own.
    for (const plugin of plugins.values()) if (plugin.hasClient) activatePlugin(plugin);
  }

  // From app.js ---------------------------------------------------------------

  function setStreamState(next) {
    if (streamState === next) return;
    streamState = next;
    for (const plugin of plugins.values()) {
      for (const fn of [...plugin.stateListeners]) guard(plugin, 'server.onDidChangeState', fn, next);
    }
  }

  /** The page's event stream opened: the first time, or again after a failure. */
  function streamOpened() {
    setStreamState('connected');
    if (everOpened && brokenSinceOpen) recheckPlugins();
    everOpened = true;
    brokenSinceOpen = false;
  }

  /** The stream failed, as opposed to app.js closing it to follow another file. */
  function streamFailed() {
    if (!everOpened) return;
    brokenSinceOpen = true;
    setStreamState('disconnected');
  }

  async function recheckPlugins() {
    if (pluginListKey === null) return;
    try {
      const res = await fetch(adapter.api('api/config'), { cache: 'no-store' });
      if (!res.ok) return;
      const config = await res.json();
      if (listKey(Array.isArray(config.plugins) ? config.plugins : []) !== pluginListKey) {
        adapter.showBanner('The plugins of markdown-explorer changed. Reload the page to use them.', [
          { label: 'Reload', run: () => location.reload() },
        ]);
      }
    } catch {
      // the stream will fail again and bring us back here
    }
  }

  /**
   * A plugin event off the stream. Every stream that opens is handed the
   * retained events again; one already delivered from the same server is
   * dropped, so a page that switches files does not hear old news twice.
   */
  function event(message) {
    const { plugin: name, type, data, seq, instance, retained: isRetained } = message ?? {};
    const plugin = plugins.get(name);
    if (!plugin || typeof type !== 'string') return;
    const key = `${name}\0${type}`;
    const stamp = `${instance}:${seq}`;
    const last = lastSeq.get(key);
    if (last !== undefined) {
      const [lastInstance, lastNumber] = last.split(':');
      if (lastInstance === instance && Number(seq) <= Number(lastNumber)) return;
    }
    lastSeq.set(key, stamp);
    if (isRetained) retained.set(key, data);
    if (plugin.failed) return;
    for (const fn of [...(plugin.eventListeners.get(type) ?? [])]) guard(plugin, `event ${type}`, fn, data);
  }

  /** Called whenever the document's state may have moved; listeners hear only real changes. */
  function documentChanged() {
    if (docListeners.size === 0) return;
    const d = adapter.document;
    const next = { path: d.path(), mode: d.mode(), isDirty: d.isDirty(), isComposing: d.isComposing() };
    if (lastDoc && Object.keys(next).every((k) => next[k] === lastDoc[k])) return;
    lastDoc = next;
    for (const { plugin, fn } of [...docListeners]) {
      if (!plugin.failed) guard(plugin, 'document.onDidChange', fn, { ...next });
    }
  }

  /**
   * Did this key press come from inside a plugin's view? mdv's own shortcuts
   * must ignore those. At window level a shadow root retargets event.target to
   * its host, so the target alone no longer says an input had focus.
   */
  function isFromView(event) {
    return dock !== null && event.composedPath().includes(dock.panels);
  }

  // The backtick opens the dock and focuses its panel, or collapses it.
  addEventListener('keydown', (event) => {
    if (!dock || event.key !== '`' || event.metaKey || event.ctrlKey || event.altKey) return;
    const first = event.composedPath()[0];
    if (first instanceof HTMLElement && (first.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(first.tagName))) return;
    event.preventDefault();
    if (dock.collapsed) {
      setCollapsed(false);
      views.find((v) => v.decl.id === dock.selected)?.panel.focus();
    } else {
      setCollapsed(true);
      adapter.contentEl.focus({ preventScroll: true });
    }
  });

  return { load, streamOpened, streamFailed, event, documentChanged, isFromView, toast };
}
