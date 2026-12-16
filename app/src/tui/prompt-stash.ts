/**
 * prompt-stash.ts — Prompt Draft Stash (HorizonCode `DialogStash` / `draft-stash.ts` parity, Wave 30)
 *
 * Lets users stash an in-progress prompt (`/stash <text>`), list stashed entries
 * (`/stash list`), pop the latest entry back (`/stash pop`), or clear (`/stash clear`).
 */

export interface StashedPrompt {
  readonly id: number;
  readonly text: string;
  readonly createdAt: string;
}

export interface PromptStash {
  push(text: string): StashedPrompt;
  pop(): StashedPrompt | undefined;
  list(): readonly StashedPrompt[];
  clear(): number;
  size(): number;
}

export function createPromptStash(cap = 20): PromptStash {
  const items: StashedPrompt[] = [];
  let nextId = 1;

  return {
    push(text: string) {
      const entry: StashedPrompt = {
        id: nextId++,
        text,
        createdAt: new Date().toISOString(),
      };
      items.unshift(entry);
      if (items.length > cap) items.length = cap;
      return entry;
    },
    pop() {
      return items.shift();
    },
    list() {
      return items.slice();
    },
    clear() {
      const n = items.length;
      items.length = 0;
      return n;
    },
    size() {
      return items.length;
    },
  };
}
