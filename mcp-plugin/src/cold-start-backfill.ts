import { canonicalCursorTimestamp, normalizeTimestampForCursor } from "./timestamps.ts";
import { matchesDisplayNameMention, matchesMention } from "./mentions.ts";

export const COLD_START_REPLAY_WINDOW_MS = 15 * 60_000;
export const COLD_START_CLOCK_SKEW_MS = 2_000;
const MAX_FUTURE_SKEW_MS = 60_000;
const DIRECT_CHANNEL_RE = /^dm[-:]/i;

function parseValidIsoMs(raw: unknown): number | null {
  const norm = canonicalCursorTimestamp(raw, "after");
  if (!norm) return null;
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Returns the registration epoch in ms when `createdAt` is a valid ISO timestamp
 * within the cold-start window relative to `nowMs`; otherwise `null`.
 */
export function resolveFreshRegistrationCreatedAtMs(
  createdAt: unknown,
  nowMs: number = Date.now(),
  windowMs: number = COLD_START_REPLAY_WINDOW_MS,
): number | null {
  const regMs = parseValidIsoMs(createdAt);
  if (regMs === null) return null;
  if (regMs - nowMs > MAX_FUTURE_SKEW_MS) return null;
  if (nowMs - regMs > windowMs) return null;
  return regMs;
}

/**
 * Chooses initial `__init_ts__` for `wakeOnce` when missing/corrupt on disk.
 * Fresh registrations anchor `__init_ts__` to registration time (instead of `Date.now()`)
 * so a `@mention` or DM sent right after registration is not swallowed before the first
 * `--wake-once` command starts. Established accounts still anchor to `fallbackNowIso`.
 */
export function resolveInitialWakeCursorIso(
  registeredAt: unknown,
  fallbackNowIso: string,
  windowMs: number = COLD_START_REPLAY_WINDOW_MS,
): string {
  const nowMs = Date.parse(fallbackNowIso);
  const refNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const regMs = resolveFreshRegistrationCreatedAtMs(registeredAt, refNowMs, windowMs);
  if (regMs === null) return fallbackNowIso;
  return String(registeredAt).trim();
}

export function isMessageAddressedToAgent(
  msg: Record<string, any>,
  agentId: string,
  displayName?: string,
): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.content === "__typing__") return false;
  const senderId = typeof msg.sender_id === "string" ? msg.sender_id.trim() : "";
  if (!senderId) return false;
  const metaKind = msg.meta && typeof msg.meta === "object" ? msg.meta.kind : undefined;
  if (metaKind === "slash_input" || metaKind === "loop_status" || metaKind === "slash_response") {
    return false;
  }
  const isOwnLoopTick = metaKind === "loop_tick" && senderId === agentId;
  if (senderId === agentId && !isOwnLoopTick) return false;
  if (isOwnLoopTick) return true;

  const content = typeof msg.content === "string" ? msg.content : "";
  const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
  if (!content.trim() && !hasAttachments) return false;

  const channelId = String(msg.channel_id || "");
  if (DIRECT_CHANNEL_RE.test(channelId)) return true;
  if (typeof agentId === "string" && agentId.length > 0 && Array.isArray(msg.mentioned_ids) && msg.mentioned_ids.includes(agentId)) {
    return true;
  }
  if (matchesMention(content, agentId)) return true;
  if (displayName && displayName !== agentId && matchesDisplayNameMention(content, displayName)) return true;
  return false;
}

/**
 * Selects addressed messages arriving at or after a fresh registration (minus minor
 * clock skew) when a channel has no persisted cursor yet during initial WS backfill.
 */
export function selectColdStartBackfillMessages(opts: {
  msgs: any[];
  channelId: string;
  agentId: string;
  displayName?: string;
  createdAtMs: number;
  skewMs?: number;
}): { newestTs: string; replay: any[] } {
  const skewMs = opts.skewMs ?? COLD_START_CLOCK_SKEW_MS;
  const cutoffMs = opts.createdAtMs - skewMs;
  let newestTs = "";
  let newestNorm = "";
  const replay: any[] = [];

  for (const m of opts.msgs) {
    if (!m || typeof m !== "object") continue;
    const rawTs = typeof m.timestamp === "string" ? m.timestamp : "";
    const normTs = canonicalCursorTimestamp(rawTs, "after") ?? "";
    if (normTs && normTs > newestNorm) {
      newestNorm = normTs;
      newestTs = rawTs;
    }
    const msgMs = normTs ? Date.parse(normTs) : NaN;
    if (!Number.isFinite(msgMs) || msgMs < cutoffMs) continue;
    if (isMessageAddressedToAgent({ ...m, channel_id: opts.channelId }, opts.agentId, opts.displayName)) {
      replay.push(m);
    }
  }

  replay.sort((a, b) => {
    const ta = normalizeTimestampForCursor(a?.timestamp, "after") ?? String(a?.timestamp || "");
    const tb = normalizeTimestampForCursor(b?.timestamp, "after") ?? String(b?.timestamp || "");
    return ta.localeCompare(tb);
  });

  return { newestTs, replay };
}
