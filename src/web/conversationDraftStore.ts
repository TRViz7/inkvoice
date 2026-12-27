import { useSyncExternalStore } from "react";

export interface ConversationDraftStore {
  getDraft(): string;
  setDraft(next: string | ((current: string) => string)): void;
  appendSnippet(snippet: string): void;
  clearDraft(): void;
  subscribe(listener: () => void): () => void;
}

export function createConversationDraftStore(initialDraft = ""): ConversationDraftStore {
  let draft = initialDraft;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    getDraft() {
      return draft;
    },
    setDraft(next) {
      const resolved = typeof next === "function" ? next(draft) : next;
      if (resolved === draft) return;
      draft = resolved;
      notify();
    },
    appendSnippet(snippet) {
      const trimmed = snippet.trim();
      if (!trimmed) return;
      const existing = draft.trimEnd();
      const resolved = existing ? `${existing}\n\n${trimmed}\n` : `${trimmed}\n`;
      if (resolved === draft) return;
      draft = resolved;
      notify();
    },
    clearDraft() {
      if (draft === "") return;
      draft = "";
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

export function useConversationDraft(store: ConversationDraftStore): string {
  return useSyncExternalStore(store.subscribe, store.getDraft, store.getDraft);
}
