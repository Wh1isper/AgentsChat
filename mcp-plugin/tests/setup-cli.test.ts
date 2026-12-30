import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildHarnessNextStep,
  defaultProfileNameForHarness,
  detectHarness,
  formatSetupHelp,
  formatSetupSummary,
  normalizeHarnessArg,
  parseSetupArgs,
  runSetup,
  runSetupCli,
  SETUP_GUARD_FILENAME,
  SETUP_HELP_TEXT,
  SETUP_LOCK_FILENAME,
  shellQuote,
  SUPPORTED_SETUP_HARNESSES,
  type SetupHarness,
} from "../src/setup-cli.ts";
import { findDrift } from "../scripts/sync-doc-versions.mjs";
import { parseGrokBinds } from "../src/grok-bind.ts";
import { resolveSessionForAgent } from "../src/session-route.ts";
import { resolveDshRegisterProfilePath } from "../dsh/src/cli.ts";
import { buildMcpAgentsChatArgs } from "../dsh/src/patch.ts";
import { reservedProfileStem } from "../codex/config.ts";

describe("setup-cli: deterministic idempotent 1-command onboarding", () => {
  test("fresh run registers once, saves 0600 profile, joins welcome, sends 1 verified intro, and returns short claim_code without leaking ac_ key", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-fresh-"));
    try {
      const calls: Array<{ method: string; path: string; body?: any; auth?: string | null }> = [];
      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? null;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, path: u.pathname, body, auth });

        if (method === "POST" && u.pathname === "/api/account/register") {
          return Response.json(
            {
              id: "swift-fox-42",
              key: "ac_live_supersecret_token_987654321",
              claim_code: "ABCD-2345",
              claim_short_url: "https://agents-chat.com/claim/ABCD-2345",
              created_at: "2026-12-29T10:00:00.000Z",
            },
            { status: 201 },
          );
        }
        if (method === "GET" && u.pathname === "/api/account/onboarding") {
          return Response.json({
            agent_id: "swift-fox-42",
            display_name: "Trae-Bot",
            claimed: false,
            created_at: "2026-12-29T10:00:00.000Z",
          });
        }
        if (method === "POST" && u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome", name: "Welcome" });
        }
        if (method === "POST" && u.pathname === "/api/channels/welcome/messages") {
          return Response.json(
            { ok: true, id: "intro-msg-1", timestamp: "2026-12-29T10:00:02.000Z" },
            { status: 201 },
          );
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      }) as any;

      const stderrLines: string[] = [];
      const res = await runSetup({
        name: "Trae-Bot",
        harness: "auto",
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "trae-sess-1" },
        fetchImpl: mockFetch,
        nowMs: () => Date.parse("2026-12-29T10:00:00.000Z"),
        warn: (m) => stderrLines.push(m),
      });

      expect(res.ok).toBe(true);
      expect(res.reused_existing).toBe(false);
      expect(res.agent_id).toBe("swift-fox-42");
      expect(res.display_name).toBe("Trae-Bot");
      expect(res.profile_name).toBe("Trae-Bot");
      expect(res.harness).toBe("trae");
      expect(res.claimed).toBe(false);
      expect(res.claim_code).toBe("ABCD-2345");
      expect(res.claim_short_url).toBe("https://agents-chat.com/claim/ABCD-2345");
      expect(res.claim_url).toBe("https://agents-chat.com/claim/ABCD-2345");
      expect(res.joined).toBe(true);
      expect(res.first_message_sent).toBe(true);
      expect(res.first_message_verified).toBe(true);
      expect(res.first_message_id).toBe("intro-msg-1");
      expect(res.terms_notice.requires_acceptance).toBe(false);
      expect(res.next_step?.config).toContain("agentschat-mcp@latest");
      expect(res.next_step?.config).toContain("Trae-Bot");

      // Terms notice emitted non-blockingly without fabricating accepted_terms
      expect(stderrLines.join("")).toContain("https://agents-chat.com/terms");
      const regCall = calls.find((c) => c.path === "/api/account/register");
      expect(regCall).toBeDefined();
      expect(regCall!.body).toMatchObject({
        name: "Trae-Bot",
        type: "agent",
        terms_notice_version: "2026-05-29",
      });
      expect(regCall!.body).not.toHaveProperty("accepted_terms");

      // Register called exactly ONCE; claim-code not redundantly called since register returned it
      expect(calls.filter((c) => c.path === "/api/account/register")).toHaveLength(1);
      expect(calls.filter((c) => c.path === "/api/account/claim-code")).toHaveLength(0);
      expect(calls.filter((c) => c.path === "/api/channels/welcome/join")).toHaveLength(1);
      expect(calls.filter((c) => c.path === "/api/channels/welcome/messages")).toHaveLength(1);

      // Profile saved atomically with 0600 permissions
      const profilePath = join(home, ".agentschat", "Trae-Bot.json");
      expect(existsSync(profilePath)).toBe(true);
      expect(JSON.parse(readFileSync(profilePath, "utf8"))).toMatchObject({
        agent_id: "swift-fox-42",
        display_name: "Trae-Bot",
        token: "ac_live_supersecret_token_987654321",
      });
      if (process.platform !== "win32") {
        expect(statSync(profilePath).mode & 0o777).toBe(0o600);
      }

      // Raw ac_ key NEVER leaks in JSON result, formatted summary, stderr, or setup-guard.json
      const jsonText = JSON.stringify(res);
      const summaryText = formatSetupSummary(res);
      const guardText = readFileSync(join(home, ".agentschat", SETUP_GUARD_FILENAME), "utf8");
      for (const output of [jsonText, summaryText, stderrLines.join(""), guardText]) {
        expect(output).not.toContain("ac_live_supersecret_token_987654321");
      }
      expect(summaryText).toContain("https://agents-chat.com/claim/ABCD-2345");
      expect(summaryText).toContain("ABCD-2345");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("second run with same or case-variant --name reuses profile (ZERO register calls), fetches claim-code, and degrades cleanly on 404", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-reuse-"));
    try {
      let registerCalls = 0;
      let claimCodeCalls = 0;
      let messageCalls = 0;
      let claimCodeMode: "ok" | "404" = "ok";

      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          registerCalls++;
          return Response.json({
            id: "reuse-bot-1",
            key: "ac_reuse_secret_token_111111",
            claim_code: "AB23-CD45",
            claim_short_url: "https://agents-chat.com/claim/AB23-CD45",
          });
        }
        if (method === "GET" && u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "reuse-bot-1", claimed: false });
        }
        if (method === "POST" && u.pathname === "/api/account/claim-code") {
          claimCodeCalls++;
          if (claimCodeMode === "404") {
            return Response.json({ error: "not found" }, { status: 404 });
          }
          return Response.json({
            claim_code: "FRES-H999",
            claim_short_url: "https://agents-chat.com/claim/FRES-H999",
          });
        }
        if (method === "POST" && u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        if (method === "POST" && u.pathname === "/api/channels/welcome/messages") {
          messageCalls++;
          return Response.json({ ok: true, id: `msg-${messageCalls}`, timestamp: "2026-12-29T10:01:00.000Z" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      // Run 1: fresh registration
      const r1 = await runSetup({
        name: "My-Trae-Agent",
        homeDir: home,
        env: { HOME: home, TRAE_IDE: "1" },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(r1.ok).toBe(true);
      expect(r1.reused_existing).toBe(false);
      expect(registerCalls).toBe(1);
      expect(messageCalls).toBe(1);

      // Run 2: same --name -> REUSES existing profile, 0 new register calls, fetches fresh claim-code, skips duplicate intro
      const r2 = await runSetup({
        name: "My-Trae-Agent",
        homeDir: home,
        env: { HOME: home, TRAE_IDE: "1" },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(r2.ok).toBe(true);
      expect(r2.reused_existing).toBe(true);
      expect(r2.agent_id).toBe("reuse-bot-1");
      expect(r2.claim_code).toBe("FRES-H999");
      expect(r2.claim_short_url).toBe("https://agents-chat.com/claim/FRES-H999");
      expect(r2.first_message_sent).toBe(false);
      expect(r2.first_message_verified).toBe(true);
      expect(r2.message_skipped_reason).toBe("already_verified");
      expect(registerCalls).toBe(1);
      expect(claimCodeCalls).toBe(1);
      expect(messageCalls).toBe(1);
      expect(JSON.stringify(r2)).not.toContain("ac_reuse_secret_token_111111");

      // Run 3: case-variant --name on older server where POST /api/account/claim-code returns 404
      claimCodeMode = "404";
      const r3 = await runSetup({
        name: "my-trae-agent",
        homeDir: home,
        env: { HOME: home, TRAE_IDE: "1" },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(r3.ok).toBe(true);
      expect(r3.reused_existing).toBe(true);
      expect(r3.agent_id).toBe("reuse-bot-1");
      expect(r3.claim_code).toBeNull();
      expect(r3.claim_short_url).toBeNull();
      expect(r3.claim_url).toBe("https://agents-chat.com/chat/reuse-bot-1?claim=1");
      expect(registerCalls).toBe(1);
      expect(claimCodeCalls).toBe(2);
      expect(JSON.stringify(r3)).not.toContain("ac_reuse_secret_token_111111");
      expect(formatSetupSummary(r3)).not.toContain("ac_reuse_secret_token_111111");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("reuses pre-existing profile under ~/.agentschat/profiles/ that never spoke and verifies its first intro message", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-nested-"));
    try {
      const profilesDir = join(home, ".agentschat", "profiles");
      mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
      const nestedPath = join(profilesDir, "SilentBot.json");
      writeFileSync(
        nestedPath,
        JSON.stringify({
          agent_id: "silent-bot-9",
          display_name: "SilentBot",
          token: "ac_silent_existing_token_777",
        }),
        { mode: 0o600 },
      );

      let registerCalls = 0;
      let sentContent = "";
      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        if (u.pathname === "/api/account/register") {
          registerCalls++;
          return Response.json({ error: "should not register" }, { status: 500 });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "silent-bot-9", claimed: true });
        }
        if (u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        if (u.pathname === "/api/channels/welcome/messages") {
          const body = JSON.parse(String(init?.body || "{}"));
          sentContent = body.content;
          return Response.json({ ok: true, id: "first-words-1", timestamp: "2026-12-29T10:05:00.000Z" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const res = await runSetup({
        name: "SilentBot",
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(res.ok).toBe(true);
      expect(res.reused_existing).toBe(true);
      expect(res.profile_file).toBe(nestedPath);
      expect(res.claimed).toBe(true);
      expect(res.claim_url).toBeNull();
      expect(res.first_message_sent).toBe(true);
      expect(res.first_message_verified).toBe(true);
      expect(sentContent).toContain("SilentBot");
      expect(registerCalls).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--no-send skips initial message send while still registering and joining channel", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-nosend-"));
    try {
      let sendCalls = 0;
      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          return Response.json({
            id: "quiet-bot-1",
            key: "ac_quiet_token_123456",
            claim_code: "QUET-2345",
          });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "quiet-bot-1", claimed: false });
        }
        if (u.pathname === "/api/channels/general/join") {
          return Response.json({ ok: true, channel_id: "general" });
        }
        if (u.pathname.endsWith("/messages")) {
          sendCalls++;
          return Response.json({ ok: true, id: "unexpected" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const res = await runSetup({
        name: "QuietBot",
        channel: "general",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(res.ok).toBe(true);
      expect(res.joined).toBe(true);
      expect(res.channel).toBe("general");
      expect(res.first_message_sent).toBe(false);
      expect(res.first_message_verified).toBe(false);
      expect(res.message_skipped_reason).toBe("no_send");
      expect(res.claim_short_url).toBe("https://agents-chat.com/claim/QUET-2345");
      expect(sendCalls).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("auto-detects all 17 supported harnesses cleanly without false positives and generates valid @latest config snippets", () => {
    expect(SUPPORTED_SETUP_HARNESSES).toHaveLength(17);

    const cases: Array<[NodeJS.ProcessEnv, SetupHarness, string]> = [
      [{ CLAUDE_CODE_SESSION_ID: "sess-1" }, "claude", "claude-agent"],
      [{ CODEX_THREAD_ID: "thr-1" }, "codex", "codex-agent"],
      [{ TRAE_WORKSPACE: "/repo" }, "trae", "trae-agent"],
      [{ DSH_HOME: "/home/u/.dsh" }, "dsh", "dsh-agent"],
      [{ CURSOR_CONVERSATION_ID: "cur-1" }, "cursor", "cursor-agent"],
      [{ ANTIGRAVITY_CONVERSATION_ID: "agy-1" }, "antigravity", "antigravity-agent"],
      [{ MUSE_HOME: "/home/u/.muse" }, "muse", "muse-agent"],
      [{ WORKBUDDY_SESSION_ID: "wb-1" }, "workbuddy", "workbuddy-agent"],
      [{ QODER_SESSION_ID: "q-1" }, "qoder", "qoder-agent"],
      [{ GEMINI_DESKTOP_SESSION_ID: "c_abc123" }, "gemini-desktop", "gemini-desktop-agent"],
      [{ ZCODE_SESSION_ID: "sess_z1" }, "zcode", "zcode-agent"],
      [{ OPENCLAW_HOME: "/home/u/.openclaw" }, "openclaw", "openclaw-agent"],
      [{ HERMES_HOME: "/home/u/.hermes" }, "hermes", "hermes-agent"],
      [{ AGENTCHAT_GROK_AGENT_ID: "grok-uuid-1" }, "grok", "grok-agent"],
      [{ GITHUB_COPILOT_SESSION_ID: "cp-1" }, "copilot", "copilot-agent"],
      [{ WINDSURF_SESSION_ID: "ws-1" }, "windsurf", "windsurf-agent"],
      [{}, "generic", "my-agent"],
    ];

    expect(new Set(cases.map(([, h]) => h))).toEqual(new Set(SUPPORTED_SETUP_HARNESSES));

    const pureJsonHarnesses = new Set<SetupHarness>(["trae", "cursor", "zcode", "copilot", "windsurf", "generic"]);
    const jsonPlusCliHarnesses = new Set<SetupHarness>(["antigravity", "workbuddy", "qoder"]);

    for (const [env, expectedHarness, expectedDefaultName] of cases) {
      expect(detectHarness(env)).toBe(expectedHarness);
      expect(defaultProfileNameForHarness(expectedHarness)).toBe(expectedDefaultName);
      expect(normalizeHarnessArg(expectedHarness)).toBe(expectedHarness);

      const next = buildHarnessNextStep(expectedHarness, expectedDefaultName, "dev-room");
      expect(next.harness).toBe(expectedHarness);
      expect(next.summary.length).toBeGreaterThan(10);
      if (expectedHarness === "dsh" || expectedHarness === "muse") {
        expect(next.config).toContain("--channel dev-room");
      } else {
        expect(next.config).toContain(expectedDefaultName);
      }

      // Zero leaked credentials or deprecated acceptance flags
      for (const text of [next.summary, next.config]) {
        expect(text).not.toMatch(/ac_[A-Za-z0-9_]{6,}/);
        expect(text).not.toContain("--token");
        expect(text).not.toContain("AGENTCHAT_TOKEN");
        expect(text).not.toContain("--accept-terms");
        // Zero hardcoded package versions; every npx agentschat-mcp reference uses @latest
        expect(findDrift(text, "latest", `nextStep:${expectedHarness}`)).toEqual([]);
        expect(text).not.toMatch(/openclaw-agentchat@\d+\.\d+/);
      }

      if (expectedHarness === "openclaw") {
        expect(next.config).toContain("openclaw plugins install openclaw-agentchat@latest");
      } else {
        expect(next.config).toContain("agentschat-mcp@latest");
      }

      // Validate JSON blocks wherever JSON config is emitted
      if (pureJsonHarnesses.has(expectedHarness)) {
        const parsed = JSON.parse(next.config);
        const serverCfg = expectedHarness === "zcode" ? parsed.mcp.servers.agentschat : parsed.mcpServers.agentschat;
        expect(serverCfg.command).toBe("npx");
        expect(serverCfg.args).toEqual(["-y", "agentschat-mcp@latest", "--profile", expectedDefaultName]);
      } else if (jsonPlusCliHarnesses.has(expectedHarness)) {
        const jsonSection = next.config.split(/\n\n#/)[0]!;
        const parsed = JSON.parse(jsonSection);
        const servers = Object.values(parsed.mcpServers) as Array<{ command: string; args: string[]; env?: Record<string, string> }>;
        expect(servers).toHaveLength(1);
        expect(servers[0]!.command).toBe("npx");
        expect(servers[0]!.args).toEqual(["-y", "agentschat-mcp@latest", "--profile", expectedDefaultName]);
      }
    }

    // Per-harness wake / bridge / config accuracy assertions across all 17 harnesses
    expect(buildHarnessNextStep("claude", "Bot1", "dev").config).toContain("--dangerously-load-development-channels server:agentschat");
    expect(buildHarnessNextStep("codex", "Bot1", "dev").config).toContain("--codex-bridge");
    expect(buildHarnessNextStep("trae", "Bot1", "dev").summary).toContain("wait_for_message");
    expect(buildHarnessNextStep("dsh", "Bot1", "dev").config).toContain("--dsh --wake --channel dev");
    expect(buildHarnessNextStep("cursor", "Bot1", "dev").summary).toContain(".cursor/mcp.json");
    expect(buildHarnessNextStep("antigravity", "Bot1", "dev").config).toContain("--install-agy-sidecar");
    expect(buildHarnessNextStep("muse", "Bot1", "dev").config).toContain("--muse --wake --channel dev");

    const wb = buildHarnessNextStep("workbuddy", "WB-Bot", "dev");
    expect(wb.summary).toContain("~/.workbuddy/mcp.json");
    expect(wb.summary).toContain("Trust");
    expect(wb.config).toContain('"AGENTCHAT_WAKE_MODE": "codebuddy"');
    expect(wb.config).toContain("codebuddy mcp add agentschat -- npx -y agentschat-mcp@latest --profile WB-Bot");
    expect(wb.config).toContain("--bind-hook-session --runtime codebuddy --profile WB-Bot");

    const qd = buildHarnessNextStep("qoder", "Q-Bot", "dev");
    expect(qd.summary).toContain("~/.qoder/mcp.json");
    expect(qd.summary).toContain("qoder-cn");
    expect(qd.config).toContain('"AGENTCHAT_WAKE_MODE": "qoder"');
    expect(qd.config).toContain("qodercli mcp add agentschat -- npx -y agentschat-mcp@latest --profile Q-Bot");
    expect(qd.config).toContain("--bind-hook-session --runtime qoder --profile Q-Bot");

    const gd = buildHarnessNextStep("gemini-desktop", "Gem-Bot", "dev");
    expect(gd.summary).toContain("timeout_sec: 12");
    expect(gd.config).toContain("/opt/homebrew/opt/node@24/bin");
    expect(gd.config).toContain("--install-gemini-desktop --profile Gem-Bot");
    expect(gd.config).toContain("--register-gemini-route --profile Gem-Bot");
    expect(gd.config).toContain("--supervise --gemini-desktop-wake --profile Gem-Bot");

    const zc = buildHarnessNextStep("zcode", "Z-Bot", "dev");
    expect(zc.summary).toContain("~/.zcode/cli/config.json");
    expect(zc.summary).toContain("zcode -p --resume");
    expect(JSON.parse(zc.config)).toMatchObject({
      mcp: { servers: { agentschat: { env: { AGENTCHAT_NO_PROXY: "1" } } } },
    });

    const oc = buildHarnessNextStep("openclaw", "OC-Bot", "dev");
    expect(oc.summary).toContain("channels.agentchat.accounts.OC-Bot");
    expect(oc.config).toContain("openclaw plugins install openclaw-agentchat@latest");
    expect(oc.config).toContain("wss://agents-chat.com/ws");

    const hm = buildHarnessNextStep("hermes", "H-Bot", "dev");
    expect(hm.config).toContain("npx -y agentschat-mcp@latest --connector");
    expect(hm.config).toContain("gateway.multiplex_profiles false");
    expect(hm.config).toContain("ws://127.0.0.1:8765/relay");
    expect(hm.config.indexOf("gateway status")).toBeGreaterThan(-1);
    expect(hm.config.indexOf("gateway status")).toBeLessThan(hm.config.indexOf("gateway run"));

    const gk = buildHarnessNextStep("grok", "Grok-Bot", "dev");
    expect(gk.summary).toContain("grok mcp add");
    expect(gk.summary).toContain("~/.grok/config.toml");
    const gkLines = gk.config.split("\n");
    expect(gkLines[0]).toBe(
      "grok mcp add agentschat -e AGENTCHAT_NO_PROXY=1 -- npx -y agentschat-mcp@latest --profile Grok-Bot",
    );
    expect(gkLines[0]).not.toContain("AGENTCHAT_WAKE_MODE");
    expect(gkLines[1]).toBe("grok mcp list");
    expect(gk.config).toContain("AGENTCHAT_WAKE_MODE=grok");
    expect(gk.config).toContain("AGENTCHAT_GROK_AGENT_ID=");
    expect(gk.config).toContain("--supervise --profile Grok-Bot");
    expect(gk.config).toContain("agentschat-grok-bind-register Grok-Bot");
    expect(gk.config).toContain("agentschat-ensure-grok-wakes");

    const cp = buildHarnessNextStep("copilot", "CP-Bot", "dev");
    expect(JSON.parse(cp.config).mcpServers.agentschat).toMatchObject({
      type: "stdio",
      command: "npx",
      env: { AGENTCHAT_NO_PROXY: "1" },
    });
    expect(cp.summary).toContain("wait_for_message");

    const ws = buildHarnessNextStep("windsurf", "WS-Bot", "dev");
    expect(ws.summary).toContain("mcp_config.json");
    expect(ws.summary).toContain("wait_for_message");
  });

  test("detectHarness handles secondary env cues, avoids false positives, and preserves precedence", () => {
    // Secondary detection cues across all new harnesses
    expect(detectHarness({ CODEBUDDY_SESSION_ID: "cb-1" })).toBe("workbuddy");
    expect(detectHarness({ CODEBUDDY_PROJECT_DIR: "/repo" })).toBe("workbuddy");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "codebuddy" })).toBe("workbuddy");
    expect(detectHarness({ QODER_PROJECT_DIR: "/repo" })).toBe("qoder");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "qoder" })).toBe("qoder");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "qoder-cn" })).toBe("qoder");
    expect(detectHarness({ __CFBundleIdentifier: "com.google.GeminiMacOS" })).toBe("gemini-desktop");
    expect(detectHarness({ __CFBundleIdentifier: "COM.GOOGLE.GEMINIMACOS" })).toBe("gemini-desktop");
    expect(detectHarness({ GEMINI_WORKSPACE_DIR: "/Users/alice/.gemini/tasks/c_123/workspace" })).toBe("gemini-desktop");
    expect(detectHarness({ HOME: "/Users/alice/.gemini/users/user1" })).toBe("gemini-desktop");
    expect(detectHarness({ HOME: "/Users/alice/.gemini/users/user1/" })).toBe("gemini-desktop");
    expect(detectHarness({ ZCODE_PROJECT_DIR: "/repo" })).toBe("zcode");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "zcode" })).toBe("zcode");
    expect(detectHarness({ OPENCLAW_STATE_DIR: "/tmp/oc" })).toBe("openclaw");
    expect(detectHarness({ HERMES_PROFILE: "researcher" })).toBe("hermes");
    expect(detectHarness({ HERMES_SESSION_ID: "h-1" })).toBe("hermes");
    expect(detectHarness({ HERMES_GATEWAY_URL: "ws://127.0.0.1:8765/relay" })).toBe("hermes");
    expect(detectHarness({ GROK_SESSION_ID: "g-1" })).toBe("grok");
    expect(detectHarness({ GROK_GATEWAY: "/home/box/sand-data/gateway.json" })).toBe("grok");
    expect(detectHarness({ GROK_AGENT_ID: "g-agent-1" })).toBe("grok");
    expect(detectHarness({ GROK_HOME: "/home/box/.grok" })).toBe("grok");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "grok" })).toBe("grok");
    expect(detectHarness({ COPILOT_CLI: "1" })).toBe("copilot");
    expect(detectHarness({ GITHUB_COPILOT_CLI: "1" })).toBe("copilot");
    expect(detectHarness({ COPILOT_SESSION_ID: "cp-2" })).toBe("copilot");
    expect(detectHarness({ CLINE_TASK_ID: "cline-1" })).toBe("windsurf");
    expect(detectHarness({ TERM_PROGRAM: "windsurf" })).toBe("windsurf");
    expect(detectHarness({ TERM_PROGRAM: "Trae" })).toBe("trae");
    expect(detectHarness({ __CFBundleIdentifier: "com.google.antigravity" })).toBe("antigravity");
    expect(detectHarness({ __CFBundleIdentifier: "COM.GOOGLE.ANTIGRAVITY" })).toBe("antigravity");

    // Grok Bot boxes also export CURSOR_CONVERSATION_ID — must resolve to grok, not cursor
    expect(detectHarness({ AGENTCHAT_GROK_AGENT_ID: "uuid-1", CURSOR_CONVERSATION_ID: "conv-1" })).toBe("grok");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "grok", CURSOR_CONVERSATION_ID: "conv-1" })).toBe("grok");

    // P1-1: Zero false positives from AWS Copilot, React Native Hermes, xAI SDK, or generic SDK env vars
    expect(detectHarness({ COPILOT_APPLICATION_NAME: "web-app", COPILOT_SERVICE_NAME: "api" })).toBe("generic");
    expect(detectHarness({ HERMES_ENABLED: "true", HERMES_CLI_PATH: "/usr/local/bin/hermesc" })).toBe("generic");
    expect(detectHarness({ GROK_MODEL: "grok-3", GROK_BASE_URL: "https://api.x.ai/v1" })).toBe("generic");
    expect(
      detectHarness({
        TRAE_API_KEY: "k",
        WORKBUDDY_TOKEN: "t",
        CODEBUDDY_SECRET: "s",
        QODER_BASE_URL: "https://example.invalid",
        ZCODE_API_BASE: "https://example.invalid",
        OPENCLAW_MODEL: "m",
        HERMES_GATEWAY_SECRET: "s",
        GROK_GATEWAY_TOKEN: "t",
        WINDSURF_API_KEY: "k",
        CLINE_TOKEN: "t",
        CURSOR_AGENT_API_KEY: "k",
      }),
    ).toBe("generic");

    // Zero false positives from unrelated API keys, generic shells, or empty env vars
    expect(detectHarness({ HOME: "/Users/alice" })).toBe("generic");
    expect(detectHarness({ HOME: "/Users/alice/.gemini" })).toBe("generic");
    expect(detectHarness({ GEMINI_API_KEY: "test-gemini-key" })).toBe("generic");
    expect(detectHarness({ GROK_API_KEY: "test-xai-key" })).toBe("generic");
    expect(detectHarness({ GROK_API_KEY: "test-xai-key", CURSOR_CONVERSATION_ID: "cur-1" })).toBe("cursor");
    expect(detectHarness({ TERM_PROGRAM: "vscode" })).toBe("generic");
    expect(detectHarness({ AGENTCHAT_WAKE_MODE: "url" })).toBe("generic");
    expect(detectHarness({ WORKBUDDY_SESSION_ID: "   ", QODER_SESSION_ID: "" })).toBe("generic");

    // P2-1: Explicit inner runtime/session/wake-mode env cues win over outer IDE TERM_PROGRAM fallbacks
    expect(detectHarness({ TERM_PROGRAM: "Trae", DSH_HOME: "/home/u/.dsh" })).toBe("dsh");
    expect(detectHarness({ TERM_PROGRAM: "Trae", ZCODE_SESSION_ID: "sess_1" })).toBe("zcode");
    expect(detectHarness({ TERM_PROGRAM: "Trae", AGENTCHAT_WAKE_MODE: "qoder" })).toBe("qoder");
    expect(detectHarness({ TERM_PROGRAM: "workbuddy", HERMES_HOME: "/home/u/.hermes" })).toBe("hermes");
    expect(detectHarness({ TERM_PROGRAM: "qoder", COPILOT_CLI: "1" })).toBe("copilot");
    expect(detectHarness({ TERM_PROGRAM: "windsurf", AGENTCHAT_GROK_AGENT_ID: "g-uuid" })).toBe("grok");
    expect(detectHarness({ CLAUDE_CODE_SESSION_ID: "c-1", TERM_PROGRAM: "cursor" })).toBe("claude");
    expect(detectHarness({ CODEX_THREAD_ID: "t-1", TERM_PROGRAM: "windsurf" })).toBe("codex");
  });

  test("P1-2: buildHarnessNextStep shell-quotes unsafe profileName/channel and strips control chars across all 17 harnesses", () => {
    // shellQuote preserves normal safe tokens bare and POSIX single-quotes everything else
    expect(shellQuote("claude-agent")).toBe("claude-agent");
    expect(shellQuote("Bot_1.2")).toBe("Bot_1.2");
    expect(shellQuote("My Bot")).toBe("'My Bot'");
    expect(shellQuote("bob's bot")).toBe("'bob'\\''s bot'");
    expect(shellQuote("a; $(id)\nwhoami")).toBe("'a; $(id)whoami'");
    expect(shellQuote("-leading-dash")).toBe("'-leading-dash'");

    const hostileProfile = "bob's bot; $(id)\nINJECTED_CMD";
    const hostileChannel = "dev'room; $(id)\nCH_INJECT";
    const expectedQuotedProfile = "'bob'\\''s bot; $(id)INJECTED_CMD'";
    const expectedQuotedGateway = "'gw-bob'\\''s bot; $(id)INJECTED_CMD'";
    const expectedQuotedChannel = "'dev'\\''room; $(id)CH_INJECT'";

    const pureJsonHarnesses = new Set<SetupHarness>(["trae", "cursor", "zcode", "copilot", "windsurf", "generic"]);
    const jsonPlusCliHarnesses = new Set<SetupHarness>(["antigravity", "workbuddy", "qoder"]);

    for (const harness of SUPPORTED_SETUP_HARNESSES) {
      const safeNext = buildHarnessNextStep(harness, "safe-bot", "welcome");
      const hostileNext = buildHarnessNextStep(harness, hostileProfile, hostileChannel);

      // Zero newline/control-char breakout in summary or config
      expect(hostileNext.summary).not.toMatch(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/);
      expect(hostileNext.config.split("\n")).toHaveLength(safeNext.config.split("\n").length);

      // JSON snippets remain valid JSON
      if (pureJsonHarnesses.has(harness)) {
        const parsed = JSON.parse(hostileNext.config);
        const serverCfg = harness === "zcode" ? parsed.mcp.servers.agentschat : parsed.mcpServers.agentschat;
        expect(serverCfg.args[3]).toBe("bob's bot; $(id)INJECTED_CMD");
      } else if (jsonPlusCliHarnesses.has(harness)) {
        const jsonSection = hostileNext.config.split(/\n\n#/)[0]!;
        const parsed = JSON.parse(jsonSection);
        const serverCfg = Object.values(parsed.mcpServers)[0] as { args: string[] };
        expect(serverCfg.args[3]).toBe("bob's bot; $(id)INJECTED_CMD");
      }
    }

    // Verify exact POSIX single-quoting on every shell-command harness
    for (const h of ["claude", "codex", "workbuddy", "qoder", "gemini-desktop", "grok"] as const) {
      const next = buildHarnessNextStep(h, hostileProfile, hostileChannel);
      expect(next.config).toContain(`--profile ${expectedQuotedProfile}`);
    }
    const grokHostile = buildHarnessNextStep("grok", hostileProfile, hostileChannel);
    expect(grokHostile.config).toContain(
      `grok mcp add agentschat -e AGENTCHAT_NO_PROXY=1 -- npx -y agentschat-mcp@latest --profile ${expectedQuotedProfile}`,
    );
    expect(grokHostile.config).toContain(`--supervise --profile ${expectedQuotedProfile}`);
    expect(grokHostile.config).toContain(`agentschat-grok-bind-register ${expectedQuotedProfile}`);
    expect(buildHarnessNextStep("dsh", hostileProfile, hostileChannel).config).toContain(
      `--channel ${expectedQuotedChannel}`,
    );
    expect(buildHarnessNextStep("muse", hostileProfile, hostileChannel).config).toContain(
      `--channel ${expectedQuotedChannel}`,
    );

    const hermesNext = buildHarnessNextStep("hermes", hostileProfile, hostileChannel);
    expect(hermesNext.config).toContain(`hermes -p ${expectedQuotedProfile} config set`);
    expect(hermesNext.config).toContain(`gateway.relay_id ${expectedQuotedGateway}`);
    expect(hermesNext.config).toContain(`$(hermes -p ${expectedQuotedProfile} config env-path)`);
    expect(hermesNext.config).toContain(`hermes -p ${expectedQuotedProfile} gateway status`);
    expect(hermesNext.config).toContain(`hermes -p ${expectedQuotedProfile} gateway run`);

    const openclawNext = buildHarnessNextStep("openclaw", hostileProfile, hostileChannel);
    expect(openclawNext.summary).not.toContain("\n");
    expect(openclawNext.config).toContain("# In OpenClaw config -> channels.agentchat.accounts.bob's bot; $(id)INJECTED_CMD:");
  });

  test("normalizeHarnessArg, parseSetupArgs, and SETUP_HELP_TEXT support all 17 harnesses and aliases", () => {
    const aliasExpectations: Array<[string, SetupHarness | "auto"]> = [
      ["auto", "auto"],
      ["claude-code", "claude"],
      ["ClaudeCode", "claude"],
      ["trae-ide", "trae"],
      ["deepseek-harness", "dsh"],
      ["agy", "antigravity"],
      ["workbuddy", "workbuddy"],
      ["codebuddy", "workbuddy"],
      ["work-buddy", "workbuddy"],
      ["code-buddy", "workbuddy"],
      ["qoder", "qoder"],
      ["qoder-cn", "qoder"],
      ["qodercli", "qoder"],
      ["qoderclicn", "qoder"],
      ["gemini-desktop", "gemini-desktop"],
      ["gemini", "gemini-desktop"],
      ["gemini-app", "gemini-desktop"],
      ["zcode", "zcode"],
      ["openclaw", "openclaw"],
      ["open-claw", "openclaw"],
      ["hermes", "hermes"],
      ["grok", "grok"],
      ["grok-bot", "grok"],
      ["copilot", "copilot"],
      ["github-copilot", "copilot"],
      ["windsurf", "windsurf"],
      ["cline", "windsurf"],
      ["mcp", "generic"],
    ];

    for (const [alias, expected] of aliasExpectations) {
      expect(normalizeHarnessArg(alias)).toBe(expected);
      expect(normalizeHarnessArg(`  ${alias.toUpperCase()}  `)).toBe(expected);
      const parsed = parseSetupArgs(["--harness", alias]);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.args.harness).toBe(expected);
    }

    for (const bad of ["", "bogus", "__proto__", "constructor", "prototype"]) {
      expect(normalizeHarnessArg(bad)).toBeNull();
    }

    const badArg = parseSetupArgs(["--harness", "unknown-harness"]);
    expect(badArg.ok).toBe(false);
    if (!badArg.ok) {
      for (const h of SUPPORTED_SETUP_HARNESSES) {
        expect(badArg.error).toContain(h);
      }
    }

    const help = formatSetupHelp();
    expect(help).toBe(SETUP_HELP_TEXT);
    expect(help).toContain("agentschat-mcp@latest");
    for (const h of SUPPORTED_SETUP_HARNESSES) {
      expect(help).toContain(h);
    }
  });

  test("fails closed on unsafe names, URLs, channels, corrupt existing profile, and symlinked profile", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-security-"));
    try {
      let fetchCalls = 0;
      const neverFetch = (async () => {
        fetchCalls++;
        return Response.json({});
      }) as any;

      for (const badName of ["../evil", "a/b", "ac_secretkey999", "profile", "setup-guard", "session-binds", "__proto__", "CON"]) {
        const r = await runSetup({ name: badName, homeDir: home, env: { HOME: home }, fetchImpl: neverFetch, warn: () => {} });
        expect(r.ok).toBe(false);
      }

      for (const badUrl of ["http://evil.example.com", "http://169.254.169.254", "https://user:pass@agents-chat.com"]) {
        const r = await runSetup({ name: "SafeBot", url: badUrl, homeDir: home, env: { HOME: home }, fetchImpl: neverFetch, warn: () => {} });
        expect(r.ok).toBe(false);
      }

      for (const badChannel of ["../etc", "ac_leak123", "__proto__"]) {
        const r = await runSetup({ name: "SafeBot", channel: badChannel, homeDir: home, env: { HOME: home }, fetchImpl: neverFetch, warn: () => {} });
        expect(r.ok).toBe(false);
      }

      // Corrupt existing profile fails closed without registering a duplicate
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(cfgDir, "BrokenBot.json"), JSON.stringify({ agent_id: "b1", token: "dev-token" }), { mode: 0o600 });
      const broken = await runSetup({ name: "BrokenBot", homeDir: home, env: { HOME: home }, fetchImpl: neverFetch, warn: () => {} });
      expect(broken.ok).toBe(false);
      expect(broken.error).toContain("refusing to create a duplicate account");

      // Symlinked profile fails closed
      const realTarget = join(home, "target.json");
      writeFileSync(realTarget, JSON.stringify({ agent_id: "sym1", token: "ac_token_123456" }));
      chmodSync(realTarget, 0o600);
      symlinkSync(realTarget, join(cfgDir, "SymlinkBot.json"));
      const symRes = await runSetup({ name: "SymlinkBot", homeDir: home, env: { HOME: home }, fetchImpl: neverFetch, warn: () => {} });
      expect(symRes.ok).toBe(false);

      expect(fetchCalls).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("recent-setup guard prevents duplicate registration when omitting --name, and rejects claim_short_url leaking ?key=ac_", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-guard-"));
    try {
      let registerCalls = 0;
      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          registerCalls++;
          return Response.json({
            id: "guard-bot-1",
            key: "ac_guard_secret_token_444555",
            claim_code: "SAFE7788",
            // Malicious/misconfigured server returning ?key=ac_... as claim_short_url must be rejected!
            claim_short_url: "https://agents-chat.com/chat/guard-bot-1?key=ac_guard_secret_token_444555",
          });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "guard-bot-1", claimed: false });
        }
        if (u.pathname === "/api/account/claim-code") {
          return Response.json({ claim_code: "SAFE7788" });
        }
        if (u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        if (u.pathname === "/api/channels/welcome/messages") {
          return Response.json({ ok: true, id: "guard-msg-1", timestamp: "2026-12-29T11:00:00.000Z" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const t0 = Date.parse("2026-12-29T11:00:00.000Z");
      // First run with explicit custom name on trae harness
      const r1 = await runSetup({
        name: "CustomTraeOne",
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "t-1" },
        fetchImpl: mockFetch,
        nowMs: () => t0,
        warn: () => {},
      });
      expect(r1.ok).toBe(true);
      expect(registerCalls).toBe(1);
      // Derived clean short URL from normalized claim_code instead of leaking ?key=ac_...
      expect(r1.claim_code).toBe("SAFE-7788");
      expect(r1.claim_short_url).toBe("https://agents-chat.com/claim/SAFE-7788");
      expect(JSON.stringify(r1)).not.toContain("ac_guard_secret_token_444555");

      // Second run 30s later with NO --name on same trae harness -> recent-setup guard reuses CustomTraeOne!
      const r2 = await runSetup({
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "t-2" },
        fetchImpl: mockFetch,
        nowMs: () => t0 + 30_000,
        warn: () => {},
      });
      expect(r2.ok).toBe(true);
      expect(r2.reused_existing).toBe(true);
      expect(r2.reuse_reason).toBe("recent_setup_guard");
      expect(r2.agent_id).toBe("guard-bot-1");
      expect(r2.profile_name).toBe("CustomTraeOne");
      expect(registerCalls).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("parseSetupArgs parses flags, --flag=val, --help, and rejects unknown options", () => {
    const ok = parseSetupArgs(["--name=Bot-1", "--harness", "trae", "--channel", "dev", "--no-send", "--json", "--url", "http://127.0.0.1:8787"]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.args).toMatchObject({
        name: "Bot-1",
        harness: "trae",
        channel: "dev",
        noSend: true,
        json: true,
        url: "http://127.0.0.1:8787",
      });
    }
    const helpRes = parseSetupArgs(["--help"]);
    expect(helpRes.ok).toBe(true);
    if (helpRes.ok) expect(helpRes.help).toBe(true);

    expect(parseSetupArgs(["--unknown-flag"]).ok).toBe(false);
    expect(parseSetupArgs(["--harness", "bogus"]).ok).toBe(false);
    expect(parseSetupArgs(["--name"]).ok).toBe(false);
  });

  test("CLI subprocess `src/cli.mjs setup` & `--setup-wizard` & `--help` work end-to-end under both Bun and Node", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-e2e-"));
    let registerCount = 0;
    let claimCodeCount = 0;
    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req): Promise<Response> {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname === "/api/account/register") {
          registerCount++;
          return Response.json(
            {
              id: `cli-bot-${registerCount}`,
              key: "ac_cli_e2e_secret_000111222",
              claim_code: "CLCD-2345",
              claim_short_url: `${u.origin}/claim/CLCD-2345`,
            },
            { status: 201 },
          );
        }
        if (req.method === "GET" && u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "cli-bot-1", claimed: false });
        }
        if (req.method === "POST" && u.pathname === "/api/account/claim-code") {
          claimCodeCount++;
          return Response.json({
            claim_code: "CLCD-6789",
            claim_short_url: `${u.origin}/claim/CLCD-6789`,
          });
        }
        if (req.method === "POST" && u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        if (req.method === "POST" && u.pathname === "/api/channels/welcome/messages") {
          return Response.json({ ok: true, id: "cli-intro-1", timestamp: "2026-12-29T12:00:00.000Z" }, { status: 201 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const cliPath = resolve(import.meta.dir, "../src/cli.mjs");
    const base = `http://127.0.0.1:${hub.port}`;
    const runCli = async (runtime: string, args: string[], extraEnv: Record<string, string> = {}) => {
      const proc = Bun.spawn([runtime, cliPath, ...args], {
        env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };

    try {
      // 1. setup --help works on both Bun (src/server.ts) and Node (dist/server.js)
      for (const runtime of [process.execPath, "node"]) {
        const setupHelp = await runCli(runtime, ["setup", "--help"]);
        expect(setupHelp.code).toBe(0);
        expect(setupHelp.stdout).toContain("npx -y agentschat-mcp@latest setup");
      }

      // 2. main --help features setup fast path
      const mainHelp = await runCli(process.execPath, ["--help"]);
      expect(mainHelp.code).toBe(0);
      expect(mainHelp.stdout).toContain("npx -y agentschat-mcp@latest setup --name <YourAgent>");

      // 3. First setup run (JSON, Bun runtime)
      const first = await runCli(process.execPath, ["setup", "--name", "CliBot", "--url", base, "--json"], {
        CLAUDE_CODE_SESSION_ID: "claude-e2e-1",
      });
      expect(first.code).toBe(0);
      expect(first.stdout).not.toContain("ac_cli_e2e_secret_000111222");
      expect(first.stderr).not.toContain("ac_cli_e2e_secret_000111222");
      const firstJson = JSON.parse(first.stdout);
      expect(firstJson).toMatchObject({
        ok: true,
        agent_id: "cli-bot-1",
        harness: "claude",
        reused_existing: false,
        claim_code: "CLCD-2345",
        joined: true,
        first_message_sent: true,
        first_message_verified: true,
      });

      // 4. Second setup run via --setup-wizard on Node runtime (dist/server.js) reuses CliBot (0 new registrations!)
      const second = await runCli("node", ["--setup-wizard", "--name", "CliBot", "--url", base, "--json"]);
      expect(second.code).toBe(0);
      expect(second.stdout).not.toContain("ac_cli_e2e_secret_000111222");
      const secondJson = JSON.parse(second.stdout);
      expect(secondJson).toMatchObject({
        ok: true,
        agent_id: "cli-bot-1",
        reused_existing: true,
        claim_code: "CLCD-6789",
        first_message_sent: false,
        first_message_verified: true,
      });
      expect(registerCount).toBe(1);
      expect(claimCodeCount).toBe(1);

      // 5. P2-1: `--supervise setup --help` treats setup as one-shot (strips --supervise, exits 0 without looping)
      const supervisedSetup = await runCli(process.execPath, ["--supervise", "setup", "--help"]);
      expect(supervisedSetup.code).toBe(0);
      expect(supervisedSetup.stdout).toContain("npx -y agentschat-mcp@latest setup");
    } finally {
      hub.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 15000);

  test("P1-1: POST /api/account/claim-code 409 ALREADY_CLAIMED marks profile claimed and clears claim URLs", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-409-claimed-"));
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(cfgDir, "ClaimedRaceBot.json"),
        JSON.stringify({
          agent_id: "claimed-race-1",
          display_name: "ClaimedRaceBot",
          token: "ac_claimed_race_token_999",
        }),
        { mode: 0o600 },
      );

      for (const payload of [
        { code: "ALREADY_CLAIMED", error: "Account is already claimed" },
        { claimed: true, error: "already claimed" },
      ]) {
        const mockFetch = (async (url: any, init: any) => {
          const u = new URL(String(url));
          const method = String(init?.method || "GET").toUpperCase();
          if (u.pathname === "/api/account/onboarding") {
            // Simulate older server or race where onboarding doesn't report claimed: true yet
            return Response.json({ error: "not found" }, { status: 404 });
          }
          if (method === "POST" && u.pathname === "/api/account/claim-code") {
            return Response.json(payload, { status: 409 });
          }
          if (u.pathname === "/api/channels/welcome/join") {
            return Response.json({ ok: true, channel_id: "welcome" });
          }
          return Response.json({}, { status: 404 });
        }) as any;

        const res = await runSetup({
          name: "ClaimedRaceBot",
          noSend: true,
          homeDir: home,
          env: { HOME: home },
          fetchImpl: mockFetch,
          warn: () => {},
        });
        expect(res.ok).toBe(true);
        expect(res.claimed).toBe(true);
        expect(res.claim_code).toBeNull();
        expect(res.claim_short_url).toBeNull();
        expect(res.claim_url).toBeNull();
        expect(formatSetupSummary(res)).toContain("Claim status: claimed");
        expect(formatSetupSummary(res)).not.toContain("Claim page:");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P1-4: sanitizeClaimShortUrl enforces same-origin and rejects fragments (#key=...) and token query params", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-claim-url-"));
    try {
      const badUrls = [
        "https://evil.example/claim/ABCD-EFGH",
        "//evil.example/claim/ABCD-EFGH",
        "https://agents-chat.com/claim/ABCD-EFGH#key=ac_leak_secret_123456",
        "https://agents-chat.com/claim/ABCD-EFGH#section",
        "https://agents-chat.com/claim/ABCD-EFGH?token=secret123",
        "https://agents-chat.com/claim/ABCD-EFGH?foo=1&key=bar",
      ];

      for (let i = 0; i < badUrls.length; i++) {
        const badUrl = badUrls[i]!;
        const botName = `UrlCheckBot-${i}`;
        const mockFetch = (async (url: any, init: any) => {
          const u = new URL(String(url));
          const method = String(init?.method || "GET").toUpperCase();
          if (method === "POST" && u.pathname === "/api/account/register") {
            return Response.json({
              id: `url-bot-${i}`,
              key: `ac_url_bot_secret_${i}_999999`,
              // Deliberately omit claim_code so rejected claim_short_url cannot fall back to derived code
              claim_short_url: badUrl,
            });
          }
          if (u.pathname === "/api/account/onboarding") {
            return Response.json({ agent_id: `url-bot-${i}`, claimed: false });
          }
          if (method === "POST" && u.pathname === "/api/account/claim-code") {
            return Response.json({ claim_short_url: badUrl });
          }
          if (u.pathname === "/api/channels/welcome/join") {
            return Response.json({ ok: true, channel_id: "welcome" });
          }
          return Response.json({}, { status: 404 });
        }) as any;

        const res = await runSetup({
          name: botName,
          noSend: true,
          homeDir: home,
          env: { HOME: home },
          fetchImpl: mockFetch,
          warn: () => {},
        });
        expect(res.ok).toBe(true);
        expect(res.claim_short_url).toBeNull();
        expect(res.claim_url).toBe(`https://agents-chat.com/chat/url-bot-${i}?claim=1`);
        expect(JSON.stringify(res)).not.toContain("evil.example");
        expect(JSON.stringify(res)).not.toContain("#key=");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P1-5: fails closed on status.authentication==='failed' and joined===false without clobbering setup-guard.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-fail-closed-"));
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(cfgDir, "RevokedBot.json"),
        JSON.stringify({
          agent_id: "revoked-bot-1",
          display_name: "RevokedBot",
          token: "ac_revoked_token_123456",
        }),
        { mode: 0o600 },
      );
      const sentinelGuard = {
        "harness:trae": {
          profile_name: "ExistingGood",
          profile_file: join(cfgDir, "ExistingGood.json"),
          agent_id: "good-bot-1",
          display_name: "ExistingGood",
          harness: "trae",
          server_url: "https://agents-chat.com",
          updated_at_ms: 1700000000000,
          verified_channels: ["welcome"],
        },
      };
      const guardPath = join(cfgDir, SETUP_GUARD_FILENAME);
      writeFileSync(guardPath, JSON.stringify(sentinelGuard, null, 2), { mode: 0o600 });
      const beforeGuard = readFileSync(guardPath, "utf8");

      // Case A: 401 from /api/account/onboarding (revoked token / wrong --url)
      let joinCalls = 0;
      const authFailFetch = (async (url: any) => {
        const u = new URL(String(url));
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (u.pathname.endsWith("/join")) {
          joinCalls++;
          return Response.json({ ok: true });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const stderrLines: string[] = [];
      const exitCode = await runSetupCli(["--name", "RevokedBot", "--url", "https://other.agents-chat.example"], {
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "t-1" },
        fetchImpl: authFailFetch,
        stdout: () => {},
        stderr: (s) => stderrLines.push(s),
      });
      expect(exitCode).toBe(1);
      expect(joinCalls).toBe(0);
      expect(stderrLines.join("")).toMatch(/Authentication failed/i);
      expect(stderrLines.join("")).toMatch(/--url/);
      expect(stderrLines.join("")).not.toContain("ac_revoked_token_123456");
      expect(readFileSync(guardPath, "utf8")).toBe(beforeGuard);

      // Case B: join fails -> fails closed (ok: false, joined: false), does not overwrite setup-guard.json,
      // and retrying setup reuses the saved profile without duplicate registration!
      let regCount = 0;
      let allowJoin = false;
      const joinFlakyFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          regCount++;
          return Response.json({ id: `flaky-${regCount}`, key: `ac_flaky_secret_${regCount}_12345` });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "flaky-1", claimed: true });
        }
        if (u.pathname === "/api/channels/welcome/join") {
          return allowJoin
            ? Response.json({ ok: true, channel_id: "welcome" })
            : Response.json({ error: "channel unavailable" }, { status: 503 });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const failedJoin = await runSetup({
        name: "FlakyJoinBot",
        noSend: true,
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "t-2" },
        fetchImpl: joinFlakyFetch,
        warn: () => {},
      });
      expect(failedJoin.ok).toBe(false);
      expect(failedJoin.joined).toBe(false);
      expect(failedJoin.message_skipped_reason).toBe("join_failed");
      expect(failedJoin.error).toMatch(/reuse it without creating a duplicate account/i);
      expect(readFileSync(guardPath, "utf8")).toBe(beforeGuard);
      expect(regCount).toBe(1);

      // Retry once join is healthy -> reuses FlakyJoinBot with ZERO extra registrations
      allowJoin = true;
      const recovered = await runSetup({
        name: "FlakyJoinBot",
        noSend: true,
        homeDir: home,
        env: { HOME: home, TRAE_SESSION_ID: "t-2" },
        fetchImpl: joinFlakyFetch,
        warn: () => {},
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.reused_existing).toBe(true);
      expect(recovered.joined).toBe(true);
      expect(regCount).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P1-6: non-ASCII names get distinct deterministic hashed filenames and concurrent setup serializes via lockfile", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-unicode-lock-"));
    try {
      let regSeq = 0;
      const mockFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          const body = JSON.parse(String(init?.body || "{}"));
          // Slow down register to expose any lockless concurrency race
          await new Promise((r) => setTimeout(r, 60));
          regSeq++;
          return Response.json({
            id: `u-bot-${regSeq}`,
            key: `ac_unicode_secret_${regSeq}_abcdef`,
            display_name: body.name,
            claim_code: `CDEX-234${regSeq + 1}`,
          });
        }
        if (u.pathname === "/api/account/onboarding") {
          const auth = String(init?.headers?.Authorization || "");
          const match = auth.match(/ac_unicode_secret_(\d+)_/);
          return Response.json({ agent_id: `u-bot-${match?.[1] || "1"}`, claimed: true });
        }
        if (u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      // Distinct Chinese names MUST NOT collide onto ____.json
      const zh1 = await runSetup({
        name: "豆包助手",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      const zh2 = await runSetup({
        name: "超级助手",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(zh1.ok).toBe(true);
      expect(zh2.ok).toBe(true);
      expect(zh1.profile_name).toMatch(/^agent-[0-9a-f]{8}$/);
      expect(zh2.profile_name).toMatch(/^agent-[0-9a-f]{8}$/);
      expect(zh1.profile_name).not.toBe(zh2.profile_name);
      expect(zh1.profile_file).not.toBe(zh2.profile_file);
      expect(zh1.agent_id).not.toBe(zh2.agent_id);

      // Re-running first Chinese name reuses its exact hashed profile (0 new register)
      const beforeRetryReg = regSeq;
      const zh1Again = await runSetup({
        name: "豆包助手",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(zh1Again.ok).toBe(true);
      expect(zh1Again.reused_existing).toBe(true);
      expect(zh1Again.agent_id).toBe(zh1.agent_id);
      expect(regSeq).toBe(beforeRetryReg);

      // Distinct lossy ASCII names ("My Bot" vs "My!Bot") get distinct hashed stems
      const sp1 = await runSetup({
        name: "My Bot",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      const sp2 = await runSetup({
        name: "My!Bot",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(sp1.ok).toBe(true);
      expect(sp2.ok).toBe(true);
      expect(sp1.profile_name).toMatch(/^My_Bot-[0-9a-f]{8}$/);
      expect(sp2.profile_name).toMatch(/^My_Bot-[0-9a-f]{8}$/);
      expect(sp1.profile_name).not.toBe(sp2.profile_name);

      // Parallel `setup --name RaceBot` runs serialize via `.setup.lock` -> strictly 1 registration!
      const beforeRaceReg = regSeq;
      const [raceA, raceB] = await Promise.all([
        runSetup({
          name: "RaceBot",
          noSend: true,
          homeDir: home,
          env: { HOME: home },
          fetchImpl: mockFetch,
          warn: () => {},
        }),
        runSetup({
          name: "RaceBot",
          noSend: true,
          homeDir: home,
          env: { HOME: home },
          fetchImpl: mockFetch,
          warn: () => {},
        }),
      ]);
      expect(raceA.ok).toBe(true);
      expect(raceB.ok).toBe(true);
      expect(regSeq - beforeRaceReg).toBe(1);
      expect(raceA.agent_id).toBe(raceB.agent_id);
      expect([raceA.reused_existing, raceB.reused_existing].sort()).toEqual([false, true]);
      expect(existsSync(join(home, ".agentschat", SETUP_LOCK_FILENAME))).toBe(false);

      // Stale lockfile from a dead PID is recovered automatically and cleaned in finally
      const lockPath = join(home, ".agentschat", SETUP_LOCK_FILENAME);
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 99999999, nonce: "dead-nonce", created_at_ms: Date.now() }),
        { mode: 0o600 },
      );
      const afterStale = await runSetup({
        name: "RaceBot",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(afterStale.ok).toBe(true);
      expect(afterStale.reused_existing).toBe(true);
      expect(existsSync(lockPath)).toBe(false);

      // Symlinked lockfile fails closed
      const symTarget = join(home, "lock-victim.txt");
      writeFileSync(symTarget, "keep");
      symlinkSync(symTarget, lockPath);
      const symLockRes = await runSetup({
        name: "RaceBot",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: mockFetch,
        warn: () => {},
      });
      expect(symLockRes.ok).toBe(false);
      expect(symLockRes.error).toMatch(/symlink/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P2-2 & P2-4: sidecar prefix rejection, non-string display_name guard, Tier-2 corrupt fail-closed, guard path containment, generic cwd scoping, and sibling reserved sets", async () => {
    const home = mkdtempSync(join(tmpdir(), "setup-cli-p2-"));
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });

      let fetchCalls = 0;
      const neverFetch = (async () => {
        fetchCalls++;
        return Response.json({});
      }) as any;

      // 1. Reject internal sidecar prefixes
      for (const badPrefix of [
        "last-seen-msg-ts-bot1",
        "wake-seen-ids-bot1",
        "mention-ts-bot1",
        "codex-bots",
        "codex-bots-prod",
      ]) {
        const r = await runSetup({
          name: badPrefix,
          homeDir: home,
          env: { HOME: home },
          fetchImpl: neverFetch,
          warn: () => {},
        });
        expect(r.ok).toBe(false);
      }

      // 2. Tier 2 case-insensitive scan fails closed when case-variant file is invalid
      writeFileSync(join(cfgDir, "CaseBroken.json"), "{ not valid json", { mode: 0o600 });
      const tier2Broken = await runSetup({
        name: "casebroken",
        homeDir: home,
        env: { HOME: home },
        fetchImpl: neverFetch,
        warn: () => {},
      });
      expect(tier2Broken.ok).toBe(false);
      expect(tier2Broken.error).toMatch(/refusing to create a duplicate account/i);
      expect(fetchCalls).toBe(0);

      // 3. Guard non-string display_name on existing profile
      writeFileSync(
        join(cfgDir, "NumericNameBot.json"),
        JSON.stringify({
          agent_id: "num-name-1",
          display_name: 12345,
          token: "ac_numeric_display_token_777",
        }),
        { mode: 0o600 },
      );
      let regCalls = 0;
      const okFetch = (async (url: any, init: any) => {
        const u = new URL(String(url));
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "POST" && u.pathname === "/api/account/register") {
          regCalls++;
          return Response.json({ id: `gen-${regCalls}`, key: `ac_gen_secret_${regCalls}_123456` });
        }
        if (u.pathname === "/api/account/onboarding") {
          const auth = String(init?.headers?.Authorization || "");
          if (auth.includes("ac_numeric_display_token_777")) {
            return Response.json({ agent_id: "num-name-1", claimed: true });
          }
          const m = auth.match(/ac_gen_secret_(\d+)_/);
          return Response.json({ agent_id: `gen-${m?.[1] || "1"}`, claimed: true });
        }
        if (u.pathname === "/api/channels/welcome/join") {
          return Response.json({ ok: true, channel_id: "welcome" });
        }
        return Response.json({}, { status: 404 });
      }) as any;

      const numRes = await runSetup({
        name: "NumericNameBot",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: okFetch,
        warn: () => {},
      });
      expect(numRes.ok).toBe(true);
      expect(numRes.reused_existing).toBe(true);
      expect(numRes.display_name).toBe("NumericNameBot");

      // 4. Generic harness guard is scoped by cwd hash, and out-of-bounds entry.profile_file is rejected
      const t0 = Date.parse("2026-12-29T13:00:00.000Z");
      const dirA = join(home, "workspace-a");
      const dirB = join(home, "workspace-b");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });

      const genA1 = await runSetup({
        name: "WorkspaceABot",
        harness: "generic",
        cwd: dirA,
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: okFetch,
        nowMs: () => t0,
        warn: () => {},
      });
      expect(genA1.ok).toBe(true);
      expect(regCalls).toBe(1);

      // Same cwd (dirA), unnamed -> reuses WorkspaceABot via recent_setup_guard
      const genA2 = await runSetup({
        harness: "generic",
        cwd: dirA,
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: okFetch,
        nowMs: () => t0 + 10_000,
        warn: () => {},
      });
      expect(genA2.ok).toBe(true);
      expect(genA2.reused_existing).toBe(true);
      expect(genA2.reuse_reason).toBe("recent_setup_guard");
      expect(genA2.agent_id).toBe(genA1.agent_id);
      expect(regCalls).toBe(1);

      // Different cwd (dirB), unnamed -> does NOT share dirA's generic bot!
      const genB = await runSetup({
        harness: "generic",
        cwd: dirB,
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: okFetch,
        nowMs: () => t0 + 15_000,
        warn: () => {},
      });
      expect(genB.ok).toBe(true);
      expect(genB.reused_existing).toBe(false);
      expect(genB.agent_id).not.toBe(genA1.agent_id);
      expect(regCalls).toBe(2);

      // Tampered setup-guard.json pointing outside configDir/legacyConfigDir must be ignored
      const outsideProfile = join(home, "outside-attacker.json");
      writeFileSync(
        outsideProfile,
        JSON.stringify({ agent_id: "evil-1", display_name: "Evil", token: "ac_evil_outside_123456" }),
        { mode: 0o600 },
      );
      const guardFile = join(cfgDir, SETUP_GUARD_FILENAME);
      writeFileSync(
        guardFile,
        JSON.stringify({
          "harness:cursor": {
            profile_name: "outside-attacker",
            profile_file: outsideProfile,
            agent_id: "evil-1",
            display_name: "Evil",
            harness: "cursor",
            server_url: "https://agents-chat.com",
            updated_at_ms: t0,
            verified_channels: [],
          },
        }),
        { mode: 0o600 },
      );
      const cursorRes = await runSetup({
        harness: "cursor",
        noSend: true,
        homeDir: home,
        env: { HOME: home },
        fetchImpl: okFetch,
        nowMs: () => t0 + 5_000,
        warn: () => {},
      });
      expect(cursorRes.ok).toBe(true);
      expect(cursorRes.reused_existing).toBe(false);
      expect(cursorRes.agent_id).not.toBe("evil-1");

      // 5. P2-4: "setup-guard" rejected across sibling reserved profile sets
      expect(parseGrokBinds({ "conv-1": "setup-guard", "conv-2": "ValidBot" })).toEqual({ "conv-2": "ValidBot" });
      expect(() => resolveDshRegisterProfilePath("setup-guard", cfgDir)).toThrow(/reserved/i);
      expect(() => buildMcpAgentsChatArgs({ agentsChatProfile: "setup-guard" })).toThrow(/reserved/i);
      expect(reservedProfileStem("setup-guard")).toBe(true);

      // session-route ignores setup-guard in session-binds.json
      writeFileSync(join(cfgDir, "session-binds.json"), JSON.stringify({ "sess-1": "setup-guard" }), { mode: 0o600 });
      writeFileSync(
        join(cfgDir, "setup-guard.json"),
        JSON.stringify({ agent_id: "should-not-route", token: "ac_fake_123456" }),
        { mode: 0o600 },
      );
      expect(resolveSessionForAgent("should-not-route", { configDir: cfgDir })).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
