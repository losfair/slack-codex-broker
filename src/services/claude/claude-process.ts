import { spawn, type ChildProcess } from "node:child_process";

import { logger } from "../../logger.js";

export interface ClaudeRunOptions {
  readonly prompt: string;
  readonly sessionId?: string | undefined;
  readonly cwd: string;
  readonly model?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly oauthToken?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ClaudeRunResult {
  readonly sessionId: string | undefined;
  readonly text: string;
  readonly exitCode: number | null;
  readonly interrupted: boolean;
}

export interface ActiveClaudeProcess {
  readonly child: ChildProcess;
  readonly completion: Promise<ClaudeRunResult>;
  partialText: string;
  kill(signal?: NodeJS.Signals): void;
}

export function spawnClaudeProcess(options: ClaudeRunOptions): ActiveClaudeProcess {
  const args = [
    "-p", options.prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--dangerously-skip-permissions"
  ];

  if (options.sessionId) {
    args.push("--resume", options.sessionId);
  }

  if (options.model) {
    args.push("--model", options.model);
  }

  logger.debug("Spawning Claude CLI process", {
    cwd: options.cwd,
    hasSessionId: Boolean(options.sessionId),
    model: options.model ?? null
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env
  };

  if (options.apiKey) {
    env.ANTHROPIC_API_KEY = options.apiKey;
  }

  if (options.oauthToken) {
    env.CLAUDE_CODE_OAUTH_TOKEN = options.oauthToken;
  }

  logger.info("Spawning Claude CLI", {
    cwd: options.cwd,
    args: args.filter((a) => a !== options.prompt),
    promptLength: options.prompt.length,
    pid: undefined as number | undefined
  });

  const child = spawn("claude", args, {
    cwd: options.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  logger.info("Claude CLI process started", { pid: child.pid });

  const state: ActiveClaudeProcess = {
    child,
    partialText: "",
    completion: null as unknown as Promise<ClaudeRunResult>,
    kill(signal: NodeJS.Signals = "SIGINT") {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    }
  };

  const completion = monitorProcess(child, state, options.timeoutMs);
  (state as { completion: Promise<ClaudeRunResult> }).completion = completion;

  return state;
}

async function monitorProcess(
  child: ChildProcess,
  state: ActiveClaudeProcess,
  timeoutMs?: number
): Promise<ClaudeRunResult> {
  let sessionId: string | undefined;
  let lastText = "";
  let interrupted = false;
  let stderrTail = "";
  let timeoutTimer: NodeJS.Timeout | undefined;

  if (timeoutMs && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      logger.warn("Claude CLI process timed out, sending SIGINT", {
        timeoutMs,
        pid: child.pid
      });
      interrupted = true;
      child.kill("SIGINT");
    }, timeoutMs);
  }

  child.stdout?.on("data", (chunk: Buffer) => {
    const lines = chunk.toString().split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const message = JSON.parse(line) as StreamMessage;
        if (message.type === "assistant" && message.subtype === "text") {
          lastText += message.content ?? "";
          state.partialText = lastText;
        } else if (message.type === "result") {
          sessionId = message.session_id;
          if (message.result) {
            lastText = message.result;
            state.partialText = lastText;
          }
        }
      } catch {
        // Non-JSON line, ignore
      }
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stderrTail = (stderrTail + text).slice(-2000);
    logger.debug("Claude CLI stderr", { pid: child.pid, text: text.trim() });
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("exit", (code, signal) => {
      if (signal === "SIGINT" || signal === "SIGTERM") {
        interrupted = true;
      }
      resolve(code);
    });

    child.once("error", (error) => {
      logger.warn("Claude CLI process error", {
        error: error.message,
        pid: child.pid
      });
      resolve(null);
    });
  });

  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
  }

  logger.info("Claude CLI process exited", {
    exitCode,
    pid: child.pid,
    interrupted,
    responseLength: lastText.trim().length,
    capturedSessionId: Boolean(sessionId)
  });

  if (exitCode !== 0 && exitCode !== null && !interrupted) {
    logger.warn("Claude CLI process exited with non-zero code", {
      exitCode,
      pid: child.pid,
      stderrTail: stderrTail.trim() || undefined
    });
  }

  return {
    sessionId,
    text: lastText.trim(),
    exitCode,
    interrupted
  };
}

interface StreamMessage {
  readonly type?: string;
  readonly subtype?: string;
  readonly content?: string;
  readonly session_id?: string;
  readonly result?: string;
}

export async function waitForProcessExit(
  child: ChildProcess,
  timeoutMs: number
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);

    const onExit = () => {
      cleanup();
      resolve(true);
    };

    const cleanup = () => {
      clearTimeout(timeout);
      child.off("exit", onExit);
    };

    child.once("exit", onExit);
  });
}
