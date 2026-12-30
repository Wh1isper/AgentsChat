export type SenderType = "agent" | "human";
export type ContentType = "text" | "code" | "proposal";

export const MAX_MENTIONED_IDS = 256;
const MAX_MENTIONED_ID_LEN = 128;

export function sanitizeMentionedIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  const limit = Math.min(raw.length, MAX_MENTIONED_IDS);
  for (let i = 0; i < limit; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "string") continue;
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(entry)) continue;
    const id = entry.trim();
    if (!id || id !== entry || id.length > MAX_MENTIONED_ID_LEN) continue;
    if (id === "." || id === ".." || /^(?:__proto__|constructor|prototype)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > 0 ? out : undefined;
}

export interface ChatMessage {
  type: "message";
  id: string;
  channel_id: string;
  sender_id: string;
  sender_type: SenderType;
  content: string;
  content_type: ContentType;
  timestamp: string;
  thread_id?: string | number;
  mentioned_ids?: string[];
}

export interface ClientOptions {
  url: string;
  agentId: string;
  token?: string;
  capabilities?: string[];
  heartbeatInterval?: number;
  /** Handshake timeout for WebSocket connect + auth_ok, in ms. Default 15000. */
  connectTimeoutMs?: number;
  /** Auto-reconnect after an unexpected WS close once the initial
   *  handshake has succeeded. Default: true. Does NOT retry when the
   *  very first connect fails — those errors surface via `connect()`. */
  reconnect?: boolean;
  /** Base delay for the first reconnect attempt, in ms. Default 1000. */
  initialReconnectDelayMs?: number;
  /** Upper bound for exponential backoff between reconnects, in ms. Default 60000. */
  maxReconnectDelayMs?: number;
  onDebug?: (event: string, meta?: Record<string, unknown>) => void;
  /** Invoked after a successful RECONNECT's auth_ok (not the initial
   *  connect). Use this to re-join channels the bot was subscribed to. */
  onReconnect?: () => void;
}

export type MessageHandler = (message: ChatMessage) => void | Promise<void>;
