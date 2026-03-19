import { randomUUID } from "node:crypto";

import { logger } from "../../logger.js";
import type { SlackSessionRecord, SlackUserIdentity } from "../../types.js";
import type {
  AgentBackend,
  AgentInputItem,
  AgentTurnResult,
  ReadTurnResult,
  ReadTurnResultOptions,
  StartedTurn
} from "../agent-backend.js";
import {
  buildClaudeInstructions,
  writeClaudeMd
} from "./claude-instructions.js";
import {
  spawnClaudeProcess,
  waitForProcessExit,
  type ActiveClaudeProcess
} from "./claude-process.js";

interface ActiveTurnEntry {
  process: ActiveClaudeProcess;
  readonly threadId: string;
  readonly turnId: string;
  resolve: (result: AgentTurnResult) => void;
  reject: (error: Error) => void;
}

export class ClaudeBackend implements AgentBackend {
  readonly #serviceName: string;
  readonly #brokerHttpBaseUrl: string;
  readonly #reposRoot: string;
  readonly #model: string | undefined;
  readonly #apiKey: string | undefined;
  readonly #oauthToken: string | undefined;
  readonly #maxTurnTimeoutMs: number;

  /** Maps agentThreadId -> Claude CLI session ID (captured from first run output). */
  readonly #claudeSessions = new Map<string, string>();
  /** Maps turnId -> active subprocess. */
  readonly #activeTurns = new Map<string, ActiveTurnEntry>();
  /** Maps turnId -> completed turn result for reconciler queries. */
  readonly #completedTurns = new Map<string, ReadTurnResult>();
  /** Tracks which threads have had CLAUDE.md written. */
  readonly #initializedThreads = new Set<string>();

  #slackBotIdentity: SlackUserIdentity | null = null;

  constructor(options: {
    readonly serviceName: string;
    readonly brokerHttpBaseUrl: string;
    readonly reposRoot: string;
    readonly model?: string | undefined;
    readonly apiKey?: string | undefined;
    readonly oauthToken?: string | undefined;
    readonly maxTurnTimeoutMs?: number | undefined;
  }) {
    this.#serviceName = options.serviceName;
    this.#brokerHttpBaseUrl = options.brokerHttpBaseUrl;
    this.#reposRoot = options.reposRoot;
    this.#model = options.model;
    this.#apiKey = options.apiKey;
    this.#oauthToken = options.oauthToken;
    this.#maxTurnTimeoutMs = options.maxTurnTimeoutMs ?? 300_000;
  }

  async start(): Promise<void> {
    logger.info("Claude backend started", {
      model: this.#model ?? "default"
    });
  }

  async stop(): Promise<void> {
    for (const [turnId, entry] of this.#activeTurns) {
      entry.process.kill("SIGTERM");
      this.#activeTurns.delete(turnId);
    }
    logger.info("Claude backend stopped");
  }

  setSlackBotIdentity(identity: SlackUserIdentity | null): void {
    this.#slackBotIdentity = identity;
  }

  async ensureThread(session: SlackSessionRecord): Promise<string> {
    if (session.agentThreadId) {
      await this.#ensureClaudeMd(session);
      return session.agentThreadId;
    }

    const threadId = randomUUID();
    await this.#writeClaudeMd(session, threadId);
    return threadId;
  }

