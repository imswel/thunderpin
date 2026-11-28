/* global messenger */

const { i18n, menus, messages, runtime, storage, thunderpin } = messenger;
const commands = { pin: true, unpin: false };
let pins;
let menuGeneration = 0;

const ready = (async () => {
  const saved = (await storage.local.get("pins")).pins ?? [];
  pins = new Map(saved.map(ref => [pinKey(ref), ref]));
  await thunderpin.setPins([...pins.values()]);
})();

let pending = ready;

function pinKey(ref) {
  return JSON.stringify([ref.folder, ref.key]);
}

function isPinned(ref, entries = pins) {
  return entries.get(pinKey(ref))?.fingerprint === ref.fingerprint;
}

function mutate(getMutation) {
  const task = pending.then(async () => {
    const { remove = [], add = [], toggle = [], transfers = [] } = await getMutation();
    const next = new Map(pins);
    let changed = false;
    function setPinned(ref, pin) {
      if (isPinned(ref, next) === pin) {
        return;
      }
      if (pin) {
        next.set(pinKey(ref), ref);
      } else {
        next.delete(pinKey(ref));
      }
      changed = true;
    }
    for (const { from, to } of transfers) {
      if (isPinned(from, next)) {
        setPinned(from, false);
        setPinned(to, true);
      }
    }
    for (const ref of remove) {
      setPinned(ref, false);
    }
    for (const ref of add) {
      setPinned(ref, true);
    }
    for (const ref of toggle) {
      setPinned(ref, !isPinned(ref, next));
    }
    if (changed) {
      const entries = [...next.values()];
      await storage.local.set({ pins: entries });
      pins = next;
      await thunderpin.setPins(entries);
    }
  });
  pending = task.catch(async error => {
    console.error("Thunderpin could not apply a change", error);
    await thunderpin.showSaveError().catch(console.error);
  });
  return pending;
}

thunderpin.onMutation.addListener(mutation => mutate(() => mutation));

async function getEligibleMessages(info, tab) {
  if (!tab?.mailTab || !info.selectedMessages) {
    return [];
  }

  const refs = [];
  let page = info.selectedMessages;
  do {
    if (page.messages.length) {
      refs.push(...await thunderpin.getEligibleMessages(tab.id, page.messages.map(message => message.id)));
    }
    page = page.id ? await messages.continueList(page.id) : null;
  } while (page);
  return refs;
}

for (const id of Object.keys(commands)) {
  menus.create({
    id,
    title: i18n.getMessage(id),
    contexts: ["message_list"],
    icons: runtime.getManifest().icons,
    visible: false,
  });
}

menus.onShown.addListener(async (info, tab) => {
  const generation = ++menuGeneration;
  try {
    // Reset the shared visibility before reading the new selection.
    await Promise.all(Object.keys(commands).map(id => menus.update(id, { visible: false })));
    menus.refresh();
    await pending;
    const refs = await getEligibleMessages(info, tab);
    if (generation !== menuGeneration) {
      return;
    }
    await Promise.all(Object.entries(commands).map(([id, pin]) =>
      menus.update(id, { visible: refs.some(ref => isPinned(ref) !== pin) })
    ));
    menus.refresh();
  } catch (error) {
    console.error("Thunderpin could not update the context menu", error);
  }
});

menus.onHidden.addListener(() => ++menuGeneration);

menus.onClicked.addListener((info, tab) => {
  const pin = commands[info.menuItemId];
  if (pin === undefined) {
    return;
  }
  return mutate(async () => {
    const refs = await getEligibleMessages(info, tab);
    return pin ? { add: refs, remove: [] } : { add: [], remove: refs };
  });
});
