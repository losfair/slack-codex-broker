import type {
  AgentBackend,
  AgentInputItem,
  AgentTurnResult
} from "../agent-backend.js";
import { logger } from "../../logger.js";
import type {
  SlackInputMessage,
  SlackSessionRecord
} from "../../types.js";
import { SessionManager } from "../session-manager.js";
import { SlackApi } from "./slack-api.js";
import { formatSlackMessageForCodex } from "./slack-message-format.js";
import { SlackInboundStore } from "./slack-inbound-store.js";

export class SlackTurnRunner {
  readonly #agent: AgentBackend;
  readonly #slackApi: SlackApi;
  readonly #sessions: SessionManager;
  readonly #inboundStore: SlackInboundStore;

  constructor(options: {
    readonly agent: AgentBackend;
    readonly slackApi: SlackApi;
    readonly sessions: SessionManager;
    readonly inboundStore: SlackInboundStore;
  }) {
    this.#agent = options.agent;
    this.#slackApi = options.slackApi;
    this.#sessions = options.sessions;
    this.#inboundStore = options.inboundStore;
  }

  async steerActiveTurn(session: SlackSessionRecord, item: SlackInputMessage): Promise<void> {
    const sender = item.source !== "background_job_event" && item.source !== "recovered_thread_batch" && item.senderKind === "user"
      ? await this.#slackApi.getUserIdentity(item.userId)
      : null;
    const formattedMessage = formatSlackMessageForCodex(item, sender);
    const imageItems = await this.#buildImageInputItems(item);
    await this.#agent.steer(
      session,
      [
        createTextInputItem([
          item.recoveryKind === "socket_ready_missed_messages"
            ? "The broker server restarted or reconnected while the current turn was active."
            : "A newer Slack message arrived while the current turn is still active.",
          item.recoveryKind === "socket_ready_missed_messages"
            ? "These are Slack thread messages that may have been missed while the broker was offline. Review the batch and decide whether you need to adjust the ongoing work or reply now."
            : "Treat it as the latest instruction and adjust the ongoing work accordingly.",
          "",
          formattedMessage
        ].join("\n")),
        ...imageItems
      ]
    );
  }

  async buildTurnInput(message: SlackInputMessage): Promise<readonly AgentInputItem[]> {
    const sender = message.source !== "background_job_event" && message.source !== "recovered_thread_batch" && message.senderKind === "user"
      ? await this.#slackApi.getUserIdentity(message.userId)
      : null;
    const inputText = formatSlackMessageForCodex(message, sender);
    const imageItems = await this.#buildImageInputItems(message);
    return [
      createTextInputItem(inputText),
      ...imageItems
    ];
  }

  async runTurnWithRecovery(options: {
    readonly session: SlackSessionRecord;
    readonly sessionKey: string;
    readonly senderUserId: string;
    readonly input: readonly AgentInputItem[];
    readonly messageTsList: readonly string[];
  }): Promise<{
    readonly session: SlackSessionRecord;
    readonly result: AgentTurnResult;
  }> {
    let session = options.session;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const startedTurn = await this.#agent.startTurn(session, options.input);
      logger.debug("Codex turn started", {
        sessionKey: options.sessionKey,
        turnId: startedTurn.turnId,
        senderUserId: options.senderUserId,
        attempt: attempt + 1
      });
      await this.#inboundStore.markMessagesInflightByTs(session, options.messageTsList, startedTurn.turnId);
      session = await this.#sessions.setActiveTurnId(
        session.channelId,
        session.rootThreadTs,
        startedTurn.turnId
      );

      try {
        const result = await startedTurn.completion;
        logger.debug("Codex turn completed", {
          sessionKey: options.sessionKey,
          turnId: result.turnId,
          aborted: result.aborted,
          attempt: attempt + 1
        });
        session = await this.#inboundStore.markTurnBatchDone(session, startedTurn.turnId);
        session = await this.#sessions.setActiveTurnId(session.channelId, session.rootThreadTs, undefined);
        return {
          session,
          result
        };
      } catch (error) {
        const recovered = await this.#recoverTurnResult(session, startedTurn.turnId);

        if (recovered) {
          logger.warn("Recovered Codex turn result from thread snapshot after disconnect", {
            sessionKey: options.sessionKey,
            senderUserId: options.senderUserId,
            turnId: startedTurn.turnId,
            recoveredStatus: recovered.aborted ? "interrupted" : "completed"
          });
          session = await this.#inboundStore.markTurnBatchDone(session, startedTurn.turnId);
          session = await this.#sessions.setActiveTurnId(session.channelId, session.rootThreadTs, undefined);
          return {
            session,
            result: recovered
          };
        }

        await this.#inboundStore.resetTurnBatchToPending(session, startedTurn.turnId);
        session = await this.#sessions.setActiveTurnId(session.channelId, session.rootThreadTs, undefined);

        if (attempt === 1 || !this.#agent.isRecoverableError(error)) {
          throw error;
        }

        logger.warn("Codex turn lost during app-server disconnect; retrying once", {
          sessionKey: options.sessionKey,
          senderUserId: options.senderUserId,
          error: error instanceof Error ? error.message : String(error)
        });
        session = await this.#ensureCodexThreadInternal(session);
      }
    }

    throw new Error("Codex turn retry exhausted unexpectedly");
  }

  async readTurnSnapshot(
    session: SlackSessionRecord,
    turnId: string,
    options?: {
      readonly syncActiveTurn?: boolean | undefined;
      readonly treatMissingAsStale?: boolean | undefined;
    }
  ) {
    return await this.#agent.readTurnResult(session, turnId, options);
  }

  async ensureCodexThread(session: SlackSessionRecord): Promise<SlackSessionRecord> {
    return await this.#ensureCodexThreadInternal(session);
  }

  async interrupt(session: SlackSessionRecord): Promise<void> {
    await this.#agent.interrupt(session);
  }

  async #ensureCodexThreadInternal(session: SlackSessionRecord): Promise<SlackSessionRecord> {
    if (session.agentThreadId) {
      await this.#agent.ensureThread(session);
      return session;
    }

    const agentThreadId = await this.#agent.ensureThread(session);
    return await this.#sessions.setAgentThreadId(session.channelId, session.rootThreadTs, agentThreadId);
  }

  async #buildImageInputItems(message: SlackInputMessage): Promise<readonly AgentInputItem[]> {
    const images = [
      ...(message.images ?? []),
      ...((message.batchMessages ?? []).flatMap((entry) => entry.images ?? []))
    ];
    if (images.length === 0) {
      return [];
    }

    const downloaded = await Promise.allSettled(
      images.map(async (image) => ({
        type: "image" as const,
        url: await this.#slackApi.downloadImageAsDataUrl(image),
        fileId: image.fileId
      }))
    );

    return downloaded.flatMap((result) => {
      if (result.status === "fulfilled") {
        return [
          {
            type: "image" as const,
            url: result.value.url
          }
        ];
      }

      logger.warn("Failed to download Slack image attachment for Codex input", {
        source: message.source,
        channelId: message.channelId,
        rootThreadTs: message.rootThreadTs,
        messageTs: message.messageTs,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason)
      });
      return [];
    });
  }

  async #recoverTurnResult(
    session: SlackSessionRecord,
    turnId: string
  ): Promise<AgentTurnResult | null> {
    try {
      const snapshot = await this.#agent.readTurnResult(session, turnId, {
        syncActiveTurn: true
      });

      if (!snapshot) {
        return null;
      }

      if (snapshot.status === "completed") {
        return {
          threadId: session.agentThreadId ?? "",
          turnId,
          finalMessage: snapshot.finalMessage,
          aborted: false
        };
      }

      if (snapshot.status === "interrupted") {
        return {
          threadId: session.agentThreadId ?? "",
          turnId,
          finalMessage: snapshot.finalMessage,
          aborted: true
        };
      }

      if (snapshot.status === "failed") {
        throw new Error(snapshot.errorMessage ?? "Codex turn failed");
      }

      return null;
    } catch (error) {
      logger.warn("Failed to recover Codex turn result from thread snapshot", {
        sessionKey: session.key,
        turnId,
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }
}

function createTextInputItem(text: string): AgentInputItem {
  return {
    type: "text",
    text
  };
}