  async startTurn(
    session: SlackSessionRecord,
    input: readonly AgentInputItem[]
  ): Promise<StartedTurn> {
    if (!session.agentThreadId) {
      throw new Error(`Session ${session.key} has no agent thread id`);
    }

    const turnId = randomUUID();
    const prompt = buildPrompt(input);
    const claudeSessionId = this.#claudeSessions.get(session.agentThreadId);

    const process = spawnClaudeProcess({
      prompt,
      sessionId: claudeSessionId,
      cwd: session.workspacePath,
      model: this.#model,
      apiKey: this.#apiKey,
      oauthToken: this.#oauthToken,
      timeoutMs: this.#maxTurnTimeoutMs
    });

    const completion = new Promise<AgentTurnResult>((resolve, reject) => {
      const entry: ActiveTurnEntry = {
        process,
        threadId: session.agentThreadId!,
        turnId,
        resolve,
        reject
      };
      this.#activeTurns.set(turnId, entry);

      process.completion
        .then((result) => {
          this.#activeTurns.delete(turnId);

          // Capture Claude session ID for future --resume calls
          if (result.sessionId) {
            this.#claudeSessions.set(session.agentThreadId!, result.sessionId);
          }

          const turnResult: AgentTurnResult = {
            threadId: session.agentThreadId!,
            turnId,
            finalMessage: result.text,
            aborted: result.interrupted
          };

          // Cache for reconciler
          this.#completedTurns.set(turnId, {
            status: result.interrupted ? "interrupted" : "completed",
            finalMessage: result.text
          });

          logger.info("Claude turn completed", {
            turnId,
            exitCode: result.exitCode,
            interrupted: result.interrupted,
            capturedSessionId: Boolean(result.sessionId),
            responseLength: result.text.length
          });

          resolve(turnResult);
        })
        .catch((error) => {
          this.#activeTurns.delete(turnId);

          this.#completedTurns.set(turnId, {
            status: "failed",
            finalMessage: "",
            errorMessage: error instanceof Error ? error.message : String(error)
          });

          logger.error("Claude turn failed", {
            turnId,
            error: error instanceof Error ? error.message : String(error)
          });

          reject(error);
        });
    });

    logger.info("Claude turn started", {
      sessionKey: session.key,
      turnId,
      threadId: session.agentThreadId,
      hasClaudeSession: Boolean(claudeSessionId)
    });

    return { turnId, completion };
  }

  async steer(
    session: SlackSessionRecord,
    input: readonly AgentInputItem[]
  ): Promise<void> {
    if (!session.agentThreadId || !session.activeTurnId) {
      throw new Error(`Session ${session.key} has no active turn to steer`);
    }

    const entry = this.#activeTurns.get(session.activeTurnId);
    if (!entry) {
      throw new Error("No active turn to steer");
    }

    // Interrupt the current process
    entry.process.kill("SIGINT");
    const exited = await waitForProcessExit(entry.process.child, 3_000);
    if (!exited) {
      entry.process.kill("SIGTERM");
      await waitForProcessExit(entry.process.child, 2_000);
    }

    // Wait for completion to settle (it will resolve as interrupted)
    await entry.process.completion.catch(() => {});

    // Get the Claude session ID (may have been captured from the interrupted run)
    const claudeSessionId = this.#claudeSessions.get(session.agentThreadId);

    // Start a new process with the steer input, resuming the same Claude session
    const prompt = buildPrompt(input);
    const newProcess = spawnClaudeProcess({
      prompt,
      sessionId: claudeSessionId,
      cwd: session.workspacePath,
      model: this.#model,
      apiKey: this.#apiKey,
      timeoutMs: this.#maxTurnTimeoutMs
    });

    // Replace the process in the active turn entry and rewire completion
    entry.process = newProcess;

    newProcess.completion
      .then((result) => {
        this.#activeTurns.delete(entry.turnId);

        if (result.sessionId) {
          this.#claudeSessions.set(session.agentThreadId!, result.sessionId);
        }

        const turnResult: AgentTurnResult = {
          threadId: entry.threadId,
          turnId: entry.turnId,
          finalMessage: result.text,
          aborted: result.interrupted
        };

        this.#completedTurns.set(entry.turnId, {
          status: result.interrupted ? "interrupted" : "completed",
          finalMessage: result.text
        });

        entry.resolve(turnResult);
      })
      .catch((error) => {
        this.#activeTurns.delete(entry.turnId);

        this.#completedTurns.set(entry.turnId, {
          status: "failed",
          finalMessage: "",
          errorMessage: error instanceof Error ? error.message : String(error)
        });

        entry.reject(error instanceof Error ? error : new Error(String(error)));
      });

    logger.debug("Claude turn steered via interrupt-and-resume", {
      sessionKey: session.key,
      turnId: entry.turnId,
      hasClaudeSession: Boolean(claudeSessionId)
    });
  }

  async interrupt(session: SlackSessionRecord): Promise<void> {
    if (!session.activeTurnId) {
      return;
    }

    const entry = this.#activeTurns.get(session.activeTurnId);
    if (!entry) {
      return;
    }

    entry.process.kill("SIGINT");
    logger.debug("Claude turn interrupted", {
      sessionKey: session.key,
      turnId: session.activeTurnId
    });
  }

  async readTurnResult(
    _session: SlackSessionRecord,
    turnId: string,
    options?: ReadTurnResultOptions
  ): Promise<ReadTurnResult | null> {
    // Check completed turns cache
    const cached = this.#completedTurns.get(turnId);
    if (cached) {
      return cached;
    }

    // Check active turns
    const entry = this.#activeTurns.get(turnId);
    if (entry) {
      return {
        status: "inProgress",
        finalMessage: entry.process.partialText
      };
    }

    // Turn not found
    if (options?.treatMissingAsStale) {
      return null;
    }

    return null;
  }

  isRecoverableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return [
      "SIGINT",
      "SIGTERM",
      "SIGKILL",
      "process exited",
      "spawn claude ENOENT"
    ].some((pattern) => message.includes(pattern));
  }

  async #ensureClaudeMd(session: SlackSessionRecord): Promise<void> {
    if (!session.agentThreadId || this.#initializedThreads.has(session.agentThreadId)) {
      return;
    }
    await this.#writeClaudeMd(session, session.agentThreadId);
  }

  async #writeClaudeMd(session: SlackSessionRecord, threadId: string): Promise<void> {
    const instructions = await buildClaudeInstructions({
      channelId: session.channelId,
      rootThreadTs: session.rootThreadTs,
      workspacePath: session.workspacePath,
      brokerHttpBaseUrl: this.#brokerHttpBaseUrl,
      reposRoot: this.#reposRoot,
      slackBotIdentity: this.#slackBotIdentity
    });
    await writeClaudeMd(session.workspacePath, instructions);
    this.#initializedThreads.add(threadId);
  }
}

function buildPrompt(input: readonly AgentInputItem[]): string {
  const parts: string[] = [];
  for (const item of input) {
    if (item.type === "text") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push(`[Image: ${item.url.slice(0, 100)}...]`);
    }
  }
  return parts.join("\n\n");
}
