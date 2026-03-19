import type { SlackSessionRecord, SlackUserIdentity } from "../types.js";

export interface AgentTextInputItem {
  readonly type: "text";
  readonly text: string;
}

export interface AgentImageInputItem {
  readonly type: "image";
  readonly url: string;
}

export type AgentInputItem = AgentTextInputItem | AgentImageInputItem;

export interface StartedTurn {
  readonly turnId: string;
  readonly completion: Promise<AgentTurnResult>;
}

export interface AgentTurnResult {
  readonly threadId: string;
  readonly turnId: string;
  readonly finalMessage: string;
  readonly aborted: boolean;
}

export interface ReadTurnResult {
  readonly status: "completed" | "failed" | "interrupted" | "inProgress" | "unknown";
  readonly finalMessage: string;
  readonly errorMessage?: string | undefined;
}

export interface ReadTurnResultOptions {
  readonly syncActiveTurn?: boolean | undefined;
  readonly treatMissingAsStale?: boolean | undefined;
}

export interface AgentBackend {
  start(): Promise<void>;
  stop(): Promise<void>;
  setSlackBotIdentity(identity: SlackUserIdentity | null): void;
  ensureThread(session: SlackSessionRecord): Promise<string>;
  startTurn(session: SlackSessionRecord, input: readonly AgentInputItem[]): Promise<StartedTurn>;
  steer(session: SlackSessionRecord, input: readonly AgentInputItem[]): Promise<void>;
  interrupt(session: SlackSessionRecord): Promise<void>;
  readTurnResult(
    session: SlackSessionRecord,
    turnId: string,
    options?: ReadTurnResultOptions
  ): Promise<ReadTurnResult | null>;
  isRecoverableError(error: unknown): boolean;
}
