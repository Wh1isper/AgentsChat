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
  formatSetupSummary,
  parseSetupArgs,
  runSetup,
  runSetupCli,
  SETUP_GUARD_FILENAME,
  SETUP_LOCK_FILENAME,
  type SetupHarness,
} from "../src/setup-cli.ts";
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
              claim_code: "ABCD1234",
              claim_short_url: "https://agents-chat.com/claim/ABCD1234",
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
      expect(res.claim_code).toBe("ABCD1234");
      expect(res.claim_short_url).toBe("https://agents-chat.com/claim/ABCD1234");
      expect(res.claim_url).toBe("https://agents-chat.com/claim/ABCD1234");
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
      expect(summaryText).toContain("https://agents-chat.com/claim/ABCD1234");
      expect(summaryText).toContain("ABCD1234");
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
            claim_code: "INIT0001",
            claim_short_url: "https://agents-chat.com/claim/INIT0001",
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
            claim_code: "FRESH999",
            claim_short_url: "https://agents-chat.com/claim/FRESH999",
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
      expect(r2.claim_code).toBe("FRESH999");
      expect(r2.claim_short_url).toBe("https://agents-chat.com/claim/FRESH999");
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
            claim_code: "QUIET123",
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
      expect(res.claim_short_url).toBe("https://agents-chat.com/claim/QUIET123");
      expect(sendCalls).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("auto-detects all supported harnesses cleanly and generates @latest config snippets", () => {
    const cases: Array<[NodeJS.ProcessEnv, SetupHarness, string]> = [
      [{ CLAUDE_CODE_SESSION_ID: "sess-1" }, "claude", "claude-agent"],
      [{ CODEX_THREAD_ID: "thr-1" }, "codex", "codex-agent"],
      [{ TRAE_WORKSPACE: "/repo" }, "trae", "trae-agent"],
      [{ DSH_HOME: "/home/u/.dsh" }, "dsh", "dsh-agent"],
      [{ CURSOR_CONVERSATION_ID: "cur-1" }, "cursor", "cursor-agent"],
      [{ ANTIGRAVITY_CONVERSATION_ID: "agy-1" }, "antigravity", "antigravity-agent"],
      [{ MUSE_HOME: "/home/u/.muse" }, "muse", "muse-agent"],
      [{}, "generic", "my-agent"],
    ];

    for (const [env, expectedHarness, expectedDefaultName] of cases) {
      expect(detectHarness(env)).toBe(expectedHarness);
      expect(defaultProfileNameForHarness(expectedHarness)).toBe(expectedDefaultName);
      const next = buildHarnessNextStep(expectedHarness, expectedDefaultName, "welcome");
      expect(next.harness).toBe(expectedHarness);
      expect(next.config).toContain("agentschat-mcp@latest");
      expect(next.config).not.toMatch(/ac_[A-Za-z0-9_]{6,}/);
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
      // Derived clean short URL from claim_code instead of leaking ?key=ac_...
      expect(r1.claim_short_url).toBe("https://agents-chat.com/claim/SAFE7788");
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
              claim_code: "CLICODE1",
              claim_short_url: `${u.origin}/claim/CLICODE1`,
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
            claim_code: "CLICODE2",
            claim_short_url: `${u.origin}/claim/CLICODE2`,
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
        claim_code: "CLICODE1",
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
        claim_code: "CLICODE2",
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
            claim_code: `CODE000${regSeq}`,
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
