/**
 * Per-Sidebar store tracking which projects currently have their overflow
 * thread list expanded ("N more" -> "Show fewer").
 *
 * Isolating this state behind per-project subscriptions prevents toggling one
 * project's thread list from re-rendering the top-level Sidebar or sibling
 * projects.
 */
export interface ExpandedThreadListsStore {
  getSnapshot: () => ReadonlySet<string>;
  isExpanded: (projectKey: string) => boolean;
  expand: (projectKey: string) => void;
  collapse: (projectKey: string) => void;
  subscribe: (listener: () => void) => () => void;
  subscribeProject: (projectKey: string, listener: () => void) => () => void;
}

export function createExpandedThreadListsStore(): ExpandedThreadListsStore {
  let expanded = new Set<string>();
  const anyListeners = new Set<() => void>();
  const listenersByProject = new Map<string, Set<() => void>>();

  const notify = (projectKey: string) => {
    const projectListeners = listenersByProject.get(projectKey);
    if (projectListeners) {
      for (const listener of [...projectListeners]) {
        listener();
      }
    }
    for (const listener of [...anyListeners]) {
      listener();
    }
  };

  return {
    getSnapshot: () => expanded,
    isExpanded: (projectKey) => expanded.has(projectKey),
    expand: (projectKey) => {
      if (expanded.has(projectKey)) return;
      const next = new Set(expanded);
      next.add(projectKey);
      expanded = next;
      notify(projectKey);
    },
    collapse: (projectKey) => {
      if (!expanded.has(projectKey)) return;
      const next = new Set(expanded);
      next.delete(projectKey);
      expanded = next;
      notify(projectKey);
    },
    subscribe: (listener) => {
      anyListeners.add(listener);
      return () => {
        anyListeners.delete(listener);
      };
    },
    subscribeProject: (projectKey, listener) => {
      let projectListeners = listenersByProject.get(projectKey);
      if (!projectListeners) {
        projectListeners = new Set();
        listenersByProject.set(projectKey, projectListeners);
      }
      projectListeners.add(listener);
      return () => {
        const current = listenersByProject.get(projectKey);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          listenersByProject.delete(projectKey);
        }
      };
    },
  };
}
