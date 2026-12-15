import { expect, it, vi } from "vite-plus/test";

it("loads and updates only this app's stash and composer drafts", async () => {
  const prior = "t3code:prompt-stash:v2";
  const old = "t3code:prompt-stash:v1";
  const entry = {
    id: "old",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Earlier prompt",
    attachments: [],
    droppedImageNames: [],
  };
  const initial = JSON.stringify({ version: 2, state: { entries: [entry] } });
  const values = new Map([
    [prior, initial],
    [old, "untouched"],
  ]);
  const touched = new Set<string>();
  vi.stubGlobal("localStorage", {
    getItem(key: string) {
      touched.add(key);
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      touched.add(key);
      values.set(key, value);
    },
    removeItem(key: string) {
      touched.add(key);
      values.delete(key);
    },
  });
  try {
    const { usePromptStashStore } = await import("./promptStashStore");
    expect(usePromptStashStore.getState().entries).toEqual([]);
    const current = { ...entry, id: "new", prompt: "New prompt" };
    expect(usePromptStashStore.getState().stashEntry(current).durable).toBe(true);
    expect(JSON.parse(values.get("n8gnull:prompt-stash:v2")!).state.entries).toEqual([current]);
    expect(values.get(prior)).toBe(initial);
    expect(values.get(old)).toBe("untouched");
    expect([...touched].every((key) => key.startsWith("n8gnull:"))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
