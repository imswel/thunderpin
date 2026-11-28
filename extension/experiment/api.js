/* global ChromeUtils, Ci, ExtensionAPI, ExtensionCommon, Services */

var { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
var { FolderUtils } = ChromeUtils.importESModule("resource:///modules/FolderUtils.sys.mjs");
var { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
var { ThreadPaneColumns } = ChromeUtils.importESModule("chrome://messenger/content/ThreadPaneColumns.mjs");
var { VirtualFolderHelper } = ChromeUtils.importESModule("resource:///modules/VirtualFolderWrapper.sys.mjs");

const columnId = "thunderpinSortCol";
const buttonClass = "thunderpin-button";
const glyphClass = "thunderpin-glyph";
const pinnedClass = "thunderpin-pinned";
const dividerClass = "thunderpin-divider";
const styleId = "thunderpin-style";
// These 16 px contours use the same silhouette as the extension icon.
const pinContour = "M9.09,1.81L14.05,6.27L12.71,7.75L11.72,6.86L9.93,8.84L10.08,11.67L9.19,12.66L6.71,10.43L4.70,12.66L3.54,12.95L3.71,11.77L5.72,9.54L3.24,7.31L4.14,6.31L6.96,6.17L8.74,4.18L7.75,3.29Z";
const pinCutout = "M9.30,3.16L12.67,6.20L12.45,6.45L11.56,5.64L8.93,8.57L9.17,11.38L9.12,11.43L4.47,7.24L4.51,7.19L7.34,7.14L9.97,4.21L9.08,3.41Z";
const { Inbox, Virtual } = Ci.nsMsgFolderFlags;
const { ascending, descending } = Ci.nsMsgViewSortOrder;
const { kGroupBySort, kThreadedDisplay, kExpandAll } = Ci.nsMsgViewFlagsType;
const viewModeFlags = kGroupBySort | kThreadedDisplay | kExpandAll;

function isPhysicalInbox(folder) {
  return folder && folder.getFlag(Inbox) && !folder.getFlag(Virtual);
}

function inboxScope(folder) {
  if (isPhysicalInbox(folder)) {
    return [folder];
  }
  if (folder?.getFlag(Inbox) && FolderUtils.isSmartVirtualFolder(folder)) {
    return VirtualFolderHelper.wrapVirtualFolder(folder).searchFolders.filter(isPhysicalInbox);
  }
  return null;
}

function messageRef(header) {
  if (!isPhysicalInbox(header?.folder)) {
    return null;
  }
  return {
    folder: header.folder.URI,
    key: header.messageKey,
    fingerprint: messageFingerprint(header),
  };
}

function messageFingerprint(header) {
  return JSON.stringify([header.messageId, header.date, header.author, header.subject]);
}

function readFolderSettings(info) {
  return {
    sortType: info.sortType,
    sortOrder: info.sortOrder,
    viewType: info.viewType,
    viewFlags: info.viewFlags,
    sortColumns: info.getProperty("sortColumns"),
    customSortColumn: info.getProperty("customSortCol"),
  };
}

function writeFolderSettings(info, settings) {
  info.sortType = settings.sortType;
  info.sortOrder = settings.sortOrder;
  info.viewType = settings.viewType;
  // Changes to other view settings made while pinning is active still apply.
  info.viewFlags = (info.viewFlags & ~viewModeFlags) | (settings.viewFlags & viewModeFlags);
  info.setProperty("sortColumns", settings.sortColumns);
  info.setProperty("customSortCol", settings.customSortColumn);
}

function secondarySort(wrapper) {
  const secondary = wrapper._sort[1];
  if (!secondary) {
    return ["idCol", ascending];
  }
  const [type, order, customColumn] = secondary;
  const column = type === Ci.nsMsgViewSortType.byCustom
    ? customColumn
    : ThreadPaneColumns.getDefaultColumns().find(definition =>
      definition.sortKey && Ci.nsMsgViewSortType[definition.sortKey] === type
    )?.id;
  return [column ?? "idCol", order];
}

var thunderpin = class extends ExtensionAPI {
  getAPI(context) {
    return {
      thunderpin: {
        setPins: async pins => this.setPins(pins),
        getEligibleMessages: async (tabId, ids) => {
          const tab = this.extension.tabManager.get(tabId).nativeTab;
          if (tab.mode.name !== "mail3PaneTab") {
            return [];
          }
          const pane = tab.chromeBrowser.contentWindow;
          const scope = new Set(inboxScope(pane.gFolder)?.map(folder => folder.URI));
          return ids
            .map(id => messageRef(this.extension.messageManager.get(id)))
            .filter(ref => ref && scope.has(ref.folder));
        },
        showSaveError: async () => {
          const win = Services.wm.getMostRecentWindow("mail:3pane");
          if (win) {
            Services.prompt.alert(win, "Thunderpin", this.label("saveError"));
          }
        },
        onMutation: new ExtensionCommon.EventManager({
          context,
          name: "thunderpin.onMutation",
          register: fire => {
            this.mutate = mutation => fire.async(mutation).catch(console.error);
            return () => { this.mutate = null; };
          },
        }).api(),
      },
    };
  }

  label(key) {
    return this.extension.localeData.localizeMessage(key);
  }

  isPinned(header) {
    const fingerprint = this.pins.get(header.folder?.URI)?.get(header.messageKey);
    return fingerprint !== undefined && fingerprint === messageFingerprint(header);
  }

  setPins(entries) {
    const next = new Map();
    for (const ref of entries) {
      if (!next.has(ref.folder)) {
        next.set(ref.folder, new Map());
      }
      next.get(ref.folder).set(ref.key, ref.fingerprint);
    }
    const changed = new Set([...this.pins?.keys() ?? [], ...next.keys()]);
    for (const uri of changed) {
      const before = this.pins?.get(uri);
      const after = next.get(uri);
      if (before && after && before.size === after.size &&
          [...after].every(([key, fingerprint]) => before.get(key) === fingerprint)) {
        changed.delete(uri);
      }
    }
    this.pins = next;

    if (!this.panes) {
      this.start();
      return;
    }
    for (const state of this.panes.values()) {
      if (state.scope && Array.from(state.scope).some(uri => changed.has(uri))) {
        this.schedule(state, true);
      }
    }
  }

  start() {
    this.panes = new Map();
    this.windows = new Map();

    ThreadPaneColumns.addCustomColumn(columnId, {
      name: this.label("pinColumn"),
      hidden: true,
      sortable: true,
      textCallback: header => {
        const pinned = this.isPinned(header) ? "1" : "0";
        // The native collation sorts the fixed-width millisecond timestamp lexically.
        const timestamp = Math.trunc(header.date / 1000) + 100_000_000_000_000;
        return pinned + String(timestamp).padStart(15, "0");
      },
    });

    this.folderListener = {
      msgsDeleted: headers => this.forgetMessages(headers),
      msgsMoveCopyCompleted: (isMove, source, destination, targets) => {
        if (isMove) {
          this.forgetMessages(source, isPhysicalInbox(destination) ? targets : []);
        }
      },
      msgKeyChanged: (oldKey, header) => {
        const next = messageRef(header);
        if (next && next.key !== oldKey && this.pins.has(next.folder)) {
          const previous = { ...next, key: oldKey };
          this.mutate?.({ remove: [], transfers: [{ from: previous, to: next }] });
        }
      },
    };
    const notifications = Ci.nsIMsgFolderNotificationService;
    MailServices.mfn.addListener(
      this.folderListener,
      notifications.msgsDeleted | notifications.msgsMoveCopyCompleted | notifications.msgKeyChanged
    );

    ExtensionSupport.registerWindowListener(this.extension.id, {
      chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
      onLoadWindow: window => this.attachWindow(window),
      onUnloadWindow: window => this.detachWindow(window),
    });
  }

  forgetMessages(headers, targets = []) {
    const remove = [];
    const transfers = [];
    for (const [index, header] of headers.entries()) {
      const ref = messageRef(header);
      if (!ref) {
        continue;
      }
      const target = messageRef(targets[index]);
      if (target?.fingerprint === ref.fingerprint) {
        transfers.push({ from: ref, to: target });
      } else {
        remove.push(ref);
      }
    }
    if (remove.length || transfers.length) {
      this.mutate?.({ remove, transfers });
    }
  }

  attachWindow(window) {
    const tabmail = window.document.getElementById("tabmail");
    if (!tabmail) {
      return;
    }
    const scan = () => {
      for (const tab of tabmail.tabInfo) {
        const browser = tab.chromeBrowser;
        if (tab.mode.name !== "mail3PaneTab" || browsers.has(browser)) {
          continue;
        }
        const attach = () => {
          const pane = browser.contentWindow;
          if (pane?.location.href === "about:3pane" && pane.document.readyState !== "loading") {
            this.attachPane(window, pane);
          }
        };
        browsers.set(browser, attach);
        browser.addEventListener("load", attach, true);
        attach();
      }
    };
    const browsers = new Map();
    const onTabChange = () => window.queueMicrotask(() => {
      if (!this.windows?.has(window)) {
        return;
      }
      for (const [browser, listener] of browsers) {
        if (!tabmail.tabInfo.some(tab => tab.chromeBrowser === browser)) {
          browser.removeEventListener("load", listener, true);
          browsers.delete(browser);
        }
      }
      scan();
    });
    this.windows.set(window, () => {
      for (const [browser, listener] of browsers) {
        browser.removeEventListener("load", listener, true);
      }
      for (const event of ["TabOpen", "TabSelect", "TabClose"]) {
        tabmail.tabContainer.removeEventListener(event, onTabChange);
      }
    });
    for (const event of ["TabOpen", "TabSelect", "TabClose"]) {
      tabmail.tabContainer.addEventListener(event, onTabChange);
    }
    scan();
  }

  detachWindow(window) {
    this.windows.get(window)?.();
    this.windows.delete(window);
    for (const state of this.panes.values()) {
      if (state.window === window) {
        this.detachPane(state);
      }
    }
  }

  attachPane(window, pane) {
    if (this.panes.has(pane) || !pane.threadTree) {
      return;
    }
    const state = { window, pane, cleanup: [], active: null, queued: false, force: false };
    this.panes.set(pane, state);

    const installViewHooks = () => {
      const listener = pane.gViewWrapper?.listener;
      if (!listener || state.listener === listener) {
        return;
      }
      state.listener = listener;
      for (const name of ["onCreatedView", "onSortChanged", "onMessagesLoaded", "onDestroyingView"]) {
        const original = listener[name];
        const api = this;
        const hook = function (...args) {
          if (name === "onDestroyingView") {
            api.restoreStoredSettings(state);
          }
          const result = original.apply(this, args);
          if (!state.applying) {
            // The unified inbox may insert search hits after the initial native sort.
            const searchFinished = name === "onMessagesLoaded" && args[0] &&
              pane.gViewWrapper?.search.hasSearchTerms;
            api.schedule(state, name === "onCreatedView" || Boolean(searchFinished));
          }
          return result;
        };
        listener[name] = hook;
        state.cleanup.push(() => {
          if (listener[name] === hook) {
            listener[name] = original;
          }
        });
      }
    };
    const onFolder = () => {
      installViewHooks();
      this.schedule(state, true);
    };
    const onUnload = () => this.detachPane(state);
    pane.addEventListener("folderURIChanged", onFolder);
    pane.addEventListener("unload", onUnload, { once: true });
    state.cleanup.push(() => pane.removeEventListener("folderURIChanged", onFolder));
    state.cleanup.push(() => pane.removeEventListener("unload", onUnload));
    this.installButtons(state);
    installViewHooks();
    pane.threadTree.invalidate();
    this.schedule(state, true);
  }

  installButtons(state) {
    const { pane } = state;
    const style = pane.document.createElement("style");
    style.id = styleId;
    style.textContent = `
      #threadTree .${buttonClass} {
        box-sizing: border-box;
        flex: 0 0 auto;
        display: inline-grid;
        place-items: center;
        inline-size: var(--list-item-buttons-size, 20px);
        block-size: var(--list-item-buttons-size, 20px);
        padding: 0;
        border: 1px solid transparent;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        /* The native card selector dims every button in the card. */
        opacity: 1 !important;
        cursor: pointer;
        vertical-align: middle;
      }
      #threadTree .${buttonClass}[hidden] { display: none; }
      .${glyphClass} {
        display: block;
        inline-size: 16px;
        block-size: 16px;
        background: currentColor;
        clip-path: path(evenodd, "${pinContour} ${pinCutout}");
        pointer-events: none;
      }
      @media (hover: hover) {
        #threadTree tr:not(:hover, :focus-within) .${buttonClass}[aria-pressed="false"]:not(:focus) {
          opacity: 0 !important;
        }
      }
      #threadTree .${buttonClass}:hover { background: color-mix(in srgb, currentColor 14%, transparent); }
      .${buttonClass}[aria-pressed="true"] .${glyphClass} { clip-path: path("${pinContour}"); }
      .${buttonClass}:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }

      .${pinnedClass} {
        --thunderpin-tint: color-mix(in srgb, var(--color-primary-default, AccentColor) 10%, transparent);
      }
      .card-layout.${pinnedClass}:not(.selected, .current, :hover) > td > .card-container,
      .table-layout.${pinnedClass}:not(.selected, .current, :hover) > td {
        background-image: linear-gradient(var(--thunderpin-tint), var(--thunderpin-tint));
      }

      .card-layout.${dividerClass} > td > .card-container,
      .table-layout.${dividerClass} > td {
        position: relative;
      }
      .card-layout.${dividerClass} > td > .card-container::before,
      .table-layout.${dividerClass} > td::before {
        content: "";
        position: absolute;
        inset: 0 0 auto;
        block-size: 1px;
        background: color-mix(in srgb, currentColor 45%, transparent);
        pointer-events: none;
      }
      @media (forced-colors: active) {
        .${glyphClass},
        .card-layout.${dividerClass} > td > .card-container::before,
        .table-layout.${dividerClass} > td::before {
          forced-color-adjust: none;
          background: currentColor;
        }
      }
    `;
    pane.document.head.append(style);
    state.cleanup.push(() => style.remove());

    for (const name of ["thread-card", "thread-row"]) {
      const install = () => {
        if (!this.panes?.has(pane)) {
          return;
        }
        const prototype = pane.customElements.get(name).prototype;
        const original = prototype.fillRow;
        const api = this;
        const hook = function () {
          original.call(this);
          api.renderButton(state, this);
        };
        prototype.fillRow = hook;
        state.cleanup.push(() => {
          if (prototype.fillRow === hook) {
            prototype.fillRow = original;
          }
        });
        pane.threadTree.invalidate();
      };
      if (pane.customElements.get(name)) {
        install();
      } else {
        pane.customElements.whenDefined(name).then(install).catch(console.error);
      }
    }
  }

  rowMessage(state, row, index = row?.index) {
    const { pane } = state;
    // The native thread-list recycles its row elements as the user scrolls.
    if (!row || !state.scope || row.view !== pane.gDBView ||
        !Number.isInteger(index) || index < 0 || index >= row.view.rowCount ||
        pane.gViewWrapper.isGroupedByHeaderAtIndex(index)) {
      return null;
    }
    const header = row.view.getMsgHdrAt(index);
    return state.scope.has(header?.folder?.URI) ? header : null;
  }

  renderButton(state, row) {
    const header = this.rowMessage(state, row);
    const pinned = Boolean(header && this.isPinned(header));
    const previous = header && !pinned && state.active
      ? this.rowMessage(state, row, row.index - 1)
      : null;
    row.classList.toggle(pinnedClass, pinned);
    row.classList.toggle(dividerClass, Boolean(previous && this.isPinned(previous)));

    let button = row.querySelector(`.${buttonClass}`);
    const cardMenu = header && row.querySelector(".thread-card-row > .tree-button-more");
    const subject = header && row.querySelector("td.subjectcol-column:not([hidden]) .subject-line");
    // Table View allows hiding the subject column.
    const host = header && (cardMenu?.parentNode ?? subject ??
      row.querySelector("td:not([hidden]):not(.tree-view-row-select)"));
    if (!host) {
      if (button) {
        button.hidden = true;
      }
      return;
    }
    if (!button) {
      button = row.ownerDocument.createElement("button");
      button.type = "button";
      button.className = buttonClass;
      button.setAttribute("aria-label", this.label("pinButton"));
      const glyph = row.ownerDocument.createElement("span");
      glyph.className = glyphClass;
      glyph.setAttribute("aria-hidden", "true");
      button.append(glyph);
      button.addEventListener("mousedown", event => event.stopPropagation());
      for (const eventName of ["keydown", "keypress", "keyup"]) {
        button.addEventListener(eventName, event => {
          if (event.key !== "Tab") {
            event.stopPropagation();
          }
        });
      }
      button.addEventListener("click", event => {
        event.stopPropagation();
        const ref = messageRef(this.rowMessage(state, row));
        if (!ref) {
          return;
        }
        this.mutate?.({ remove: [], toggle: [ref] });
      });
    }
    const anchor = cardMenu || subject?.querySelector(":scope > span") || null;
    if (button.parentNode !== host || button.nextElementSibling !== anchor) {
      host.insertBefore(button, anchor);
    }
    button.hidden = false;
    button.setAttribute("aria-pressed", String(pinned));
    button.title = this.label(pinned ? "unpin" : "pin");
  }

  schedule(state, force = false) {
    state.force ||= force;
    if (state.queued || !this.panes?.has(state.pane)) {
      return;
    }
    state.queued = true;
    state.pane.queueMicrotask(() => {
      state.queued = false;
      if (this.panes?.has(state.pane)) {
        try {
          this.updateView(state);
        } catch (error) {
          console.error("Thunderpin could not update the message list", error);
        }
      }
    });
  }

  updateView(state) {
    const { pane, force } = state;
    state.force = false;
    const folder = pane.gFolder;
    const wrapper = pane.gViewWrapper;
    const scope = inboxScope(folder);
    state.scope = scope ? new Set(scope.map(source => source.URI)) : null;
    if (state.active?.uri !== folder?.URI) {
      this.restoreStoredSettings(state);
      state.active = null;
    }
    if (!wrapper?.dbView || !scope) {
      return;
    }
    const hasPins = this.scopeHasPins(scope, wrapper.listener.allMessagesLoaded);
    if (!hasPins) {
      if (state.active) {
        this.restoreView(state);
      }
      if (force) {
        pane.threadTree.invalidate();
      }
      return;
    }

    if (!state.active) {
      state.active = {
        uri: folder.URI,
        folder,
        saved: readFolderSettings(folder.msgDatabase.dBFolderInfo),
        column: wrapper.primarySortColumnId,
        order: wrapper.primarySortOrder,
        secondary: secondarySort(wrapper),
        mode: wrapper.showGroupedBySort ? "grouped" : wrapper.showThreaded ? "threaded" : "flat",
      };
    }
    if (!force && wrapper.showUnthreaded &&
        wrapper.primarySortColumnId === columnId && wrapper.primarySortOrder === descending) {
      return;
    }

    this.changeView(state, () => {
      pane.sortController.sortUnthreaded();
      // Sorting twice by the same column can reuse the old native order.
      if (wrapper.primarySortColumnId === columnId) {
        wrapper.sort("dateCol", ascending);
      }
      wrapper.sort(columnId, descending);
    });
  }

  scopeHasPins(scope, loaded) {
    const stale = [];
    let found = false;
    for (const folder of scope) {
      const entries = this.pins.get(folder.URI);
      if (!entries) {
        continue;
      }
      if (!loaded) {
        return true;
      }
      try {
        const database = folder.msgDatabase;
        for (const [key, fingerprint] of entries) {
          const header = database.containsKey(key) ? database.getMsgHdrForKey(key) : null;
          if (header && messageFingerprint(header) === fingerprint) {
            found = true;
          } else {
            stale.push({ folder: folder.URI, key, fingerprint });
          }
        }
      } catch {
        // A source database can be temporarily unavailable while Thunderbird rebuilds it.
        found = true;
      }
    }
    if (stale.length) {
      this.mutate?.({ remove: stale });
    }
    return found;
  }

  changeView(state, change) {
    const { pane } = state;
    const focused = pane.document.activeElement;
    const focusedHeader = focused?.classList.contains(buttonClass)
      ? this.rowMessage(state, focused.closest("tr"))
      : null;
    state.applying = true;
    try {
      const loaded = pane.gViewWrapper.listener.allMessagesLoaded;
      if (loaded || pane.threadTree.selectedIndices.length) {
        pane.threadPane.saveSelection();
      }
      change();
      pane.threadPane.updateSortIndicator(pane.gViewWrapper.primarySortColumnId);
      pane.threadTree.invalidate();
      pane.threadPane.restoreSelection({ discard: Boolean(loaded) });
      if (focusedHeader) {
        this.restoreButtonFocus(state, focused, focusedHeader);
      }
    } finally {
      state.applying = false;
      this.restoreStoredSettings(state);
    }
  }

  restoreButtonFocus(state, previousButton, header) {
    const { pane } = state;
    const view = pane.gDBView;
    const index = view.findIndexOfMsgHdr(header, false);
    if (index >= view.rowCount) {
      return;
    }
    pane.threadTree.scrollToIndex(index, true);
    pane.requestAnimationFrame(() => {
      const currentFocus = pane.document.activeElement;
      if (!this.panes?.has(pane) || pane.gDBView !== view ||
          (currentFocus !== previousButton && currentFocus !== pane.document.body &&
           currentFocus !== pane.threadTree.table.body)) {
        return;
      }
      const row = pane.document.getElementById(`threadTree-row${index}`);
      const ref = messageRef(this.rowMessage(state, row));
      if (ref?.key === header.messageKey && ref.folder === header.folder.URI) {
        row.querySelector(`.${buttonClass}:not([hidden])`)?.focus({ preventScroll: true });
      }
    });
  }

  restoreStoredSettings(state) {
    if (state.active) {
      const { folder, saved } = state.active;
      try {
        writeFolderSettings(folder.msgDatabase.dBFolderInfo, saved);
      } catch (error) {
        console.error("Thunderpin could not restore the stored inbox view", error);
      }
    }
  }

  restoreView(state) {
    const { pane, active } = state;
    const wrapper = pane.gViewWrapper;
    this.changeView(state, () => {
      if (active.secondary[0] !== active.column) {
        wrapper.sort(...active.secondary);
      }
      wrapper.sort(active.column, active.order);
      if (active.mode === "grouped") {
        pane.sortController.groupBySort();
      } else if (active.mode === "threaded") {
        pane.sortController.sortThreaded();
      }
    });
    state.active = null;
  }

  detachPane(state) {
    this.panes.delete(state.pane);
    const { pane } = state;
    if (state.active && pane.gFolder?.URI === state.active.uri && pane.gViewWrapper?.dbView) {
      try {
        this.restoreView(state);
      } catch (error) {
        this.restoreStoredSettings(state);
        console.error("Thunderpin could not restore the inbox view", error);
      }
    }
    for (const cleanup of state.cleanup.reverse()) {
      cleanup();
    }
    for (const button of pane.document.querySelectorAll(`.${buttonClass}`)) {
      button.remove();
    }
    for (const row of pane.document.querySelectorAll(`.${pinnedClass}, .${dividerClass}`)) {
      row.classList.remove(pinnedClass, dividerClass);
    }
  }

  onShutdown(isAppShutdown) {
    if (!this.panes) {
      return;
    }
    MailServices.mfn.removeListener(this.folderListener);
    ExtensionSupport.unregisterWindowListener(this.extension.id);
    if (!isAppShutdown) {
      for (const window of this.windows.keys()) {
        this.detachWindow(window);
      }
      ThreadPaneColumns.removeCustomColumn(columnId);
      Services.obs.notifyObservers(null, "startupcache-invalidate");
    }
  }
};
