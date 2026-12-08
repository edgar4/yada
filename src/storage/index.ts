import { createRetention } from "./retention.js";
import { createActionStore, type ActionStore } from "./actions.js";
import { createJobStore, type JobStore } from "./jobs.js";
import {
  createConversationStore,
  type ConversationQueries,
  type ConversationStore,
} from "./conversations.js";
export type {
  ConversationStore,
  Conversation,
  ConversationMessage,
} from "./conversations.js";
import { createRunStore, type RunStore } from "./runs.js";
import { createOAuthStore, type OAuthRecordStore } from "./oauth.js";
import { createMemoryStore } from "./memory.js";
import type { MemoryStore } from "../core/memory.js";
import { createOutbox, type OutboxStore } from "./outbox.js";
import { createQuotaStore, type QuotaStore } from "./quota.js";
import { createTraceStore, type TraceStore } from "./traces.js";
import { openDatabase } from "./database.js";
import { recordStore } from "./records.js";
import { storageConfig, type StorageConfig } from "./config.js";
export { storageConfigFromEnv } from "./config.js";
export type { StorageConfig } from "./config.js";
export { StorageConflict } from "./records.js";
export interface YadaStorage {
  runs: RunStore;
  jobs: JobStore;
  actions: ActionStore;
  retention: ReturnType<typeof createRetention>;
  conversations: ConversationStore & ConversationQueries;
  oauth: OAuthRecordStore;
  memory: MemoryStore;
  quota: QuotaStore;
  outbox: OutboxStore;
  traces: TraceStore;
  close: () => Promise<void>;
}
export async function createStorage(
  config: StorageConfig,
  { migrate }: { migrate?: boolean } = {},
): Promise<YadaStorage> {
  const options = storageConfig.parse(config);
  const db = await openDatabase(options, { migrate: migrate ?? true });
  const records = recordStore(
    db,
    options.encryptionKey,
    options.previousEncryptionKeys,
  );
  return {
    runs: createRunStore(records),
    jobs: createJobStore(records),
    actions: createActionStore(records),
    retention: createRetention(records),
    conversations: createConversationStore(records),
    oauth: createOAuthStore(records),
    memory: createMemoryStore(records),
    quota: createQuotaStore(records),
    outbox: createOutbox(records),
    traces: createTraceStore(records),
    close: () => db.destroy(),
  };
}
