import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ClaudeBackend } from "../src/services/claude/claude-backend.js";
import { buildClaudeInstructions } from "../src/services/claude/claude-instructions.js";
import type { SlackSessionRecord } from "../src/types.js";

describe("ClaudeBackend", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        fs.rm(dir, { force: true, recursive: true })
      )
    );
  });

  function createTestSession(workspacePath: string): SlackSessionRecord {
    return {
      key: "C123:111.222",
      channelId: "C123",
      rootThreadTs: "111.222",
      workspacePath,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  it("ensureThread returns a UUID and writes CLAUDE.md", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-backend-"));
    tempDirs.push(tempDir);
    const workspace = path.join(tempDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });

    const backend = new ClaudeBackend({
      serviceName: "test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/tmp/repos"
    });

    await backend.start();
    const session = createTestSession(workspace);
    const threadId = await backend.ensureThread(session);

    expect(threadId).toMatch(/^[0-9a-f-]{36}$/);

    const claudeMd = await fs.readFile(path.join(workspace, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("channel_id: C123");
    expect(claudeMd).toContain("thread_ts: 111.222");
    expect(claudeMd).toContain("session_workspace:");
    expect(claudeMd).toContain("/slack/post-message");

    await backend.stop();
  });

  it("ensureThread reuses existing agentThreadId", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-backend-"));
    tempDirs.push(tempDir);
    const workspace = path.join(tempDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });

    const backend = new ClaudeBackend({
      serviceName: "test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/tmp/repos"
    });

    await backend.start();
    const session: SlackSessionRecord = {
      ...createTestSession(workspace),
      agentThreadId: "existing-thread-id"
    };
    const threadId = await backend.ensureThread(session);

    expect(threadId).toBe("existing-thread-id");
    await backend.stop();
  });

  it("readTurnResult returns null for unknown turns", async () => {
    const backend = new ClaudeBackend({
      serviceName: "test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/tmp/repos"
    });

    await backend.start();
    const session = createTestSession("/tmp/workspace");
    const result = await backend.readTurnResult(session, "nonexistent-turn");

    expect(result).toBeNull();
    await backend.stop();
  });

  it("isRecoverableError matches signal-based errors", () => {
    const backend = new ClaudeBackend({
      serviceName: "test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/tmp/repos"
    });

    expect(backend.isRecoverableError(new Error("process exited with SIGINT"))).toBe(true);
    expect(backend.isRecoverableError(new Error("SIGTERM received"))).toBe(true);
    expect(backend.isRecoverableError(new Error("spawn claude ENOENT"))).toBe(true);
    expect(backend.isRecoverableError(new Error("API rate limit exceeded"))).toBe(false);
  });
});

describe("buildClaudeInstructions", () => {
  it("generates instructions with all required sections", async () => {
    const instructions = await buildClaudeInstructions({
      channelId: "C123",
      rootThreadTs: "111.222",
      workspacePath: "/workspace/test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/repos",
      slackBotIdentity: {
        userId: "U999",
        mention: "<@U999>",
        displayName: "claude-bot"
      }
    });

    expect(instructions).toContain("channel_id: C123");
    expect(instructions).toContain("thread_ts: 111.222");
    expect(instructions).toContain("session_workspace: /workspace/test");
    expect(instructions).toContain("shared_repos_root: /repos");
    expect(instructions).toContain("/slack/post-message");
    expect(instructions).toContain("/slack/post-file");
    expect(instructions).toContain("/slack/thread-history");
    expect(instructions).toContain("/jobs/register");
    expect(instructions).toContain("bot_user_id: U999");
    expect(instructions).toContain("bot_mention: <@U999>");
    expect(instructions).toContain("bot_display_name: claude-bot");
    expect(instructions).toContain("BROKER_JOB_HELPER");
    expect(instructions).toContain("Do not assume it is addressed to you");
  });

  it("handles null bot identity", async () => {
    const instructions = await buildClaudeInstructions({
      channelId: "C123",
      rootThreadTs: "111.222",
      workspacePath: "/workspace/test",
      brokerHttpBaseUrl: "http://127.0.0.1:3000",
      reposRoot: "/repos",
      slackBotIdentity: null
    });

    expect(instructions).toContain("Slack bot identity: when a Slack message mentions the bot user");
  });
});
