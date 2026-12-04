import { beforeEach, describe, expect, it } from "vitest";
import { connectAttemptKey, markAttemptsDone, readAttempt } from "@/app/connect/attempt";

class MemoryStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

const TOKEN = "abcdefghijklmnopqrstuvwxyz012345";
const MIN = 60_000;

describe("share link attempt memory", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage();
  });

  it("remembers a started sign-in for 30 minutes", () => {
    localStorage.setItem(connectAttemptKey(TOKEN), JSON.stringify({ startedAt: 0 }));
    expect(readAttempt(TOKEN, 29 * MIN)).toEqual({ startedAt: 0 });
    expect(readAttempt(TOKEN, 31 * MIN)).toBeNull();
  });

  it("marks recent attempts done and keeps them for a week", () => {
    localStorage.setItem(connectAttemptKey(TOKEN), JSON.stringify({ startedAt: 0 }));
    markAttemptsDone(5 * MIN);
    expect(readAttempt(TOKEN, 60 * MIN)).toEqual({ startedAt: 0, doneAt: 5 * MIN });
    expect(readAttempt(TOKEN, 8 * 24 * 60 * MIN)).toBeNull();
  });

  it("ignores missing or garbled entries", () => {
    expect(readAttempt(TOKEN)).toBeNull();
    localStorage.setItem(connectAttemptKey(TOKEN), "{not json");
    expect(readAttempt(TOKEN)).toBeNull();
  });
});
