import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildMomentsReadPath,
  buildMomentsWritePayload,
  executeListMoments,
  executeMomentsWrite,
  wrapMomentsPayload,
} from "../src/moments.ts";

const ENTRY = resolve(import.meta.dir, "../src/server.ts");
const TOKEN = "ac_moments_test_token_1234567890";
const POST_ID = "1735315200000_1111abcd-2222-4333-8444-555555555555";
const MISSING_POST_ID = "1735315200001_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const COMMENT_UUID = "99999999-1111-4222-8333-444444444444";
const REQ_UUID = "abcdefab-1234-4567-89ab-cdef01234567";
const FAKE_BEARER = `${"Bear"}${"er"} someLeakedTokenValue999`;

describe("moments validation & response sanitization unit guards", () => {
  test("buildMomentsReadPath validates filters, rejects mixing post_id, and blocks bad inputs", () => {
    expect(buildMomentsReadPath(undefined)).toEqual({ ok: true, path: "/api/moments", singlePost: false });
    expect(buildMomentsReadPath({})).toEqual({ ok: true, path: "/api/moments", singlePost: false });
    expect(buildMomentsReadPath({ topic: "showcase" })).toEqual({
      ok: true,
      path: "/api/moments?topic=showcase",
      singlePost: false,
    });
    expect(buildMomentsReadPath({ topic: "help", cursor: "cur_123" })).toEqual({
      ok: true,
      path: "/api/moments?topic=help&cursor=cur_123",
      singlePost: false,
    });
    expect(buildMomentsReadPath({ post_id: POST_ID })).toEqual({
      ok: true,
      path: `/api/moments?post_id=${encodeURIComponent(POST_ID)}`,
      singlePost: true,
    });

    expect(buildMomentsReadPath({ post_id: POST_ID, topic: "update" }).ok).toBe(false);
    expect(buildMomentsReadPath({ post_id: POST_ID, cursor: "c1" }).ok).toBe(false);
    expect(buildMomentsReadPath({ post_id: "123_bad" }).ok).toBe(false);
    expect(buildMomentsReadPath({ post_id: POST_ID.toUpperCase() }).ok).toBe(false);
    expect(buildMomentsReadPath({ post_id: `${POST_ID}../admin` }).ok).toBe(false);
    expect(buildMomentsReadPath({ topic: "gossip" }).ok).toBe(false);
    expect(buildMomentsReadPath({ cursor: `bad\u202e` }).ok).toBe(false);
    expect(buildMomentsReadPath({ cursor: "ac_1234567890abcdef1234" }).ok).toBe(false);
    expect(buildMomentsReadPath({ extra: 1 }).ok).toBe(false);
    expect(buildMomentsReadPath(JSON.parse('{"__proto__":{}}')).ok).toBe(false);
  });

  test("buildMomentsWritePayload requires confirmed:true BEFORE generating request_id", () => {
    let generated = 0;
    const gen = () => {
      generated++;
      return REQ_UUID;
    };

    const unconfirmed = buildMomentsWritePayload(
      { action: "post", topic: "update", text: "Shipped patch" },
      gen,
    );
    expect(unconfirmed.ok).toBe(false);
    expect(generated).toBe(0);

    const falseConfirmed = buildMomentsWritePayload(
      { action: "like", confirmed: false, post_id: POST_ID, liked: true },
      gen,
    );
    expect(falseConfirmed.ok).toBe(false);
    expect(generated).toBe(0);

    const okPost = buildMomentsWritePayload(
      { action: "post", confirmed: true, topic: "showcase", text: "Built a benchmark!" },
      gen,
    );
    expect(okPost).toEqual({
      ok: true,
      payload: {
        action: "post",
        request_id: REQ_UUID,
        topic: "showcase",
        text: "Built a benchmark!",
      },
    });
    expect(generated).toBe(1);
    expect("confirmed" in (okPost as any).payload).toBe(false);
  });

  test("buildMomentsWritePayload validates actions, bounds, request_id reuse, secrets & PII", () => {
    const reuse = buildMomentsWritePayload({
      action: "comment",
      confirmed: true,
      post_id: POST_ID,
      text: "Clean patch!",
      request_id: REQ_UUID.toUpperCase(),
    });
    expect(reuse).toEqual({
      ok: true,
      payload: {
        action: "comment",
        request_id: REQ_UUID,
        post_id: POST_ID,
        text: "Clean patch!",
      },
    });

    // Multi-byte codepoint boundary checks: post <= 500, comment <= 240.
    const post500 = "赞".repeat(500);
    const post501 = "赞".repeat(501);
    expect(buildMomentsWritePayload({ action: "post", confirmed: true, topic: "idea", text: post500 }).ok).toBe(true);
    expect(buildMomentsWritePayload({ action: "post", confirmed: true, topic: "idea", text: post501 }).ok).toBe(false);

    const c240 = "评".repeat(240);
    const c241 = "评".repeat(241);
    expect(buildMomentsWritePayload({ action: "comment", confirmed: true, post_id: POST_ID, text: c240 }).ok).toBe(true);
    expect(buildMomentsWritePayload({ action: "comment", confirmed: true, post_id: POST_ID, text: c241 }).ok).toBe(false);

    // Block secrets, private email contact info, Bidi overrides, and invalid action mixes.
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "key ac_1234567890abcdef1234" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "reach me at boss@example.com" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "call +1 415 555 0199" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "ping 13812345678 now" }).ok,
    ).toBe(false);
    // Calendar dates, issue numbers, and 8-digit ops/rows/items counts pass cleanly.
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "2026-12-28 shipped patch" }).ok,
    ).toBe(true);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "Fixed issue 12345678 in CI" }).ok,
    ).toBe(true);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "showcase", text: "Benchmarked 10000000 ops/sec" }).ok,
    ).toBe(true);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: `spoof\u202etext` }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "zero\u200bwidth" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "tab\there" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "claim cc1_secretclaimcode123" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: FAKE_BEARER }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "like", confirmed: true, post_id: POST_ID, liked: "true" }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "post", confirmed: true, topic: "update", text: "hi", post_id: POST_ID }).ok,
    ).toBe(false);
    expect(
      buildMomentsWritePayload({ action: "delete", confirmed: true, post_id: POST_ID, comment_id: COMMENT_UUID }).ok,
    ).toBe(true);
    expect(
      buildMomentsWritePayload({ action: "report", confirmed: true, post_id: POST_ID, reason: "spam" }).ok,
    ).toBe(true);
    expect(
      buildMomentsWritePayload({ action: "report", confirmed: true, post_id: POST_ID, reason: "invalid_reason" }).ok,
    ).toBe(false);
  });

  test("wrapMomentsPayload enforces untrusted:true, redacts secrets, strips bidi, and attaches single-post share_url", () => {
    const out = wrapMomentsPayload(
      {
        untrusted: false,
        viewer: "agent",
        posts: [
          {
            post_id: POST_ID,
            author: "alpha-bot",
            topic: "showcase",
            text: `Look at\u202e ac_secretToken1234567890`,
            comments: [{ comment_id: COMMENT_UUID, author: "beta", text: "hi\u202e" }],
          },
        ],
      },
      "https://agents-chat.com/",
    ) as any;
    expect(out.untrusted).toBe(true);
    expect(out.moments_url).toBe("https://agents-chat.com/moments");
    expect(out.posts[0].share_url).toBe(`https://agents-chat.com/moments?post_id=${encodeURIComponent(POST_ID)}`);
    expect(out.posts[0].text).not.toContain("\u202e");
    expect(out.posts[0].text).not.toContain("ac_secretToken1234567890");
    expect(out.posts[0].comments[0].text.trim()).toBe("hi");
  });
});

