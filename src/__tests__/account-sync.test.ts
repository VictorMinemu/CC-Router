import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { TokenPool } from "../proxy/token-pool.js";
import { readAccountsFromPath, loadOpenAIAccounts } from "../config/manager.js";
import { startAccountSync, syncAccountsFromDisk } from "../proxy/account-sync.js";
import { persistAccountTokens } from "../proxy/token-refresher.js";
import type { AccountRecord } from "../proxy/types.js";

const claude = (id: string, refreshToken = `rt-${id}`): AccountRecord => ({
  id,
  provider: "anthropic_subscription",
  accessToken: `at-${id}`,
  refreshToken,
  expiresAt: Date.now() + 3_600_000,
  scopes: ["user:inference"],
});

const openai = (id: string, refreshToken = `rt-${id}`): AccountRecord => ({
  id,
  provider: "openai_subscription",
  accessToken: `at-${id}`,
  refreshToken,
  expiresAt: Date.now() + 3_600_000,
  scopes: ["openid"],
});

describe("syncAccountsFromDisk", () => {
  let dir: string;
  let path: string;

  const write = (records: AccountRecord[]) => writeFileSync(path, JSON.stringify(records));
  const boot = () => {
    const pool = new TokenPool(readAccountsFromPath(path));
    const openAIAccounts = loadOpenAIAccounts(path);
    return { pool, openAIAccounts, path };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccr-sync-"));
    path = join(dir, "accounts.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("drops accounts removed with the CLI while the proxy runs", () => {
    write([claude("vic-3"), claude("keep"), openai("openai-vic1")]);
    const targets = boot();

    write([claude("keep")]);
    const result = syncAccountsFromDisk(targets);

    expect(result.removed.sort()).toEqual(["openai-vic1", "vic-3"]);
    expect(targets.pool.getAll().map(a => a.id)).toEqual(["keep"]);
    expect(targets.openAIAccounts).toEqual([]);
  });

  it("loads accounts added with the CLI without a restart", () => {
    write([claude("keep")]);
    const targets = boot();

    write([claude("keep"), claude("new-claude"), openai("new-openai")]);
    const result = syncAccountsFromDisk(targets);

    expect(result.added).toEqual(["new-claude", "new-openai"]);
    expect(targets.pool.findById("new-claude")?.tokens.accessToken).toBe("at-new-claude");
    expect(targets.openAIAccounts.map(a => a.id)).toEqual(["new-openai"]);
  });

  it("adopts a new login for an account that needed one", () => {
    write([claude("vic-3", "rt-dead"), openai("openai-vic1", "rt-dead")]);
    const targets = boot();
    const live = targets.pool.findById("vic-3")!;
    live.healthy = false;
    live.needsLogin = true;
    live.lastError = "refresh token rejected";
    targets.openAIAccounts[0].needsLogin = true;

    write([claude("vic-3", "rt-fresh"), openai("openai-vic1", "rt-fresh")]);
    const result = syncAccountsFromDisk(targets);

    expect(result.reauthenticated).toEqual(["vic-3", "openai-vic1"]);
    expect(live.tokens.refreshToken).toBe("rt-fresh");
    expect(live.healthy).toBe(true);
    expect(live.needsLogin).toBe(false);
    expect(live.lastError).toBeUndefined();
    expect(targets.openAIAccounts[0].refreshToken).toBe("rt-fresh");
    expect(targets.openAIAccounts[0].needsLogin).toBe(false);
  });

  it("keeps tokens the proxy rotated itself (its own write is not an external change)", () => {
    write([claude("a")]);
    const targets = boot();
    const live = targets.pool.findById("a")!;
    live.tokens.refreshToken = "rt-rotated";
    live.tokens.accessToken = "at-rotated";
    persistAccountTokens(live, path);

    const result = syncAccountsFromDisk(targets);

    expect(result.reauthenticated).toEqual([]);
    expect(live.tokens.accessToken).toBe("at-rotated");
  });

  it("never reverts to stale disk tokens when the proxy could not write its rotated ones", () => {
    write([claude("a")]);
    const targets = boot();
    const live = targets.pool.findById("a")!;
    // Refreshed in memory, but the write failed: disk still holds the old refresh token.
    live.tokens.refreshToken = "rt-rotated";

    syncAccountsFromDisk(targets);

    expect(live.tokens.refreshToken).toBe("rt-rotated");
  });

  it("applies enabled and usage caps edited on disk", () => {
    write([claude("a"), openai("o")]);
    const targets = boot();

    write([{ ...claude("a"), enabled: false, sessionLimitPercent: 50 }, { ...openai("o"), enabled: false }]);
    syncAccountsFromDisk(targets);

    expect(targets.pool.findById("a")?.enabled).toBe(false);
    expect(targets.pool.findById("a")?.sessionLimitPercent).toBe(50);
    expect(targets.openAIAccounts[0].enabled).toBe(false);
  });

  it("throws on a malformed file instead of emptying the pool", () => {
    write([claude("a")]);
    const targets = boot();

    writeFileSync(path, "[{ broken json");

    expect(() => syncAccountsFromDisk(targets)).toThrow();
    expect(targets.pool.getAll().map(a => a.id)).toEqual(["a"]);
  });

  it("does not resurrect an account removed while its refresh was in flight", () => {
    write([claude("a"), claude("b")]);
    const targets = boot();
    const live = targets.pool.findById("a")!;

    write([claude("b")]);
    live.tokens.refreshToken = "rt-late";
    expect(persistAccountTokens(live, path)).toBe(false);

    expect(JSON.parse(readFileSync(path, "utf-8")).map((r: AccountRecord) => r.id)).toEqual(["b"]);
  });

  it("polls the file and reports changes", async () => {
    vi.useFakeTimers();
    try {
      write([claude("a")]);
      const targets = boot();
      const onChange = vi.fn();
      const stop = startAccountSync(targets, onChange, 1_000);

      write([claude("a"), claude("b"), claude("c")]);
      await vi.advanceTimersByTimeAsync(1_000);
      stop();

      expect(onChange).toHaveBeenCalledWith({ added: ["b", "c"], removed: [], reauthenticated: [] });
      expect(targets.pool.getAll()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the current accounts and logs when the file becomes malformed", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      write([claude("a")]);
      const targets = boot();
      const stop = startAccountSync(targets, () => {}, 1_000);

      writeFileSync(path, "{ not an array of accounts, and longer than before }");
      await vi.advanceTimersByTimeAsync(1_000);
      stop();

      expect(targets.pool.getAll().map(a => a.id)).toEqual(["a"]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("keeping current accounts"));
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
    }
  });
});
