// The gallery owns the page cursor and the original items. Stacking only changes their display order.
export function createStacks(instance) {
  const storageKey = 'mimi.gallery.expanded.v1.' + instance;
  const limit = 100;
  const expanded = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) {
      for (const id of saved.slice(-limit)) {
        if (typeof id === 'string' && id.length <= 256) expanded.add(id);
      }
    }
  } catch {
    // The current view can still expand groups when browser storage is unavailable.
    expanded.clear();
  }

  function toggle(group) {
    if (expanded.has(group.id)) expanded.delete(group.id);
    else expanded.add(group.id);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...expanded].slice(-limit)));
      return true;
    } catch {
      return false;
    }
  }

  function groupRows(rows, versioned) {
    const batches = new Map(), covers = new Map(), hidden = new Map();
    const ordered = [];
    for (const item of rows) {
      if (item.kind !== 'image' || !versioned(item) ||
          typeof item.batch_id !== 'string' || !item.batch_id.trim()) {
        ordered.push(item);
        continue;
      }
      const id = JSON.stringify([item.scope, item.batch_id]);
      let group = batches.get(id);
      if (!group) {
        group = {id, items:[], expanded:expanded.has(id)};
        batches.set(id, group);
        ordered.push(item);
      }
      group.items.push(item);
      if (group.items.length === 2) covers.set(group.items[0], group);
    }
    const visible = [];
    for (const item of ordered) {
      const group = covers.get(item);
      if (!group) visible.push(item);
      else if (group.expanded) {
        for (const member of group.items) visible.push(member);
      } else {
        visible.push(item);
        for (const member of group.items) {
          if (member !== item) hidden.set(member, item);
        }
      }
    }
    return {visible, covers, hidden};
  }
  return {groupRows, toggle};
}
