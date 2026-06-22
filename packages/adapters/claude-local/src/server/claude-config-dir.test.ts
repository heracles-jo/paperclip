import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AdapterConfigInvalidError,
  applyClaudeConfigDirOverride,
  assertClaudeConfigDirValid,
} from "./execute.js";

describe("assertClaudeConfigDirValid (CMP-417)", () => {
  const cleanupDirs: string[] = [];
  const cleanupFiles: string[] = [];

  afterEach(async () => {
    while (cleanupFiles.length > 0) {
      const file = cleanupFiles.pop();
      if (file) await fs.rm(file, { force: true }).catch(() => undefined);
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("accepts an existing readable absolute directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-config-dir-ok-"));
    cleanupDirs.push(root);
    await expect(assertClaudeConfigDirValid(root)).resolves.toBeUndefined();
  });

  it("rejects relative paths with ADAPTER_CONFIG_INVALID", async () => {
    const err = await assertClaudeConfigDirValid("relative/path").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterConfigInvalidError);
    expect((err as AdapterConfigInvalidError).code).toBe("ADAPTER_CONFIG_INVALID");
    expect((err as AdapterConfigInvalidError).field).toBe("claudeConfigDir");
    expect((err as AdapterConfigInvalidError).reason).toBe("must be an absolute path");
    expect((err as Error).message).toContain("ADAPTER_CONFIG_INVALID");
    expect((err as Error).message).toContain("claudeConfigDir");
  });

  it("rejects a missing path with reason 'not found'", async () => {
    const missing = path.join(os.tmpdir(), `paperclip-claude-config-dir-missing-${Date.now()}-${process.pid}`);
    const err = await assertClaudeConfigDirValid(missing).catch((e) => e);
    expect(err).toBeInstanceOf(AdapterConfigInvalidError);
    expect((err as AdapterConfigInvalidError).reason).toBe("not found");
    expect((err as Error).message).toContain("not found");
    expect((err as Error).message).toContain(missing);
  });

  it("rejects a regular file with reason 'not a directory'", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-config-dir-file-"));
    cleanupDirs.push(root);
    const filePath = path.join(root, "not-a-dir");
    await fs.writeFile(filePath, "x", "utf8");
    cleanupFiles.push(filePath);
    const err = await assertClaudeConfigDirValid(filePath).catch((e) => e);
    expect(err).toBeInstanceOf(AdapterConfigInvalidError);
    expect((err as AdapterConfigInvalidError).reason).toBe("not a directory");
  });

  it("injects CLAUDE_CONFIG_DIR into env when claudeConfigDir is set (unit)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-config-dir-inject-"));
    cleanupDirs.push(root);
    const env: Record<string, string> = { HOME: "/tmp", OTHER_VAR: "keep-me" };
    await applyClaudeConfigDirOverride(env, { claudeConfigDir: root });
    expect(env.CLAUDE_CONFIG_DIR).toBe(root);
    expect(env.HOME).toBe("/tmp");
    expect(env.OTHER_VAR).toBe("keep-me");
  });

  it("leaves env untouched when claudeConfigDir is absent/blank", async () => {
    const env: Record<string, string> = { CLAUDE_CONFIG_DIR: "/preserved" };
    await applyClaudeConfigDirOverride(env, {});
    expect(env.CLAUDE_CONFIG_DIR).toBe("/preserved");
    await applyClaudeConfigDirOverride(env, { claudeConfigDir: "   " });
    expect(env.CLAUDE_CONFIG_DIR).toBe("/preserved");
  });

  it("isolates env across two agents pointed at different pools (integration)", async () => {
    const poolA = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-pool-a-"));
    const poolB = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-pool-b-"));
    cleanupDirs.push(poolA, poolB);

    const envA: Record<string, string> = { HOME: "/a" };
    const envB: Record<string, string> = { HOME: "/b" };
    await applyClaudeConfigDirOverride(envA, { claudeConfigDir: poolA });
    await applyClaudeConfigDirOverride(envB, { claudeConfigDir: poolB });

    expect(envA.CLAUDE_CONFIG_DIR).toBe(poolA);
    expect(envB.CLAUDE_CONFIG_DIR).toBe(poolB);
    expect(envA.CLAUDE_CONFIG_DIR).not.toBe(envB.CLAUDE_CONFIG_DIR);
    expect(envA.HOME).toBe("/a");
    expect(envB.HOME).toBe("/b");
  });

  it("fails fast when applyClaudeConfigDirOverride sees a missing path (no silent fall-through)", async () => {
    const missing = path.join(os.tmpdir(), `paperclip-claude-config-dir-apply-missing-${Date.now()}-${process.pid}`);
    const env: Record<string, string> = {};
    const err = await applyClaudeConfigDirOverride(env, { claudeConfigDir: missing }).catch((e) => e);
    expect(err).toBeInstanceOf(AdapterConfigInvalidError);
    expect((err as AdapterConfigInvalidError).reason).toBe("not found");
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("rejects an unreadable directory with reason 'unreadable'", async () => {
    if (process.getuid && process.getuid() === 0) {
      return;
    }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-config-dir-perm-"));
    cleanupDirs.push(root);
    const locked = path.join(root, "locked");
    await fs.mkdir(locked);
    await fs.chmod(locked, 0o000);
    try {
      const err = await assertClaudeConfigDirValid(locked).catch((e) => e);
      expect(err).toBeInstanceOf(AdapterConfigInvalidError);
      expect((err as AdapterConfigInvalidError).reason).toBe("unreadable");
    } finally {
      await fs.chmod(locked, 0o700).catch(() => undefined);
    }
  });
});
