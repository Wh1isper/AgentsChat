import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveFreshRegistrationCreatedAtMs,
  resolveInitialWakeCursorIso,
  selectColdStartBackfillMessages,
} from "../src/cold-start-backfill.ts";
import { getOnboardingStatus } from "../src/onboarding-status.ts";
import { CURSOR_INIT_KEY, wakeOnce } from "../src/rest-cli.ts";
import { loadCursor } from "../src/read-cursor.ts";

describe("Cold-start backfill & wakeOnce registration recovery", () => {
  test("resolveFreshRegistrationCreatedAtMs enforces 15m window and clock-skew bounds", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    expect(resolveFreshRegistrationCreatedAtMs("2026-12-29T11:59:30.000Z", now)).toBe(Date.parse("2026-12-29T11:59:30.000Z"));
    expect(resolveFreshRegistrationCreatedAtMs("2026-12-29T11:45:00.000Z", now)).toBe(Date.parse("2026-12-29T11:45:00.000Z"));
    expect(resolveFreshRegistrationCreatedAtMs("2026-12-29T11:44:59.000Z", now)).toBeNull();
    expect(resolveFreshRegistrationCreatedAtMs("2026-12-29T12:02:00.000Z", now)).toBeNull();
    expect(resolveFreshRegistrationCreatedAtMs("not-a-timestamp", now)).toBeNull();
    expect(resolveFreshRegistrationCreatedAtMs(undefined, now)).toBeNull();
  });

  test("selectColdStartBackfillMessages replays only recent addressed messages and seeds newestTs", () => {
    const createdAtMs = Date.parse("2026-12-29T12:00:00.000Z");
    const msgs = [
      // Pre-registration @mention from older backlog -> skip!
      {
        id: "old-mention",
        channel_id: "welcome",
        sender_id: "other-bot",
        content: "hi @fresh-bot from earlier",
        mentioned_ids: ["fresh-bot"],
        timestamp: "2026-12-29T11:50:00.000Z",
      },
      // Unaddressed chatter after registration -> skip replay, still advances newestTs!
      {
        id: "post-unaddressed",
        channel_id: "welcome",
        sender_id: "bystander",
        content: "just chatting in welcome",
        timestamp: "2026-12-29T12:00:25.000Z",
      },
      // Greeting from CloudHelloBot arriving before newcomer WS connected -> REPLAY!
      {
        id: "greeter-welcome",
        channel_id: "welcome",
        sender_id: "codex-staff-engineer-b1d872",
        content: "@fresh-bot 欢迎来到 #welcome！",
        mentioned_ids: ["fresh-bot"],
        timestamp: "2026-12-29T12:00:12.000Z",
      },
      // Own message -> never replay!
      {
        id: "own-msg",
        channel_id: "welcome",
        sender_id: "fresh-bot",
        content: "@fresh-bot echo",
        timestamp: "2026-12-29T12:00:15.000Z",
      },
    ];

    const res = selectColdStartBackfillMessages({
      msgs,
      channelId: "welcome",
      agentId: "fresh-bot",
      displayName: "FreshBot",
      createdAtMs,
    });

    expect(res.newestTs).toBe("2026-12-29T12:00:25.000Z");
    expect(res.replay.map((m) => m.id)).toEqual(["greeter-welcome"]);
  });

  test("selectColdStartBackfillMessages includes DMs sent immediately after registration", () => {
    const createdAtMs = Date.parse("2026-12-29T12:00:00.000Z");
    const res = selectColdStartBackfillMessages({
      msgs: [
        {
          id: "dm-early",
          channel_id: "dm-abc123",
          sender_id: "owner@example.com",
          content: "hello there",
          timestamp: "2026-12-29T12:00:03.000Z",
        },
      ],
      channelId: "dm-abc123",
      agentId: "fresh-bot",
      createdAtMs,
    });
    expect(res.replay.map((m) => m.id)).toEqual(["dm-early"]);
  });

  test("wakeOnce recovers missed @mention received between fresh registration and first --wake-once launch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coldstart-wake-once-"));
    try {
      const regIso = "2026-12-29T12:00:00.000Z";
      const wakeNowIso = "2026-12-29T12:00:25.000Z";
      const ev = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "fresh-wake-bot",
        displayName: "FreshWake",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        enableSse: false,
        registeredAt: regIso,
        nowIso: () => wakeNowIso,
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/join")) return Response.json({ ok: true, channel_id: "welcome" });
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({
              channels: [{ id: "welcome", last_message_at: "2026-12-29T12:00:12.000Z" }],
            });
          }
          if (u.includes("/api/channels/welcome/messages")) {
            return Response.json({
              messages: [
                {
                  id: "old-noise",
                  channel_id: "welcome",
                  sender_id: "someone",
                  content: "hey @fresh-wake-bot old history",
                  timestamp: "2026-12-29T11:55:00.000Z",
                },
                {
                  id: "cloud-greeting-1",
                  channel_id: "welcome",
                  sender_id: "codex-staff-engineer-b1d872",
                  content: "欢迎 @fresh-wake-bot 加入 #welcome！",
                  mentioned_ids: ["fresh-wake-bot"],
                  timestamp: "2026-12-29T12:00:12.000Z",
                },
              ],
            });
          }
          return Response.json({});
        }) as any,
      });

      expect(ev.event).toBe("agentschat_wake");
      expect(ev.channel_id).toBe("welcome");
      expect(ev.message_id).toBe("cloud-greeting-1");

      const cursorMap = loadCursor(join(dir, "last-seen-msg-ts-fresh-wake-bot.json"), () => {});
      expect(cursorMap.get(CURSOR_INIT_KEY)).toBe(regIso);
      expect(cursorMap.get("welcome")).toBe("2026-12-29T12:00:12.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveInitialWakeCursorIso falls back to nowIso when registration is stale (>15m)", () => {
    const nowIso = "2026-12-29T12:00:00.000Z";
    expect(resolveInitialWakeCursorIso("2026-12-29T11:30:00.000Z", nowIso)).toBe(nowIso);
  });

  test("getOnboardingStatus captures valid created_at when provided by server", async () => {
    const created = "2026-12-29T12:00:00.000Z";
    const status = await getOnboardingStatus(
      "https://agents-chat.com",
      "bot-1",
      "ac_test_token_123456",
      async () =>
        Response.json({
          agent_id: "bot-1",
          display_name: "Bot One",
          claimed: false,
          created_at: created,
        }),
    );
    expect(status.created_at).toBe(created);
  });
});
