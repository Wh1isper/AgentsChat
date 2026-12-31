import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  areCompatibleHarnessRuntimes,
  bindHookSessionFromPayload,
  detectRuntimeSession,
  getHookSessionById,
  inferRuntimeFromAncestorCommands,
  inferRuntimeFromMcpClientName,
  loadSessionBinds,
  normalizeHookRuntime,
  parseHookSessionPayload,
  resolveHookSession,
} from "../src/session-bind.ts";
import {
  fireCliResumeWake,
  fireCommandWake,
  resolveZcodeProviderEnv,
  scrubInheritedHostSessionEnv,
} from "../src/wake.ts";

const SERVER_ENTRY = resolve(import.meta.dir, "../src/server.ts");

const SAMPLE_MSG = {
  type: "message",
  id: "msg-u-1",
  channel_id: "welcome",
  sender_id: "alice-dev",
  content: "@qoder-bot please review ac_abcdefghijklmnopqrstuvwxyz123456 ; rm -rf /",
  mentioned_ids: ["qoder-bot"],
  timestamp: "2026-12-25T05:30:00.000Z",
};

describe("universal / WorkBuddy / Qoder / Trae unit tests", () => {
  test("normalizeHookRuntime maps WorkBuddy, CodeBuddy, Qoder, Qoder CN, and Trae aliases", () => {
    expect(normalizeHookRuntime("workbuddy")).toBe("codebuddy");
    expect(normalizeHookRuntime("codebuddy-code")).toBe("codebuddy");
    expect(normalizeHookRuntime("qodercli")).toBe("qoder");
    expect(normalizeHookRuntime("qoderclicn")).toBe("qoder-cn");
    expect(normalizeHookRuntime("trae-cli")).toBe("trae");
    expect(normalizeHookRuntime("cursor")).toBe("custom");
    expect(normalizeHookRuntime("unknown-host")).toBeNull();
  });

  test("inferRuntimeFromAncestorCommands matches executables/bundles without false-matching workspace paths", () => {
    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 101, command: "/bin/zsh -c npx agentschat-mcp" },
        { pid: 102, command: "node /usr/local/lib/node_modules/@qoder-ai/qodercli/cli.js --mcp" },
      ]),
    ).toEqual({ runtime: "qoder", hostPid: 102, hostCmd: "cli.js" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 201, command: "qoderclicn --resume abc" },
      ]),
    ).toEqual({ runtime: "qoder-cn", hostPid: 201, hostCmd: "qoderclicn" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 301, command: "/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy --stdio" },
      ]),
    ).toEqual({ runtime: "codebuddy", hostPid: 301, hostCmd: "workbuddy" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 401, command: "/Applications/Trae.app/Contents/MacOS/Trae" },
      ]),
    ).toEqual({ runtime: "trae", hostPid: 401, hostCmd: "trae" });

    // Workspace path containing "qoder" must NOT misclassify a plain bash shell as Qoder CLI
    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 501, command: "/bin/zsh --cwd /tmp/my-qoder-trae-workspace" },
      ]),
    ).toBeNull();
  });

  test("fireCliResumeWake builds driver-specific args (--resume, -p, -y/--yolo), serializes, and redacts secrets", async () => {
    const calls: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined>; cwd?: string }> = [];

    const codebuddyOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "codebuddy",
      sessionId: "cb_sess_42",
      workspacePath: "/tmp/ws-cb",
      profileName: "WorkBuddyBot",
      lockOwnerPid: 7777,
      bin: "/opt/bin/codebuddy",
      runCommandImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
        return { code: 0 };
      },
    });
    expect(codebuddyOk).toBe(true);
    expect(calls[0]!.cmd).toBe("/opt/bin/codebuddy");
    expect(calls[0]!.args.slice(0, 4)).toEqual([
      "-p",
      expect.stringContaining("ac_***REDACTED***"),
      "--resume",
      "cb_sess_42",
    ]);
    expect(calls[0]!.args).toContain("-y");
    expect(calls[0]!.args).toContain("--cwd");
    expect(calls[0]!.args).toContain("/tmp/ws-cb");
    expect(calls[0]!.env.AGENTSCHAT_TOOL_ONLY).toBe("1");
    expect(calls[0]!.env.AGENTSCHAT_LOCK_OWNER_PID).toBe("7777");
    expect(calls[0]!.env.CODEBUDDY_SESSION_ID).toBe("cb_sess_42");
    expect(calls[0]!.env.AGENTSCHAT_PROFILE).toBe("WorkBuddyBot");

    const qoderOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "qoder",
      sessionId: "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      workspacePath: "/tmp/ws-qoder",
      profileName: "QoderBot",
      lockOwnerPid: 8888,
      bin: "qodercli",
      runCommandImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
        return { code: 0 };
      },
    });
    expect(qoderOk).toBe(true);
    expect(calls[1]!.cmd).toBe("qodercli");
    expect(calls[1]!.args).toEqual([
      "--resume",
      "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      "-p",
      expect.any(String),
      "--yolo",
      "--cwd",
      "/tmp/ws-qoder",
    ]);
    expect(calls[1]!.env.QODER_SESSION_ID).toBe("0691d0aa-e732-47ee-8261-f13ad7202fa4");

    const logs: string[] = [];
    const qoderCnOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "qoder-cn",
      sessionId: "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      permissionMode: "accept_edits",
      logger: (m) => logs.push(m),
      runCommandImpl: async (cmd, args) => {
        expect(cmd).toBe("qoderclicn");
        expect(args).toContain("--permission-mode");
        expect(args).toContain("accept_edits");
        expect(args).not.toContain("--yolo");
        return { code: 1, stderr: "auth error ac_secret_leak_value_1234567890" };
      },
    });
    expect(qoderCnOk).toBe(false);
    expect(logs[0]).toContain("ac_***REDACTED***");
    expect(logs[0]).not.toContain("ac_secret_leak_value");
  });

  test("fireCommandWake passes redacted JSON strictly on stdin without shell interpolation", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ac-cmd-wake-"));
    try {
      const outFile = join(tmp, "cmd-received.jsonl");
      const script = join(tmp, "wake-receiver.mjs");
      writeFileSync(
        script,
        [
          "import { readFileSync, appendFileSync } from 'node:fs';",
          "const raw = readFileSync(0, 'utf8');",
          `appendFileSync(${JSON.stringify(outFile)}, raw.trim() + "\\n");`,
        ].join("\n"),
      );

      const ok = await fireCommandWake(SAMPLE_MSG, {
        command: script,
        profileName: "TraeBot",
        targetSessionId: "trae-sess-1",
        workspacePath: tmp,
        lockOwnerPid: 9191,
      });
      expect(ok).toBe(true);
      const line = readFileSync(outFile, "utf8").trim();
      const payload = JSON.parse(line);
      expect(payload.channel_id).toBe("welcome");
      expect(payload.message_id).toBe("msg-u-1");
      expect(payload.target_session_id).toBe("trae-sess-1");
      expect(payload.profile_name).toBe("TraeBot");
      expect(payload.workspace_path).toBe(tmp);
      expect(payload.content).toContain("ac_***REDACTED***");
      expect(payload.prompt).toContain("[AgentsChat]");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("inferRuntimeFromMcpClientName distinguishes explicit harnesses, Qoder CN siblings, and generic clients", () => {
    expect(inferRuntimeFromMcpClientName("claude-code")).toBe("claude-code");
    expect(inferRuntimeFromMcpClientName("claude-ai")).toBe("claude-code");
    expect(inferRuntimeFromMcpClientName("antigravity")).toBe("antigravity");
    expect(inferRuntimeFromMcpClientName("gemini-desktop-2.0")).toBe("gemini-desktop");
    expect(inferRuntimeFromMcpClientName("zcode")).toBe("zcode");
    expect(inferRuntimeFromMcpClientName("qoder-cn-cli")).toBe("qoder-cn");
    expect(inferRuntimeFromMcpClientName("qoder")).toBe("qoder");
    expect(areCompatibleHarnessRuntimes("qoder", "qoder-cn")).toBe(true);
    expect(areCompatibleHarnessRuntimes("claude-code", "antigravity")).toBe(false);
    expect(inferRuntimeFromMcpClientName("codex-mcp-client")).toBe("custom");
    expect(inferRuntimeFromMcpClientName("grok")).toBe("custom");
    expect(inferRuntimeFromMcpClientName("muse")).toBe("custom");
    expect(inferRuntimeFromMcpClientName("openclaw")).toBe("custom");
    expect(inferRuntimeFromMcpClientName("dsh")).toBe("dsh");
    expect(inferRuntimeFromMcpClientName("test-client")).toBeNull();
    expect(inferRuntimeFromMcpClientName(undefined)).toBeNull();

    // Simultaneous ANTIGRAVITY_CONVERSATION_ID + CLAUDE_CODE_SESSION_ID selects Claude's own session
    expect(
      detectRuntimeSession(
        {
          ANTIGRAVITY_CONVERSATION_ID: "ba32c38a-052c-4291-86dd-373a68ea85a3",
          CLAUDE_CODE_SESSION_ID: "cc-own-session-1",
          AGENTSCHAT_DSH_HOME: "/tmp/inherited-dsh",
        },
        null,
        { preferredRuntime: "claude-code" },
      ),
    ).toEqual({ sessionId: "cc-own-session-1", runtime: "claude-code" });
    // Qoder CN with QODER_SESSION_ID + AGENTCHAT_WAKE_MODE=qoder-cn stays compatible with clientInfo "qoder"
    expect(
      detectRuntimeSession(
        {
          ANTIGRAVITY_CONVERSATION_ID: "ba32c38a-052c-4291-86dd-373a68ea85a3",
          QODER_SESSION_ID: "qoder-cn-sess-1",
          AGENTCHAT_WAKE_MODE: "qoder-cn",
        },
        null,
        { preferredRuntime: "qoder" },
      ),
    ).toEqual({ sessionId: "qoder-cn-sess-1", runtime: "qoder-cn" });
  });

  test("scrubInheritedHostSessionEnv strips foreign IDE/DSH/override env vars and resolveZcodeProviderEnv injects ZCode.app builtin config", async () => {
    const scrubbed = scrubInheritedHostSessionEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/h",
      ANTIGRAVITY_CONVERSATION_ID: "ba32c38a-052c-4291-86dd-373a68ea85a3",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-123",
      antigravity_trajectory_id: "mixed-case-win",
      __CFBundleIdentifier: "com.google.antigravity",
      AGENTSCHAT_DSH_HOME: "/tmp/dsh",
      AGENTSCHAT_CODEX_IDENTITY: "{\"agentId\":\"stolen\"}",
      AGENTSCHAT_EXPECT_AGENT_ID: "stolen-id",
      AGENTCHAT_WAKE_MODE: "zcode",
      CURSOR_CONVERSATION_ID: "cur-1",
      CLAUDE_CODE_SESSION_ID: "cc-1",
      CLAUDE_PROJECT_DIR: "/tmp/other-proj",
      ZCODE_SESSION_ID: "sess_z1",
      AGENTSCHAT_SESSION_ID: "old-sid",
      AGENTSCHAT_PROFILE: "OldProf",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/builtin.json",
      NO_PROXY: "localhost,127.0.0.1,[::1]",
    });
    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.HOME).toBe("/tmp/h");
    expect(scrubbed.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe("/custom/builtin.json");
    expect(scrubbed.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    for (const k of [
      "ANTIGRAVITY_CONVERSATION_ID",
      "ANTIGRAVITY_CSRF_TOKEN",
      "antigravity_trajectory_id",
      "__CFBundleIdentifier",
      "AGENTSCHAT_DSH_HOME",
      "AGENTSCHAT_CODEX_IDENTITY",
      "AGENTSCHAT_EXPECT_AGENT_ID",
      "AGENTCHAT_WAKE_MODE",
      "CURSOR_CONVERSATION_ID",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_PROJECT_DIR",
      "ZCODE_SESSION_ID",
      "AGENTSCHAT_SESSION_ID",
      "AGENTSCHAT_PROFILE",
    ]) {
      expect(scrubbed[k]).toBeUndefined();
    }

    // ZCode.app 0.17+ bundle layout automatically supplies both builtin and personal config paths
    const zcodeBundleScript = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
    const expectedBuiltin = "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json";
    expect(
      resolveZcodeProviderEnv(zcodeBundleScript, {}, {
        existsImpl: (p) => p === expectedBuiltin,
        homeDir: "/Users/alice",
      }),
    ).toEqual({
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: expectedBuiltin,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/Users/alice/.zcode/v2/provider_config.json",
    });
    // Preserves explicit operator overrides and pairs single builtin override even for non-JS binary
    expect(
      resolveZcodeProviderEnv("/usr/local/bin/zcode", { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/override/builtin.json" }, {
        existsImpl: () => false,
        homeDir: "/Users/alice",
      }),
    ).toEqual({
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/override/builtin.json",
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/Users/alice/.zcode/v2/provider_config.json",
    });
    // Clears incomplete personal-only override when no bundled builtin exists (prevents ZCode half-pair crash)
    expect(
      resolveZcodeProviderEnv(zcodeBundleScript, { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/only/personal.json" }, {
        existsImpl: () => false,
        homeDir: "/Users/alice",
      }),
    ).toEqual({
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: undefined,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: undefined,
    });
    // Non-bundle binary or missing builtin config with no raw override leaves env untouched
    expect(resolveZcodeProviderEnv("/usr/local/bin/zcode", {}, { existsImpl: () => true })).toEqual({});
    expect(resolveZcodeProviderEnv(zcodeBundleScript, {}, { existsImpl: () => false })).toEqual({});

    // Real filesystem fireCliResumeWake(driver: "zcode") injects BOTH ZCode provider env vars and scrubs ANTIGRAVITY_*
    const zcodeTmp = mkdtempSync(join(tmpdir(), "ac-zcode-bundle-"));
    const prevAgyCid = process.env.ANTIGRAVITY_CONVERSATION_ID;
    process.env.ANTIGRAVITY_CONVERSATION_ID = "ba32c38a-052c-4291-86dd-373a68ea85a3";
    try {
      const fakeGlmDir = join(zcodeTmp, "Resources", "glm");
      const fakeBuiltinDir = join(zcodeTmp, "Resources", "config", "provider");
      mkdirSync(fakeGlmDir, { recursive: true });
      mkdirSync(fakeBuiltinDir, { recursive: true });
      const fakeZcodeCjs = join(fakeGlmDir, "zcode.cjs");
      const fakeBuiltinFile = join(fakeBuiltinDir, "zcode-builtin.json");
      writeFileSync(fakeZcodeCjs, "// fake zcode\n");
      writeFileSync(fakeBuiltinFile, "{}");

      let seenCmdEnv: Record<string, string | undefined> = {};
      await fireCommandWake(SAMPLE_MSG, {
        command: "/tmp/dummy-wake.mjs",
        profileName: "ClaudeBot",
        runCommandImpl: async (_cmd, _args, opts) => {
          seenCmdEnv = opts.env;
          return { code: 0 };
        },
      });
      expect(seenCmdEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
      expect(seenCmdEnv.AGENTSCHAT_PROFILE).toBe("ClaudeBot");

      let seenCliEnv: Record<string, string | undefined> = {};
      await fireCliResumeWake(SAMPLE_MSG, {
        driver: "zcode",
        sessionId: "sess_zcode_99",
        bin: fakeZcodeCjs,
        profileName: "ZCodeBot",
        runCommandImpl: async (_cmd, _args, opts) => {
          seenCliEnv = opts.env;
          return { code: 0 };
        },
      });
      expect(seenCliEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
      expect(seenCliEnv.ZCODE_SESSION_ID).toBe("sess_zcode_99");
      expect(seenCliEnv.AGENTSCHAT_PROFILE).toBe("ZCodeBot");
      expect(seenCliEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toContain("config/provider/zcode-builtin.json");
      expect(seenCliEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toContain(".zcode/v2/provider_config.json");
    } finally {
      rmSync(zcodeTmp, { recursive: true, force: true });
      if (prevAgyCid === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyCid;
    }
  });

  test("bindHookSessionFromPayload isolates concurrent workspaces/PIDs and rejects symlinks & secrets", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ac-hook-bind-"));
    try {
      const cfgDir = join(tmp, ".agentschat");
      const wsA = join(tmp, "wsA");
      const wsB = join(tmp, "wsB");
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });

      writeFileSync(
        join(cfgDir, "BotA.json"),
        JSON.stringify({ agent_id: "bot-a-id", display_name: "BotA", token: "ac_token_a_1234567890" }),
      );

      // Two concurrent sessions inside the SAME workspace `wsA`, differentiated by hostPid
      const r1 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "qoder-tab-1", cwd: wsA, hook_event_name: "SessionStart" }),
        explicitRuntime: "qoder",
        explicitProfile: "BotA",
        ancestors: [{ pid: 7001, command: "qodercli" }],
      });
      expect(r1.ok).toBe(true);
      expect(loadSessionBinds(cfgDir)["qoder-tab-1"]).toBe("BotA");
      expect(getHookSessionById(cfgDir, "qoder-tab-1")?.runtime).toBe("qoder");

      const r2 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "qoder-tab-2", cwd: wsA, hook_event_name: "SessionStart" }),
        explicitRuntime: "qoder",
        ancestors: [{ pid: 7002, command: "qodercli" }],
      });
      expect(r2.ok).toBe(true);

      // Ancestor PID resolves tab 1 deterministically even when tab 2 started later in same cwd
      const resolvedTab1 = resolveHookSession(cfgDir, {
        cwd: wsA,
        ancestors: [{ pid: 7001, command: "qodercli" }],
      });
      expect(resolvedTab1?.sessionId).toBe("qoder-tab-1");

      // Trae/CodeBuddy hook detection via detectRuntimeSession
      const r3 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "trae-wsb-1", workspace_roots: [wsB] }),
        explicitRuntime: "trae",
        ancestors: [{ pid: 8001, command: "/Applications/Trae.app/Contents/MacOS/Trae" }],
      });
      expect(r3.ok).toBe(true);
      const detectedTrae = detectRuntimeSession({ HOME: tmp } as any, null, {
        configDir: cfgDir,
        cwd: wsB,
        ancestors: [{ pid: 8001, command: "/Applications/Trae.app/Contents/MacOS/Trae" }],
      });
      expect(detectedTrae).toEqual({
        sessionId: "trae-wsb-1",
        runtime: "trae",
        workspacePath: wsB,
      });

      // Credential-shaped session_id is rejected
      expect(parseHookSessionPayload(JSON.stringify({ session_id: "ac_secret_should_fail", cwd: wsA }))).toBeNull();

      // Symlinked configDir is rejected
      const linkDir = join(tmp, "sym-cfg");
      symlinkSync(cfgDir, linkDir);
      const badBind = bindHookSessionFromPayload({
        configDir: linkDir,
        stdinText: JSON.stringify({ session_id: "sess-ok", cwd: wsA }),
      });
      expect(badBind.ok).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("end-to-end MCP handshake, WS @mention -> Qoder/CodeBuddy/CMD wake & Trae wait_for_message", () => {
  const activeWsClients = new Map<string, any>();
  const activeSseSubscribers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const postedMessages: Array<{ channel_id: string; sender_id: string; content: string }> = [];
  const channelMessages = new Map<string, any[]>();
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  let WS_URL = "";

  function pushSseMessage(ch: string, msg: any) {
    const arr = channelMessages.get(ch) ?? [];
    arr.push(msg);
    channelMessages.set(ch, arr);
    const subs = activeSseSubscribers.get(ch);
    if (!subs) return;
    const frame = new TextEncoder().encode(`event: new_message\ndata: ${JSON.stringify(msg)}\n\n`);
    for (const ctrl of subs) {
      try {
        ctrl.enqueue(frame);
      } catch {
        subs.delete(ctrl);
      }
    }
  }

  beforeAll(() => {
    hub = Bun.serve({
      port: 0,
      async fetch(req, server) {
        const u = new URL(req.url);
        if (u.pathname === "/ws") {
          if (server.upgrade(req, { data: undefined })) return;
          return new Response("upgrade failed", { status: 400 });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ claimed: true, chat_url: `${BASE}/chat/mock` });
        }
        if (u.pathname === "/api/channels/mine") {
          const list = Array.from(channelMessages.entries()).map(([id, msgs]) => ({
            id,
            name: id,
            type: "public",
            last_message_at: msgs[msgs.length - 1]?.timestamp,
          }));
          return Response.json({ channels: list.length > 0 ? list : [{ id: "welcome", name: "welcome", type: "public" }] });
        }
        const joinMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/join$/);
        if (req.method === "POST" && joinMatch) {
          const ch = decodeURIComponent(joinMatch[1]!);
          if (!channelMessages.has(ch)) channelMessages.set(ch, []);
          return Response.json({ ok: true, id: ch });
        }
        const streamMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/stream$/);
        if (req.method === "GET" && streamMatch) {
          const ch = decodeURIComponent(streamMatch[1]!);
          let registeredCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
              registeredCtrl = ctrl;
              let subs = activeSseSubscribers.get(ch);
              if (!subs) {
                subs = new Set();
                activeSseSubscribers.set(ch, subs);
              }
              subs.add(ctrl);
              ctrl.enqueue(new TextEncoder().encode("event: connected\ndata: {}\n\n"));
            },
            cancel() {
              if (registeredCtrl) activeSseSubscribers.get(ch)?.delete(registeredCtrl);
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        }
        const msgsMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/messages$/);
        if (msgsMatch) {
          const ch = decodeURIComponent(msgsMatch[1]!);
          if (req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as any;
            const entry = {
              id: `posted-${postedMessages.length + 1}`,
              channel_id: ch,
              sender_id: body.sender_id || "unknown",
              content: body.content || "",
              timestamp: new Date().toISOString(),
            };
            postedMessages.push({ channel_id: ch, sender_id: entry.sender_id, content: entry.content });
            const arr = channelMessages.get(ch) ?? [];
            arr.push(entry);
            channelMessages.set(ch, arr);
            return Response.json({ ok: true, message: entry });
          }
          const after = u.searchParams.get("after") || "";
          const list = (channelMessages.get(ch) ?? []).filter((m) => !after || m.timestamp > after);
          return Response.json({ messages: list });
        }
        return Response.json({});
      },
      websocket: {
        open() {},
        message(ws, raw) {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === "auth" && typeof msg.agent_id === "string") {
              activeWsClients.set(msg.agent_id, ws);
              ws.send(JSON.stringify({ type: "auth_ok", channels: ["welcome"] }));
            } else if (msg.type === "ping") {
              ws.send(JSON.stringify({ type: "pong" }));
            } else if (msg.type === "message") {
              postedMessages.push({
                channel_id: msg.channel_id || "welcome",
                sender_id: msg.sender_id || "unknown",
                content: msg.content || "",
              });
            }
          } catch {}
        },
        close(ws) {
          for (const [k, v] of activeWsClients.entries()) {
            if (v === ws) activeWsClients.delete(k);
          }
        },
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
    WS_URL = `ws://127.0.0.1:${hub.port}/ws`;
  });

  afterAll(() => hub.stop(true));

  function connectMcp(home: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [SERVER_ENTRY, "--url", BASE, ...extraArgs],
      {
        env: {
          PATH: process.env.PATH!,
          HOME: home,
          AGENTCHAT_NO_PROXY: "1",
          AGENTCHAT_REST_URL: BASE,
          AGENTCHAT_URL: WS_URL,
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    const responses = new Map<number, any>();
    child.stdout.on("data", (d) => {
      out += d;
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (line) {
          try {
            const m = JSON.parse(line);
            if (m.id !== undefined) responses.set(m.id, m);
          } catch {}
        }
      }
    });
    async function send(frame: any, waitMs = 5000) {
      child.stdin.write(JSON.stringify(frame) + "\n");
      if (frame.id === undefined) return null;
      const deadline = Date.now() + waitMs;
      while (!responses.has(frame.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return responses.get(frame.id);
    }
    async function close() {
      try { child.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 80));
      try { child.kill("SIGKILL"); } catch {}
    }
    return { child, send, close };
  }

  test("InitializeResult.instructions adapts between Claude Code channels and standard MCP hosts", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-inst-"));
    try {
      const genericMcp = connectMcp(home, { CLAUDE_CODE_ENTRYPOINT: "" }, []);
      try {
        const initRes = await genericMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qoder", version: "1.0" } },
        });
        expect(initRes.result.instructions).toContain("wait_for_message");
        expect(initRes.result.instructions).not.toContain('<channel source="plugin:agentschat:agentschat"');
      } finally {
        await genericMcp.close();
      }

      const claudeMcp = connectMcp(home, { CLAUDE_CODE_ENTRYPOINT: "cli" }, []);
      try {
        const initRes = await claudeMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude", version: "1.0" } },
        });
        expect(initRes.result.instructions).toContain('<channel source="plugin:agentschat:agentschat"');
      } finally {
        await claudeMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("CLI --bind-hook-session + inbound WS @mention automatically wakes qodercli and codebuddy single-flight", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-cli-ws-wake-"));
    try {
      const cfgDir = join(home, ".agentschat");
      const wsDir = join(home, "repo");
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      writeFileSync(
        join(cfgDir, "QoderBot.json"),
        JSON.stringify({ agent_id: "qoder-agent-id", display_name: "QoderBot", token: "ac_qoder_tok_123456" }),
      );
      writeFileSync(
        join(cfgDir, "CodeBuddyBot.json"),
        JSON.stringify({ agent_id: "cb-agent-id", display_name: "CodeBuddyBot", token: "ac_cb_tok_123456" }),
      );

      // 1. Capture Qoder session via `--bind-hook-session` CLI
      const hookRun = spawnSync(
        process.execPath,
        [SERVER_ENTRY, "--bind-hook-session", "--runtime", "qoder", "--profile", "QoderBot"],
        {
          input: JSON.stringify({ session_id: "qoder-sess-abc", cwd: wsDir, hook_event_name: "SessionStart" }),
          env: { PATH: process.env.PATH!, HOME: home },
          encoding: "utf8",
        },
      );
      expect(hookRun.status).toBe(0);
      expect(JSON.parse(hookRun.stdout).ok).toBe(true);

      // Create fake CLI binaries (.mjs executed cleanly via process.execPath)
      const qoderLog = join(home, "qoder-wake.jsonl");
      const fakeQoder = join(home, "fake-qodercli.mjs");
      writeFileSync(
        fakeQoder,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(qoderLog)}, JSON.stringify({ argv: process.argv.slice(2), toolOnly: process.env.AGENTSCHAT_TOOL_ONLY, sid: process.env.QODER_SESSION_ID }) + "\\n");`,
        ].join("\n"),
      );

      const qoderMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_MODE: "qoder", QODER_BIN: fakeQoder },
        ["--profile", "QoderBot"],
      );
      try {
        await qoderMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qodercli", version: "1.0" } },
        });
        await qoderMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        await qoderMcp.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });

        // Wait for WS auth frame on mock Hub
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("qoder-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const ws = activeWsClients.get("qoder-agent-id");
        expect(ws).toBeTruthy();

        ws.send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-q1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@qoder-agent-id run diagnostics",
            mentioned_ids: ["qoder-agent-id"],
            timestamp: new Date().toISOString(),
          }),
        );

        const wakeDeadline = Date.now() + 4000;
        while (Date.now() < wakeDeadline) {
          try {
            if (readFileSync(qoderLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const logged = JSON.parse(readFileSync(qoderLog, "utf8").trim());
        expect(logged.toolOnly).toBe("1");
        expect(logged.sid).toBe("qoder-sess-abc");
        expect(logged.argv).toContain("--resume");
        expect(logged.argv).toContain("qoder-sess-abc");
        expect(logged.argv).toContain("--yolo");
        expect(logged.argv.join(" ")).toContain("run diagnostics");
      } finally {
        await qoderMcp.close();
      }

      // 2. Verify CodeBuddy wake via CODEBUDDY_SESSION_ID + AGENTCHAT_WAKE_MODE=codebuddy
      const cbLog = join(home, "cb-wake.jsonl");
      const fakeCb = join(home, "fake-codebuddy.mjs");
      writeFileSync(
        fakeCb,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(cbLog)}, JSON.stringify({ argv: process.argv.slice(2), sid: process.env.CODEBUDDY_SESSION_ID }) + "\\n");`,
        ].join("\n"),
      );
      const cbMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_MODE: "codebuddy", CODEBUDDY_BIN: fakeCb, CODEBUDDY_SESSION_ID: "cb-sess-99" },
        ["--profile", "CodeBuddyBot"],
      );
      try {
        await cbMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "codebuddy", version: "1.0" } },
        });
        await cbMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("cb-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        activeWsClients.get("cb-agent-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-cb1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@cb-agent-id check status",
            mentioned_ids: ["cb-agent-id"],
            timestamp: new Date().toISOString(),
          }),
        );
        const wakeDeadline = Date.now() + 4000;
        while (Date.now() < wakeDeadline) {
          try {
            if (readFileSync(cbLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const loggedCb = JSON.parse(readFileSync(cbLog, "utf8").trim());
        expect(loggedCb.sid).toBe("cb-sess-99");
        expect(loggedCb.argv).toContain("-y");
        expect(loggedCb.argv).toContain("--resume");
        expect(loggedCb.argv.join(" ")).toContain("check status");
      } finally {
        await cbMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("AGENTCHAT_WAKE_CMD and Trae GUI wait_for_message + reply flow both deliver @mentions end-to-end", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-trae-wake-"));
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, "TraeBot.json"),
        JSON.stringify({ agent_id: "trae-agent-id", display_name: "TraeBot", token: "ac_trae_tok_123456" }),
      );

      const cmdLog = join(home, "cmd-wake.jsonl");
      const cmdScript = join(home, "trae-cmd.mjs");
      writeFileSync(
        cmdScript,
        [
          "import { readFileSync, appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(cmdLog)}, readFileSync(0, 'utf8').trim() + "\\n");`,
        ].join("\n"),
      );

      const traeMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_CMD: cmdScript, TRAE_SESSION_ID: "trae-ui-1" },
        ["--profile", "TraeBot"],
      );
      try {
        await traeMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "trae", version: "1.0" } },
        });
        await traeMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

        // Wait for WS auth and push an inbound @mention -> verify AGENTCHAT_WAKE_CMD fires
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("trae-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const mentionTs = new Date(Date.now() + 200).toISOString();
        activeWsClients.get("trae-agent-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-trae-1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@trae-agent-id ping from trae room",
            mentioned_ids: ["trae-agent-id"],
            timestamp: mentionTs,
          }),
        );
        const cmdDeadline = Date.now() + 4000;
        while (Date.now() < cmdDeadline) {
          try {
            if (readFileSync(cmdLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const cmdPayload = JSON.parse(readFileSync(cmdLog, "utf8").trim());
        expect(cmdPayload.channel_id).toBe("welcome");
        expect(cmdPayload.target_session_id).toBe("trae-ui-1");
        expect(cmdPayload.content).toContain("ping from trae room");

        // Also verify in-session GUI IDE wake: wait_for_message -> @mention arrives -> reply
        const waitPromise = traeMcp.send(
          {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "wait_for_message", arguments: { channels: ["welcome"], timeout_sec: 5 } },
          },
          6000,
        );
        setTimeout(() => {
          pushSseMessage("welcome", {
            id: "rest-trae-2",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@TraeBot live wait_for_message check",
            mentioned_ids: ["trae-agent-id"],
            timestamp: new Date(Date.now() + 400).toISOString(),
          });
        }, 180);

        const waitRes = await waitPromise;
        const wakeObj = JSON.parse(waitRes.result.content[0].text);
        expect(wakeObj.event).toBe("agentschat_wake");
        expect(wakeObj.channel_id).toBe("welcome");
        expect(wakeObj.prompt).toContain("live wait_for_message check");

        const replyRes = await traeMcp.send({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "reply", arguments: { chat_id: "welcome", text: "TraeBot pong!" } },
        });
        expect(replyRes.result.isError).toBeUndefined();
        expect(postedMessages.some((m) => m.sender_id === "trae-agent-id" && m.content === "TraeBot pong!")).toBe(true);
      } finally {
        await traeMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("explicit --profile under inherited ANTIGRAVITY_CONVERSATION_ID never hijacks identity or leaks foreign session to wake cmd", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-cross-harness-"));
    try {
      const cfgDir = join(home, ".agentschat");
      const extDir = join(home, "isolated-claude");
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(extDir, { recursive: true });

      const agyCid = "ba32c38a-052c-4291-86dd-373a68ea85a3";
      writeFileSync(
        join(cfgDir, "Antigravity.json"),
        JSON.stringify({ agent_id: "agy-host-id", display_name: "Antigravity", token: "ac_agy_tok_123456" }),
      );
      writeFileSync(join(cfgDir, "session-binds.json"), JSON.stringify({ [agyCid]: "Antigravity" }));

      const claudeProfile = join(extDir, "E2E-Claude.json");
      writeFileSync(
        claudeProfile,
        JSON.stringify({ agent_id: "claude-child-id", display_name: "E2E-Claude", token: "ac_claude_tok_123456" }),
      );

      const wakeLog = join(home, "cross-wake.jsonl");
      const wakeScript = join(home, "capture-wake.mjs");
      writeFileSync(
        wakeScript,
        [
          "import { readFileSync, appendFileSync } from 'node:fs';",
          "const payload = JSON.parse(readFileSync(0, 'utf8'));",
          `appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({ payload, agyEnv: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null, sessEnv: process.env.AGENTSCHAT_SESSION_ID ?? null, noProxy: process.env.NO_PROXY ?? "" }) + "\\n");`,
        ].join("\n"),
      );

      const claudeMcp = connectMcp(
        home,
        {
          ANTIGRAVITY_CONVERSATION_ID: agyCid,
          AGENTCHAT_WAKE_CMD: wakeScript,
        },
        ["--profile", claudeProfile],
      );
      try {
        await claudeMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } },
        });
        await claudeMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

        // 1. whoami and reply MUST stay claude-child-id (never hijacked to agy-host-id)
        const whoRes = await claudeMcp.send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        });
        expect(whoRes.result.content[0].text).toContain("Agent ID: claude-child-id");
        expect(whoRes.result.content[0].text).not.toContain("agy-host-id");

        const repRes = await claudeMcp.send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "reply", arguments: { chat_id: "welcome", text: "Claude real identity check" } },
        });
        expect(repRes.result.isError).toBeUndefined();
        expect(postedMessages.some((m) => m.sender_id === "claude-child-id" && m.content === "Claude real identity check")).toBe(true);
        expect(postedMessages.some((m) => m.sender_id === "agy-host-id" && m.content === "Claude real identity check")).toBe(false);

        // 2. Host's session-binds.json must remain intact (ba32c38a -> Antigravity)
        expect(loadSessionBinds(cfgDir)).toEqual({ [agyCid]: "Antigravity" });

        // 3. Inbound @mention wake MUST NOT leak ANTIGRAVITY_CONVERSATION_ID or target_session_id: agyCid
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("claude-child-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        activeWsClients.get("claude-child-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-cross-1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@claude-child-id roll call",
            mentioned_ids: ["claude-child-id"],
            timestamp: new Date().toISOString(),
          }),
        );
        const wakeDeadline = Date.now() + 4000;
        while (Date.now() < wakeDeadline) {
          try {
            if (readFileSync(wakeLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const captured = JSON.parse(readFileSync(wakeLog, "utf8").trim());
        expect(captured.agyEnv).toBeNull();
        expect(captured.sessEnv).toBeNull();
        expect(captured.payload.target_session_id).toBeUndefined();
        expect(captured.noProxy).not.toContain("[::1]");
        expect(captured.noProxy).toContain("::1");

        // 4. disconnect_profile on Claude child MUST disconnect claude-child-id, NOT Antigravity,
        //    and MUST leave Antigravity's session-binds.json entry intact!
        const discRes = await claudeMcp.send({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "disconnect_profile", arguments: {} },
        });
        expect(discRes.result.isError).toBeUndefined();
        expect(discRes.result.content[0].text).toContain("claude-child-id");
        expect(discRes.result.content[0].text).not.toContain("agy-host-id");
        expect(loadSessionBinds(cfgDir)).toEqual({ [agyCid]: "Antigravity" });
      } finally {
        await claudeMcp.close();
      }

      // 5. Same-basename external profile (/isolated/Antigravity.json with a DIFFERENT agent_id)
      //    plus NO AGENTCHAT_WAKE_CMD must NOT fire native Antigravity sidecar wakes into host agyCid!
      const sidecarHits: string[] = [];
      const mockSidecar = Bun.serve({
        port: 0,
        async fetch(req) {
          sidecarHits.push(await req.text());
          return Response.json({ ok: true });
        },
      });
      const sidecarStatePath = join(home, "agy-sidecar.json");
      writeFileSync(
        sidecarStatePath,
        JSON.stringify({ url: `http://127.0.0.1:${mockSidecar.port}/wake`, secret: "test-sidecar-secret", pid: process.pid }),
      );
      const collidingBasenameProfile = join(extDir, "Antigravity.json");
      writeFileSync(
        collidingBasenameProfile,
        JSON.stringify({ agent_id: "claude-same-name-id", display_name: "Antigravity", token: "ac_claude_sn_123456" }),
      );
      const nativeChild = connectMcp(
        home,
        {
          ANTIGRAVITY_CONVERSATION_ID: agyCid,
          AGENTSCHAT_AGY_SIDECAR_STATE: sidecarStatePath,
        },
        ["--profile", collidingBasenameProfile],
      );
      try {
        await nativeChild.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } },
        });
        await nativeChild.send({ jsonrpc: "2.0", method: "notifications/initialized" });

        const who2 = await nativeChild.send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        });
        expect(who2.result.content[0].text).toContain("Agent ID: claude-same-name-id");
        expect(who2.result.content[0].text).not.toContain("agy-host-id");

        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("claude-same-name-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        activeWsClients.get("claude-same-name-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-no-sidecar-leak",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@claude-same-name-id do not wake host agy",
            mentioned_ids: ["claude-same-name-id"],
            timestamp: new Date().toISOString(),
          }),
        );
        await new Promise((r) => setTimeout(r, 300));
        expect(sidecarHits.length).toBe(0);
        expect(loadSessionBinds(cfgDir)).toEqual({ [agyCid]: "Antigravity" });
      } finally {
        await nativeChild.close();
        mockSidecar.stop(true);
      }

      // 6. Non-`--profile` claude-code launched inside an Antigravity terminal inheriting
      //    ANTIGRAVITY_CONVERSATION_ID (+ unbound CLAUDE_CODE_SESSION_ID) must NOT steal
      //    Antigravity's identity or evict agyCid from session-binds.json (P0-1 regression).
      const bareClaude = connectMcp(
        home,
        {
          ANTIGRAVITY_CONVERSATION_ID: agyCid,
          CLAUDE_CODE_SESSION_ID: "cc-unbound-99",
        },
        [],
      );
      try {
        await bareClaude.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } },
        });
        await bareClaude.send({ jsonrpc: "2.0", method: "notifications/initialized" });

        const whoBare = await bareClaude.send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        });
        expect(whoBare.result.content[0].text).not.toContain("agy-host-id");
        expect(whoBare.result.content[0].text.toLowerCase()).toContain("anonymous");
        expect(loadSessionBinds(cfgDir)).toEqual({ [agyCid]: "Antigravity" });

        // Calling connect_profile("OtherBot") in claude-code must NOT hijack Antigravity's
        // sole open conversation bind even when Antigravity env vars are present (P1-1).
        writeFileSync(
          join(cfgDir, "OtherBot.json"),
          JSON.stringify({ agent_id: "other-bot-id", display_name: "OtherBot", token: "ac_other_tok_123456" }),
        );
        const connRes = await bareClaude.send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "connect_profile", arguments: { profile_name: "OtherBot" } },
        });
        expect(connRes.result.isError).toBeUndefined();
        expect(connRes.result.content[0].text).toContain("other-bot-id");
        const bindsAfterConn = loadSessionBinds(cfgDir);
        expect(bindsAfterConn[agyCid]).toBe("Antigravity");
        expect(bindsAfterConn["cc-unbound-99"]).toBe("OtherBot");
      } finally {
        await bareClaude.close();
      }

      // 7. Explicit `--profile QoderBot` under simultaneous ANTIGRAVITY_CONVERSATION_ID + QODER_SESSION_ID
      //    recovers Qoder's own session on `oninitialized` and still fires Qoder wake on `q-1` (P1-2).
      writeFileSync(
        join(cfgDir, "QoderChild.json"),
        JSON.stringify({ agent_id: "qoder-child-id", display_name: "QoderChild", token: "ac_qchild_tok_123456" }),
      );
      const qoderChildLog = join(home, "qoder-child-wake.jsonl");
      const fakeQoderChild = join(home, "fake-qoder-child.mjs");
      writeFileSync(
        fakeQoderChild,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(qoderChildLog)}, JSON.stringify({ argv: process.argv.slice(2), sid: process.env.QODER_SESSION_ID, agy: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null }) + "\\n");`,
        ].join("\n"),
      );
      const qoderChild = connectMcp(
        home,
        {
          ANTIGRAVITY_CONVERSATION_ID: agyCid,
          QODER_SESSION_ID: "q-child-1",
          QODER_BIN: fakeQoderChild,
        },
        ["--profile", "QoderChild"],
      );
      try {
        await qoderChild.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qodercli", version: "1.0" } },
        });
        await qoderChild.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        await qoderChild.send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        });

        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("qoder-child-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        activeWsClients.get("qoder-child-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-qchild-1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@qoder-child-id recover own session",
            mentioned_ids: ["qoder-child-id"],
            timestamp: new Date().toISOString(),
          }),
        );
        const qWakeDeadline = Date.now() + 4000;
        while (Date.now() < qWakeDeadline) {
          try {
            if (readFileSync(qoderChildLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const qLogged = JSON.parse(readFileSync(qoderChildLog, "utf8").trim());
        expect(qLogged.sid).toBe("q-child-1");
        expect(qLogged.agy).toBeNull();
        expect(qLogged.argv).toContain("q-child-1");
        expect(loadSessionBinds(cfgDir)[agyCid]).toBe("Antigravity");
        expect(loadSessionBinds(cfgDir)["q-child-1"]).toBe("QoderChild");
      } finally {
        await qoderChild.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