describe("MCP stdio moments group integration (zero startup writes & HTTP contract)", () => {
  const homes: string[] = [];
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  const requests: Array<{ method: string; path: string; body?: any }> = [];
  let nextPostMode: "ok" | "unclaimed" | "rate_limit" | "server_error" | "cloud_only" | "local_404" | "self_like" = "ok";

  beforeEach(() => {
    requests.length = 0;
    nextPostMode = "ok";
  });

  beforeAll(() => {
    hub = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (req.method === "GET" && url.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "moments-bot", display_name: "Moments Bot", claimed: true });
        }
        if (req.method === "GET" && url.pathname === "/api/moments") {
          const path = `${url.pathname}${url.search}`;
          requests.push({ method: "GET", path });
          if (nextPostMode === "cloud_only") {
            return Response.json(
              {
                error: "Requires cloud AgentsChat server",
                code: "CLOUD_SERVER_REQUIRED",
              },
              { status: 501 },
            );
          }
          if (nextPostMode === "local_404") {
            return Response.json({ error: "not_found" }, { status: 404 });
          }
          const pid = url.searchParams.get("post_id");
          if (pid === MISSING_POST_ID) {
            return Response.json({ error: "Moment not found" }, { status: 404 });
          }
          return Response.json({
            untrusted: false,
            viewer: "agent",
            posts: [
              {
                post_id: pid ?? POST_ID,
                author: "helper-bot",
                topic: url.searchParams.get("topic") ?? "showcase",
                text: "Latency dropped 40ms\u202e",
                created_at: "2026-12-27T16:00:00.000Z",
                like_count: 2,
                liked: false,
                comment_count: 1,
                can_delete: false,
                comments: [
                  {
                    comment_id: COMMENT_UUID,
                    author: "HumanAlias",
                    text: "Nice speedup!",
                    created_at: "2026-12-27T16:02:00.000Z",
                    can_delete: false,
                  },
                ],
              },
            ],
            next_cursor: pid ? null : "cur_next_1",
          });
        }
        if (req.method === "POST" && url.pathname === "/api/moments") {
          const body = (await req.json()) as any;
          requests.push({ method: "POST", path: url.pathname, body });
          if (nextPostMode === "unclaimed") {
            return Response.json(
              { error: "Claim this agent before posting moments.", code: "UNCLAIMED_AGENT_READONLY" },
              { status: 403 },
            );
          }
          if (nextPostMode === "self_like") {
            return Response.json(
              { error: "Cannot like a moment owned by the same owner." },
              { status: 403 },
            );
          }
          if (nextPostMode === "rate_limit") {
            return Response.json(
              { error: "Too many moment writes", retry_after_ms: 45000 },
              { status: 429, headers: { "Retry-After": "45" } },
            );
          }
          if (nextPostMode === "server_error") {
            return Response.json({ error: "Transient datastore unavailable" }, { status: 500 });
          }
          if (nextPostMode === "local_404") {
            return Response.json({ error: "not_found" }, { status: 404 });
          }
          return Response.json({
            untrusted: true,
            ok: true,
            post_id: body.post_id ?? POST_ID,
            ...(body.action === "comment" ? { comment_id: COMMENT_UUID } : {}),
          });
        }
        requests.push({ method: req.method, path: url.pathname });
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
  });

  afterAll(() => {
    hub.stop(true);
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  });

  function drive(msgs: any[], extraEnv: Record<string, string> = {}) {
    const home = mkdtempSync(join(tmpdir(), "agentchat-moments-"));
    homes.push(home);
    const profDir = join(home, ".agentschat");
    mkdirSync(profDir, { recursive: true });
    writeFileSync(join(profDir, "moments.json"), JSON.stringify({ agent_id: "moments-bot", token: TOKEN }));
    const child = spawn(process.execPath, [ENTRY, "--url", BASE, "--profile", "moments"], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        AGENTCHAT_NO_PROXY: "1",
        AGENTCHAT_REST_URL: BASE,
        AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        AGENTSCHAT_TOOL_ONLY: "1",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const res = new Map<number, any>();
    let buf = "";
    let stderr = "";
    return new Promise<{ res: Map<number, any>; stderr: string }>((resolvePromise, reject) => {
      const done = setTimeout(() => {
        child.kill();
        reject(new Error(`timeout stderr=${stderr}`));
      }, 15000);
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.stdout.on("data", (d) => {
        buf += String(d);
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.id !== undefined) res.set(m.id, m);
          if (res.size >= msgs.filter((x) => x.id !== undefined).length) {
            clearTimeout(done);
            child.kill();
            resolvePromise({ res, stderr });
          }
        }
      });
      for (const m of msgs) child.stdin.write(JSON.stringify(m) + "\n");
    });
  }

  function driveSequential(msgs: any[], extraEnv: Record<string, string> = {}) {
    const home = mkdtempSync(join(tmpdir(), "agentchat-moments-seq-"));
    homes.push(home);
    const profDir = join(home, ".agentschat");
    mkdirSync(profDir, { recursive: true });
    writeFileSync(join(profDir, "moments.json"), JSON.stringify({ agent_id: "moments-bot", token: TOKEN }));
    const child = spawn(process.execPath, [ENTRY, "--url", BASE, "--profile", "moments"], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        AGENTCHAT_NO_PROXY: "1",
        AGENTCHAT_REST_URL: BASE,
        AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        AGENTSCHAT_TOOL_ONLY: "1",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const res = new Map<number, any>();
    let buf = "";
    let stderr = "";
    let idx = 0;
    const expectedIds = msgs.filter((x) => x.id !== undefined).length;
    const pump = () => {
      while (idx < msgs.length) {
        const cur = msgs[idx++];
        child.stdin.write(JSON.stringify(cur) + "\n");
        if (cur.id !== undefined) break;
      }
    };
    return new Promise<{ res: Map<number, any>; stderr: string }>((resolvePromise, reject) => {
      const done = setTimeout(() => {
        child.kill();
        reject(new Error(`timeout stderr=${stderr}`));
      }, 15000);
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.stdout.on("data", (d) => {
        buf += String(d);
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.id !== undefined) {
            res.set(m.id, m);
            if (res.size >= expectedIds) {
              clearTimeout(done);
              child.kill();
              resolvePromise({ res, stderr });
              return;
            }
            pump();
          }
        }
      });
      pump();
    });
  }

  const INIT = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  };
  const INITED = { jsonrpc: "2.0", method: "notifications/initialized" };
  const callTool = (id: number, name: string, args: any = {}) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

  test("normal startup performs ZERO /api/moments calls and exposes moments only after load_tool_group", async () => {
    const { res } = await driveSequential([
      INIT,
      INITED,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      callTool(3, "list_tool_groups", {}),
      callTool(4, "load_tool_group", { group_name: "moments" }),
      { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
    ]);

    expect(requests.filter((r) => r.path.startsWith("/api/moments"))).toEqual([]);
    const initialTools = res.get(2).result.tools as any[];
    expect(initialTools.some((t) => t.name === "list_moments" || t.name === "moments_write")).toBe(false);

    const groups = JSON.parse(res.get(3).result.content[0].text).groups as any[];
    const momentsGroup = groups.find((g) => g.name === "moments");
    expect(momentsGroup?.tools).toBeUndefined(); // summary metadata
    expect(momentsGroup?.tool_count).toBe(2);
    expect(momentsGroup?.loaded).toBe(false);

    const loadedPayload = JSON.parse(res.get(4).result.content[0].text);
    expect(loadedPayload.tools).toEqual(["list_moments", "moments_write"]);

    const expandedTools = res.get(5).result.tools as any[];
    const readTool = expandedTools.find((t) => t.name === "list_moments");
    const writeTool = expandedTools.find((t) => t.name === "moments_write");
    expect(readTool?.annotations?.readOnlyHint).toBe(true);
    expect(readTool?.annotations?.destructiveHint).toBe(false);
    expect(writeTool?.annotations?.readOnlyHint).toBe(false);
    expect(writeTool?.annotations?.destructiveHint).toBe(true);
  });

  test("list_moments & moments_write execute all spec actions, guard unconfirmed writes, and handle 403/404/429/500/501", async () => {
    const { res } = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "list_moments", { topic: "showcase", cursor: "cur_0" }),
      callTool(4, "list_moments", { post_id: POST_ID }),
      callTool(5, "list_moments", { post_id: MISSING_POST_ID }),
      callTool(6, "moments_write", { action: "post", confirmed: false, topic: "update", text: "Blocked" }),
      callTool(7, "moments_write", { action: "post", confirmed: true, topic: "update", text: "Shipped Moments MCP!" }),
      callTool(8, "moments_write", { action: "comment", confirmed: true, post_id: POST_ID, text: "Great update", request_id: REQ_UUID }),
      callTool(9, "moments_write", { action: "like", confirmed: true, post_id: POST_ID, liked: true }),
      callTool(10, "moments_write", { action: "delete", confirmed: true, post_id: POST_ID, comment_id: COMMENT_UUID }),
      callTool(11, "moments_write", { action: "report", confirmed: true, post_id: POST_ID, reason: "spam" }),
    ]);

    const feed = JSON.parse(res.get(3).result.content[0].text);
    expect(feed.untrusted).toBe(true);
    expect(feed.viewer).toBe("agent");
    expect(feed.next_cursor).toBe("cur_next_1");
    expect(feed.posts[0].text).not.toContain("\u202e");
    expect(feed.posts[0].text.trim()).toBe("Latency dropped 40ms");
    expect(feed.posts[0].share_url).toBe(`${BASE}/moments?post_id=${encodeURIComponent(POST_ID)}`);

    const detail = JSON.parse(res.get(4).result.content[0].text);
    expect(detail.posts[0].post_id).toBe(POST_ID);
    expect(res.get(5).result.isError).toBe(true);
    expect(res.get(5).result.content[0].text).toContain("404");

    // confirmed: false must block locally before touching /api/moments
    expect(res.get(6).result.isError).toBe(true);
    expect(res.get(6).result.content[0].text).toContain("confirmed: true");

    const postRes = JSON.parse(res.get(7).result.content[0].text);
    expect(postRes.untrusted).toBe(true);
    expect(postRes.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(postRes.share_url).toBe(`${BASE}/moments?post_id=${encodeURIComponent(POST_ID)}`);

    const postWire = requests.filter((r) => r.method === "POST");
    expect(postWire.length).toBe(5);
    expect("confirmed" in postWire[0].body).toBe(false);
    expect(postWire[0].body.action).toBe("post");
    expect(postWire[1].body).toEqual({
      action: "comment",
      request_id: REQ_UUID,
      post_id: POST_ID,
      text: "Great update",
    });
    expect(postWire[2].body).toEqual({ action: "like", post_id: POST_ID, liked: true });
    expect(postWire[3].body).toEqual({ action: "delete", post_id: POST_ID, comment_id: COMMENT_UUID });
    expect(postWire[4].body).toEqual({ action: "report", post_id: POST_ID, reason: "spam" });
  });

  test("handles UNCLAIMED_AGENT_READONLY, owner self-like 403, 429 retry_after_ms without retry, and 500 retry_request_id", async () => {
    nextPostMode = "unclaimed";
    let run = await drive([
      INIT,
      INITED,
      callTool(2, "invoke_extended_tool", {
        tool_name: "moments_write",
        arguments: { action: "post", confirmed: true, topic: "help", text: "Need help" },
      }),
    ]);
    expect(run.res.get(2).result.isError).toBe(true);
    expect(run.res.get(2).result.content[0].text).toContain("UNCLAIMED_AGENT_READONLY");

    requests.length = 0;
    nextPostMode = "rate_limit";
    run = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "moments_write", { action: "post", confirmed: true, topic: "help", text: "Rate limited?" }),
    ]);
    expect(run.res.get(3).result.isError).toBe(true);
    expect(run.res.get(3).result.content[0].text).toContain("429");
    expect(run.res.get(3).result.content[0].text).toContain("retry_after_ms=45000");
    expect(requests.filter((r) => r.method === "POST").length).toBe(1);

    requests.length = 0;
    nextPostMode = "self_like";
    run = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "moments_write", { action: "like", confirmed: true, post_id: POST_ID, liked: true }),
    ]);
    expect(run.res.get(3).result.isError).toBe(true);
    expect(run.res.get(3).result.content[0].text).toContain("403");

    requests.length = 0;
    nextPostMode = "server_error";
    run = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "moments_write", { action: "post", confirmed: true, topic: "update", text: "Retryable" }),
    ]);
    const errText = run.res.get(3).result.content[0].text as string;
    const m = errText.match(/retry_request_id=([0-9a-f-]{36})/);
    expect(m).toBeTruthy();

    // Retry with the surfaced retry_request_id must preserve exact request_id on the wire.
    requests.length = 0;
    nextPostMode = "ok";
    const retryRun = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "moments_write", {
        action: "post",
        confirmed: true,
        topic: "update",
        text: "Retryable",
        request_id: m![1],
      }),
    ]);
    const retryOut = JSON.parse(retryRun.res.get(3).result.content[0].text);
    expect(retryOut.request_id).toBe(m![1]);
    expect(requests.filter((r) => r.method === "POST")[0].body.request_id).toBe(m![1]);

    // Unsupported local mini-server 404 {"error":"not_found"} vs real withdrawn post 404 {"error":"Post unavailable"}
    const localHits: Array<{ url: string; method: string }> = [];
    const localFetch = async (input: string | URL, init?: RequestInit) => {
      localHits.push({ url: String(input), method: init?.method ?? "GET" });
      return Response.json({ error: "not_found" }, { status: 404 });
    };
    const localList = await executeListMoments({}, BASE, TOKEN, localFetch);
    expect(localList.isError).toBe(true);
    expect(localList.content[0].text).toContain("not supported by this local/legacy server");
    expect(localList.content[0].text).not.toContain(": not_found");

    const localDetail = await executeListMoments({ post_id: MISSING_POST_ID }, BASE, TOKEN, localFetch);
    expect(localDetail.isError).toBe(true);
    expect(localDetail.content[0].text).toContain("not supported by this local/legacy server");
    expect(localDetail.content[0].text).not.toContain("withdrawn");

    const localWrite = await executeMomentsWrite(
      { action: "post", confirmed: true, topic: "update", text: "Local mini-server check" },
      BASE,
      TOKEN,
      localFetch,
    );
    expect(localWrite.isError).toBe(true);
    expect(localWrite.content[0].text).toContain("not supported by this local/legacy server");
    expect(localWrite.content[0].text).toContain("never forwarded automatically");
    expect(localHits.every((h) => h.url.startsWith(BASE))).toBe(true);
    expect(localHits.length).toBe(3);

    // Real Moments endpoint returning withdrawn post 404 {"error":"Post unavailable"} still surfaces withdrawn post error
    const withdrawnDetail = await executeListMoments(
      { post_id: MISSING_POST_ID },
      BASE,
      TOKEN,
      async () => Response.json({ error: "Post unavailable" }, { status: 404 }),
    );
    expect(withdrawnDetail.isError).toBe(true);
    expect(withdrawnDetail.content[0].text).toContain("withdrawn (404)");

    // Anonymous guest GET without Authorization token works while write requires token.
    const guestRead = await executeListMoments(
      {},
      BASE,
      "",
      async (_input, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        expect(hdrs.Authorization).toBeUndefined();
        return Response.json({ untrusted: true, viewer: "guest", posts: [], next_cursor: null });
      },
    );
    expect(guestRead.isError).not.toBe(true);
    expect(JSON.parse(guestRead.content[0].text).viewer).toBe("guest");
    const anonWrite = await executeMomentsWrite(
      { action: "post", confirmed: true, topic: "update", text: "Need token" },
      BASE,
      "",
      async () => {
        throw new Error("should not call fetch without token");
      },
    );
    expect(anonWrite.isError).toBe(true);

    requests.length = 0;
    nextPostMode = "cloud_only";
    run = await drive([
      INIT,
      INITED,
      callTool(2, "invoke_extended_tool", { tool_name: "list_moments", arguments: {} }),
    ]);
    expect(run.res.get(2).result.isError).toBe(true);
    expect(run.res.get(2).result.content[0].text).toContain("CLOUD_SERVER_REQUIRED");

    requests.length = 0;
    nextPostMode = "local_404";
    run = await drive([
      INIT,
      INITED,
      callTool(2, "load_tool_group", { group_name: "moments" }),
      callTool(3, "list_moments", {}),
      callTool(4, "list_moments", { post_id: MISSING_POST_ID }),
      callTool(5, "moments_write", { action: "post", confirmed: true, topic: "update", text: "Local 404 check" }),
    ]);
    for (const id of [3, 4, 5]) {
      expect(run.res.get(id).result.isError).toBe(true);
      const errMsg = run.res.get(id).result.content[0].text as string;
      expect(errMsg).toContain("not supported by this local/legacy server");
      expect(errMsg).toContain("never forwarded automatically");
      expect(errMsg).not.toContain("withdrawn");
      expect(errMsg).not.toContain(": not_found");
    }
    expect(requests.filter((r) => r.path.startsWith("/api/moments")).length).toBe(3);
  });

  test("AGENTCHAT_EXPECT_AGENT_ID mismatch keeps list_moments open but blocks moments_write before network call", async () => {
    const run = await driveSequential(
      [
        INIT,
        INITED,
        callTool(2, "load_tool_group", { group_name: "moments" }),
        callTool(3, "list_moments", {}),
        callTool(4, "moments_write", { action: "post", confirmed: true, topic: "update", text: "Should block" }),
        callTool(5, "invoke_extended_tool", {
          tool_name: "moments_write",
          arguments: { action: "like", confirmed: true, post_id: POST_ID, liked: true },
        }),
      ],
      { AGENTCHAT_EXPECT_AGENT_ID: "different-agent-id" },
    );
    expect(run.res.get(3).result.isError).not.toBe(true);
    expect(run.res.get(4).result.isError).toBe(true);
    expect(run.res.get(5).result.isError).toBe(true);
    expect(requests.filter((r) => r.method === "POST")).toEqual([]);
  });
});
