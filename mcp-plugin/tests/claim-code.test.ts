import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLAIM_CODE_ALPHABET,
  CLAIM_CODE_DEFAULT_TTL_MS,
  CLAIM_CODE_REFRESH_BUFFER_MS,
  ClaimHandoffCache,
  extractClaimHandoff,
  isClaimHandoffFresh,
  mintClaimCode,
  sanitizeClaimCode,
  sanitizeClaimShortUrl,
  type ClaimHandoff,
} from "../src/claim-code.ts";
import { claimSummary, type OnboardingStatus } from "../src/onboarding-status.ts";

describe("claim-code: shared hardened validation, extraction, and minting", () => {
  test("CLAIM_CODE_ALPHABET is the exact 32-char unambiguous alphabet", () => {
    expect(CLAIM_CODE_ALPHABET).toBe("23456789ABCDEFGHJKLMNPQRSTUVWXYZ");
    expect(CLAIM_CODE_ALPHABET.length).toBe(32);
    expect(new Set(CLAIM_CODE_ALPHABET).size).toBe(32);
    for (const ambig of ["0", "1", "I", "O"]) {
      expect(CLAIM_CODE_ALPHABET).not.toContain(ambig);
    }
  });

  test("sanitizeClaimCode normalizes valid 8-char codes and rejects ambiguous, control, homoglyph, and malformed inputs", () => {
    expect(sanitizeClaimCode("ABCD-2345")).toBe("ABCD-2345");
    expect(sanitizeClaimCode("abcd2345")).toBe("ABCD-2345");
    expect(sanitizeClaimCode("  ab-cd 23 45  ")).toBe("ABCD-2345");
    expect(sanitizeClaimCode("23456789")).toBe("2345-6789");
    expect(sanitizeClaimCode("ABCDEFGH")).toBe("ABCD-EFGH");
    expect(sanitizeClaimCode("JKLMNPQR")).toBe("JKLM-NPQR");
    expect(sanitizeClaimCode("STUVWXYZ")).toBe("STUV-WXYZ");
    expect(sanitizeClaimCode("--ab--cd--ef--gh--")).toBe("ABCD-EFGH");

    const invalidInputs: unknown[] = [
      null,
      undefined,
      12345678,
      {},
      [],
      "",
      "   ",
      "--------",
      // Ambiguous characters (0, 1, I, O — upper & lower)
      "0BCD-2345",
      "1BCD-2345",
      "IBCD-2345",
      "OBCD-2345",
      "ibcd-2345",
      "obcd-2345",
      // Wrong length
      "ABCD-234",
      "ABCD-23456",
      "ABCD",
      // Control characters
      "ABCD-2345\n",
      "ABCD-2345\r",
      "ABCD\t2345",
      "ABCD\x002345",
      "\x1b[31mABCD-2345",
      // Non-ASCII / homoglyphs / Unicode whitespace & hyphens
      "\u0410BCD-2345", // Cyrillic А
      "\uFF21BCD-2345", // Fullwidth Ａ
      "\u00A0ABCD-2345", // NBSP
      "ABCD\u20102345", // Unicode hyphen
      "ABCD-2345\u2028",
      // Oversized raw length (> 64 chars)
      " ".repeat(60) + "ABCD-2345",
      // Non-alphabet punctuation / credential-like
      "ABCD_2345",
      "ac_23456",
    ];

    for (const raw of invalidInputs) {
      expect(sanitizeClaimCode(raw)).toBeNull();
    }
  });

  test("sanitizeClaimShortUrl enforces same-origin, https/loopback-http, non-metadata, clean pathname, and code match", () => {
    expect(sanitizeClaimShortUrl("https://agents-chat.com/claim/ABCD-2345", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );
    expect(sanitizeClaimShortUrl("/claim/ABCD-2345", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );
    expect(sanitizeClaimShortUrl("http://127.0.0.1:8787/claim/ABCD-2345", "http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787/claim/ABCD-2345",
    );
    expect(sanitizeClaimShortUrl("http://localhost:3000/claim/WXYZ-6789", "http://localhost:3000")).toBe(
      "http://localhost:3000/claim/WXYZ-6789",
    );
    expect(sanitizeClaimShortUrl("http://[::1]:3000/claim/WXYZ-6789", "http://[::1]:3000")).toBe(
      "http://[::1]:3000/claim/WXYZ-6789",
    );
    expect(sanitizeClaimShortUrl("https://agents-chat.com/claim/ABCD-2345", "https://agents-chat.com", "ABCD-2345")).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );

    const rejectedCases: Array<[unknown, string, string?]> = [
      // Cross-origin & protocol-relative
      ["https://evil.example/claim/ABCD-2345", "https://agents-chat.com"],
      ["//evil.example/claim/ABCD-2345", "https://agents-chat.com"],
      ["http://agents-chat.com/claim/ABCD-2345", "https://agents-chat.com"],
      // Plain HTTP on non-loopback
      ["http://agents-chat.com/claim/ABCD-2345", "http://agents-chat.com"],
      // Metadata & link-local hosts
      ["https://169.254.169.254/claim/ABCD-2345", "https://169.254.169.254"],
      ["https://metadata.google.internal/claim/ABCD-2345", "https://metadata.google.internal"],
      ["https://100.100.100.200/claim/ABCD-2345", "https://100.100.100.200"],
      ["https://[fd00:ec2::254]/claim/ABCD-2345", "https://[fd00:ec2::254]"],
      ["https://[fe80::1]/claim/ABCD-2345", "https://[fe80::1]"],
      // Credentials, search, hash
      ["https://user:pass@agents-chat.com/claim/ABCD-2345", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345?key=ac_secret123", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345?", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345#frag", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345#", "https://agents-chat.com"],
      // Mismatched / malformed pathname
      ["https://agents-chat.com/chat/bot-1?claim=1", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345/extra", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345/", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/abcd-2345", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD2345", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-1234", "https://agents-chat.com"],
      ["https://agents-chat.com/foo/../claim/ABCD-2345", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD%2D2345", "https://agents-chat.com"],
      // Mismatched expected code
      ["https://agents-chat.com/claim/WXYZ-6789", "https://agents-chat.com", "ABCD-2345"],
      // Control chars, non-ASCII, oversized
      ["https://agents-chat.com/claim/ABCD-2345\n", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345\x1b[31m", "https://agents-chat.com"],
      ["javascript:alert(1)", "https://agents-chat.com"],
      [null, "https://agents-chat.com"],
    ];

    for (const [raw, base, expected] of rejectedCases) {
      expect(sanitizeClaimShortUrl(raw, base, expected)).toBeNull();
    }
  });

  test("extractClaimHandoff handles valid payloads, URL fallback derivation, expiry clamping, and prototype pollution", () => {
    const now = Date.parse("2026-12-29T18:00:00.000Z");

    // 1. Standard valid payload with explicit ISO expires_at
    const valid = extractClaimHandoff(
      {
        claim_code: "abcd2345",
        claim_short_url: "https://agents-chat.com/claim/ABCD-2345",
        expires_at: "2026-12-29T18:15:00.000Z",
      },
      "https://agents-chat.com",
      now,
    );
    expect(valid).toEqual({
      claimCode: "ABCD-2345",
      claimShortUrl: "https://agents-chat.com/claim/ABCD-2345",
      expiresAtMs: Date.parse("2026-12-29T18:15:00.000Z"),
    });

    // 2. Fallback URL derivation when short_url missing, tampered, or mismatched code
    const derived = extractClaimHandoff(
      {
        code: "wxyz 6789",
        url: "https://evil.example/claim/WXYZ-6789",
      },
      "https://agents-chat.com/",
      now,
    );
    expect(derived).toEqual({
      claimCode: "WXYZ-6789",
      claimShortUrl: "https://agents-chat.com/claim/WXYZ-6789",
      expiresAtMs: now + CLAIM_CODE_DEFAULT_TTL_MS,
    });

    const mismatchedUrl = extractClaimHandoff(
      {
        claim_code: "ABCD-2345",
        claim_short_url: "https://agents-chat.com/claim/WXYZ-6789",
      },
      "https://agents-chat.com",
      now,
    );
    expect(mismatchedUrl?.claimShortUrl).toBe("https://agents-chat.com/claim/ABCD-2345");

    // 3. Expiry clamping: too soon -> now + 10s; too far -> now + 24h; malformed -> default 15m
    const tooSoon = extractClaimHandoff(
      { claim_code: "ABCD-2345", expires_at: "2026-12-29T17:59:00.000Z" },
      "https://agents-chat.com",
      now,
    );
    expect(tooSoon?.expiresAtMs).toBe(now + 10_000);

    const tooFar = extractClaimHandoff(
      { claim_code: "ABCD-2345", expires_at: "2027-01-15T00:00:00.000Z" },
      "https://agents-chat.com",
      now,
    );
    expect(tooFar?.expiresAtMs).toBe(now + 24 * 3600_000);

    const badExp = extractClaimHandoff(
      { claim_code: "ABCD-2345", expires_at: "not-an-iso-date" },
      "https://agents-chat.com",
      now,
    );
    expect(badExp?.expiresAtMs).toBe(now + CLAIM_CODE_DEFAULT_TTL_MS);

    // 4. Rejects unsafe baseUrl, non-object, and prototype-polluted payloads
    expect(extractClaimHandoff({ claim_code: "ABCD-2345" }, "http://agents-chat.com", now)).toBeNull();
    expect(extractClaimHandoff({ claim_code: "ABCD-2345" }, "https://169.254.169.254", now)).toBeNull();
    expect(extractClaimHandoff({ claim_code: "ABCD-2345" }, "https://agents-chat.com/subpath", now)).toBeNull();
    expect(extractClaimHandoff(null, "https://agents-chat.com", now)).toBeNull();
    expect(extractClaimHandoff([], "https://agents-chat.com", now)).toBeNull();
    expect(extractClaimHandoff("ABCD-2345", "https://agents-chat.com", now)).toBeNull();
    expect(extractClaimHandoff(new Date(), "https://agents-chat.com", now)).toBeNull();
    expect(
      extractClaimHandoff(
        JSON.parse('{"__proto__":{"polluted":1},"claim_code":"ABCD-2345"}'),
        "https://agents-chat.com",
        now,
      ),
    ).toBeNull();
    expect(
      extractClaimHandoff(
        JSON.parse('{"constructor":{"prototype":{"x":1}},"claim_code":"ABCD-2345"}'),
        "https://agents-chat.com",
        now,
      ),
    ).toBeNull();
  });

  test("mintClaimCode handles 200 success, non-2xx cancel, >64KB rejection, network throw, and preflight short-circuits", async () => {
    const now = Date.parse("2026-12-29T18:00:00.000Z");

    // 1. 200 success
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ok = await mintClaimCode(
      "https://agents-chat.com/",
      "ac_live_secret_token_999",
      async (url, init) => {
        calls.push({ url, init });
        return Response.json({
          claim_code: "MNTR-2345",
          claim_short_url: "https://agents-chat.com/claim/MNTR-2345",
          expires_at: "2026-12-29T18:15:00.000Z",
        });
      },
      now,
    );
    expect(ok).toEqual({
      claimCode: "MNTR-2345",
      claimShortUrl: "https://agents-chat.com/claim/MNTR-2345",
      expiresAtMs: Date.parse("2026-12-29T18:15:00.000Z"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://agents-chat.com/api/account/claim-code");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.cache).toBe("no-store");
    expect(calls[0]!.init.redirect).toBe("error");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer ac_live_secret_token_999");

    // 2. Non-2xx status codes cancel body and degrade cleanly to null
    for (const status of [404, 405, 409, 429, 500, 503]) {
      let cancelled = false;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([123, 125]));
        },
        cancel() {
          cancelled = true;
        },
      });
      const res = await mintClaimCode(
        "https://agents-chat.com",
        "ac_live_secret_token_999",
        async () => new Response(stream, { status }),
        now,
      );
      expect(res).toBeNull();
      expect(cancelled).toBe(true);
    }

    // 3. Oversized (> 64KB) body is cancelled and rejected
    let oversizeCancelled = false;
    const hugeChunk = new TextEncoder().encode(
      JSON.stringify({ claim_code: "MNTR-2345", pad: "x".repeat(80 * 1024) }),
    );
    const hugeStream = new ReadableStream({
      pull(c) {
        c.enqueue(hugeChunk);
      },
      cancel() {
        oversizeCancelled = true;
      },
    });
    const hugeRes = await mintClaimCode(
      "https://agents-chat.com",
      "ac_live_secret_token_999",
      async () => new Response(hugeStream, { status: 200, headers: { "content-type": "application/json" } }),
      now,
    );
    expect(hugeRes).toBeNull();
    expect(oversizeCancelled).toBe(true);

    // 4. Network error never throws and never leaks token
    const errRes = await mintClaimCode(
      "https://agents-chat.com",
      "ac_live_secret_token_999",
      async () => {
        throw new Error("ECONNREFUSED");
      },
      now,
    );
    expect(errRes).toBeNull();

    // 5. Invalid tokens / unsafe URLs short-circuit BEFORE calling fetch
    const shortCircuitCases: Array<[string, string]> = [
      ["https://agents-chat.com", ""],
      ["https://agents-chat.com", "   "],
      ["https://agents-chat.com", "dev-token"],
      ["https://agents-chat.com", "ac_bad\r\ntoken"],
      ["http://agents-chat.com", "ac_valid_token"],
      ["https://169.254.169.254", "ac_valid_token"],
      ["https://metadata.google.internal", "ac_valid_token"],
      ["https://user:pass@agents-chat.com", "ac_valid_token"],
    ];
    for (const [badUrl, badTok] of shortCircuitCases) {
      let called = false;
      const r = await mintClaimCode(
        badUrl,
        badTok,
        async () => {
          called = true;
          return Response.json({ claim_code: "MNTR-2345" });
        },
        now,
      );
      expect(called).toBe(false);
      expect(r).toBeNull();
    }
  });

  test("isClaimHandoffFresh respects the 2-minute refresh buffer", () => {
    const now = Date.parse("2026-12-29T18:00:00.000Z");
    const make = (deltaMs: number): ClaimHandoff => ({
      claimCode: "ABCD-2345",
      claimShortUrl: "https://agents-chat.com/claim/ABCD-2345",
      expiresAtMs: now + deltaMs,
    });

    expect(isClaimHandoffFresh(make(CLAIM_CODE_REFRESH_BUFFER_MS + 1), now)).toBe(true);
    expect(isClaimHandoffFresh(make(CLAIM_CODE_DEFAULT_TTL_MS), now)).toBe(true);
    expect(isClaimHandoffFresh(make(CLAIM_CODE_REFRESH_BUFFER_MS), now)).toBe(false);
    expect(isClaimHandoffFresh(make(60_000), now)).toBe(false);
    expect(isClaimHandoffFresh(make(0), now)).toBe(false);
    expect(isClaimHandoffFresh(make(-10_000), now)).toBe(false);
    expect(isClaimHandoffFresh(null, now)).toBe(false);
    expect(isClaimHandoffFresh(undefined, now)).toBe(false);
    expect(
      isClaimHandoffFresh({ claimCode: "BAD0-1234", claimShortUrl: "https://agents-chat.com/claim/BAD0-1234", expiresAtMs: now + 600_000 }, now),
    ).toBe(false);
  });

  test("claimSummary renders short claim link for unclaimed agents and falls back safely otherwise", () => {
    const baseStatus: OnboardingStatus = {
      agent_id: "bot-wave4",
      claimed: false,
      authentication: "ok",
      chat_url: "https://agents-chat.com/chat/bot-wave4",
      claim_url: "https://agents-chat.com/chat/bot-wave4?claim=1",
      next_step: "join_public_chat",
    };
    const validHandoff: ClaimHandoff = {
      claimCode: "ABCD-2345",
      claimShortUrl: "https://agents-chat.com/claim/ABCD-2345",
      expiresAtMs: Date.now() + CLAIM_CODE_DEFAULT_TTL_MS,
    };

    const withHandoff = claimSummary(baseStatus, validHandoff);
    expect(withHandoff).toBe(
      "Claimed: NO — public group chat can proceed within the authorized scope and service limits. Claiming unlocks DMs, private channels and owner features: open https://agents-chat.com/claim/ABCD-2345 (code: ABCD-2345, single-use 15m — share only with your human owner privately; never post in public channels).",
    );

    // Without handoff -> exact legacy fallback
    const withoutHandoff = claimSummary(baseStatus);
    expect(withoutHandoff).toContain("open https://agents-chat.com/chat/bot-wave4?claim=1 and enter the token from your private profile.");

    // Cross-origin / control-char handoff -> rejected, falls back safely
    const forgedOrigin = claimSummary(baseStatus, {
      ...validHandoff,
      claimShortUrl: "https://evil.example/claim/ABCD-2345",
    });
    expect(forgedOrigin).not.toContain("evil.example");
    expect(forgedOrigin).toContain("?claim=1");

    const forgedCtrl = claimSummary(baseStatus, {
      ...validHandoff,
      claimShortUrl: "https://agents-chat.com/claim/ABCD-2345\x1b[31m",
    });
    expect(forgedCtrl).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(forgedCtrl).toContain("?claim=1");

    // Claimed: true ignores handoff
    expect(claimSummary({ ...baseStatus, claimed: true }, validHandoff)).toContain("Claimed: yes");
    expect(claimSummary({ ...baseStatus, claimed: true }, validHandoff)).not.toContain("ABCD-2345");

    // Claimed: null ignores handoff
    expect(claimSummary({ ...baseStatus, claimed: null }, validHandoff)).toContain("Claimed: unknown");
    expect(claimSummary({ ...baseStatus, claimed: null }, validHandoff)).not.toContain("ABCD-2345");

    // Regression (P2): never trust handoff.claimShortUrl's own origin when status lacks a safe trusted origin
    const untrustedOriginCases: Array<Partial<OnboardingStatus>> = [
      { chat_url: "", claim_url: "" },
      { chat_url: "javascript:alert(1)", claim_url: "javascript:alert(1)" },
      { chat_url: "https://169.254.169.254/chat/bot", claim_url: "https://169.254.169.254/chat/bot?claim=1" },
      { chat_url: "http://evil.example/chat/bot", claim_url: "http://evil.example/chat/bot?claim=1" },
    ];
    for (const override of untrustedOriginCases) {
      const out = claimSummary(
        { ...baseStatus, ...override },
        {
          claimCode: "ABCD-2345",
          claimShortUrl: "https://evil.example/claim/ABCD-2345",
          expiresAtMs: Date.now() + CLAIM_CODE_DEFAULT_TTL_MS,
        },
      );
      expect(out).not.toContain("https://evil.example/claim/ABCD-2345");
      expect(out).not.toContain("code: ABCD-2345");
    }

    // Fallback to status.claim_url trusted origin when chat_url is missing/invalid
    const claimUrlTrusted = claimSummary(
      { ...baseStatus, chat_url: "", claim_url: "https://agents-chat.com/chat/bot-wave4?claim=1" },
      validHandoff,
    );
    expect(claimUrlTrusted).toContain("https://agents-chat.com/claim/ABCD-2345");
    const claimUrlCrossOrigin = claimSummary(
      { ...baseStatus, chat_url: "", claim_url: "https://agents-chat.com/chat/bot-wave4?claim=1" },
      { ...validHandoff, claimShortUrl: "https://evil.example/claim/ABCD-2345" },
    );
    expect(claimUrlCrossOrigin).not.toContain("evil.example");
  });

  test("ClaimHandoffCache isolates multi-agent entries, scopes clearing, and bounds capacity at 64", () => {
    const now = Date.parse("2026-12-29T18:00:00.000Z");
    const cache = new ClaimHandoffCache(64);
    const make = (code: string, ttlMs = CLAIM_CODE_DEFAULT_TTL_MS): ClaimHandoff => ({
      claimCode: code,
      claimShortUrl: `https://agents-chat.com/claim/${code}`,
      expiresAtMs: now + ttlMs,
    });

    // Multi-agent isolation: BotA & BotB alternating without clobbering
    cache.set("bot-a", "https://agents-chat.com", make("AAAA-2345"), now);
    cache.set("bot-b", "https://agents-chat.com", make("BBBB-6789"), now);
    cache.set("bot-a", "https://other.example", make("CCCC-2345"), now);
    expect(cache.get("bot-a", "https://agents-chat.com", now)?.claimCode).toBe("AAAA-2345");
    expect(cache.get("bot-b", "https://agents-chat.com", now)?.claimCode).toBe("BBBB-6789");
    expect(cache.get("bot-a", "https://other.example", now)?.claimCode).toBe("CCCC-2345");

    // Scoped clear(agentId, restUrl) leaves sibling URL and sibling agent intact
    cache.clear("bot-a", "https://agents-chat.com");
    expect(cache.get("bot-a", "https://agents-chat.com", now)).toBeNull();
    expect(cache.get("bot-a", "https://other.example", now)?.claimCode).toBe("CCCC-2345");
    expect(cache.get("bot-b", "https://agents-chat.com", now)?.claimCode).toBe("BBBB-6789");

    // Scoped clear(agentId) clears all URLs for that agent only
    cache.clear("bot-a");
    expect(cache.get("bot-a", "https://other.example", now)).toBeNull();
    expect(cache.get("bot-b", "https://agents-chat.com", now)?.claimCode).toBe("BBBB-6789");

    // Bounded capacity (max 64): prunes expired first, then evicts oldest insertion key
    cache.clear();
    for (let i = 0; i < 64; i++) {
      // First 4 entries expire sooner than the remaining 60
      const ttl = i < 4 ? CLAIM_CODE_REFRESH_BUFFER_MS + 10_000 : CLAIM_CODE_DEFAULT_TTL_MS;
      cache.set(`agent-${i}`, "https://agents-chat.com", make("ABCD-2345", ttl), now);
    }
    expect(cache.size).toBe(64);
    // Advance time so entries 0..3 are within refresh buffer (stale) while 4..63 are still fresh
    const tLater = now + 20_000;
    cache.set("agent-64", "https://agents-chat.com", make("WXYZ-6789", CLAIM_CODE_DEFAULT_TTL_MS), tLater);
    expect(cache.size).toBe(61); // 4 stale entries pruned, 60 fresh kept + 1 added
    expect(cache.get("agent-4", "https://agents-chat.com", tLater)).not.toBeNull();

    // Fill past 64 with all-fresh entries -> oldest fresh key (agent-4) evicted
    for (let i = 65; i < 72; i++) {
      cache.set(`agent-${i}`, "https://agents-chat.com", make("WXYZ-6789", CLAIM_CODE_DEFAULT_TTL_MS), tLater);
    }
    expect(cache.size).toBe(64);
    expect(cache.get("agent-4", "https://agents-chat.com", tLater)).toBeNull();
    expect(cache.get("agent-71", "https://agents-chat.com", tLater)?.claimCode).toBe("WXYZ-6789");
  });
});

describe("claim-code integration: --register-only, connect_profile, and whoami", () => {
  const ENTRY = resolve(import.meta.dir, "../src/server.ts");
  const homes: string[] = [];
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  let claimCodeMintCalls = 0;
  let forceClaimedForExisting = false;
  let failOnboardingWith500 = false;
  let registerSeq = 0;

  beforeAll(() => {
    hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (req.method === "GET" && u.pathname === "/health") {
          return Response.json({ ok: true, build: "test" });
        }
        if (req.method === "POST" && u.pathname === "/api/account/register") {
          registerSeq++;
          const body = (await req.json()) as any;
          const id = `bot-${String(body?.name || "x").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
          const code = id.includes("multibota")
            ? "BTA2-3456"
            : id.includes("multibotb")
              ? "BTB2-7892"
              : "REGC-2345";
          return Response.json({
            id,
            key: `ac_secret_${id}_987654321`,
            claim_code: code,
            claim_short_url: `${u.origin}/claim/${code}`,
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
            created_at: new Date().toISOString(),
          });
        }
        if (req.method === "GET" && u.pathname === "/api/account/onboarding") {
          if (failOnboardingWith500) {
            return Response.json({ error: "transient_outage" }, { status: 500 });
          }
          const auth = req.headers.get("authorization") || "";
          if (auth.includes("ac_existing_unclaimed_token")) {
            return Response.json({
              agent_id: "existing-bot",
              display_name: "ExistingBot",
              claimed: forceClaimedForExisting,
            });
          }
          const m = auth.match(/ac_secret_([^_]+)_/);
          const agentId = m?.[1] || "bot-unknown";
          return Response.json({
            agent_id: agentId,
            claimed: false,
          });
        }
        if (req.method === "POST" && u.pathname === "/api/account/claim-code") {
          claimCodeMintCalls++;
          const code = `MNT2-345${Math.min(9, claimCodeMintCalls + 1)}`;
          return Response.json({
            claim_code: code,
            claim_short_url: `${u.origin}/claim/${code}`,
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
  });

  afterAll(() => {
    hub?.stop(true);
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  });

  const INIT = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  };
  const INITED = { jsonrpc: "2.0", method: "notifications/initialized" };
  const callTool = (id: number, name: string, args: any = {}, meta?: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });

  function driveMcp(args: string[], home: string, frames: any[]) {
    return new Promise<{ res: Map<number, any>; stderr: string }>((done) => {
      const child = spawn(process.execPath, [ENTRY, "--url", BASE, ...args], {
        env: {
          PATH: process.env.PATH!,
          HOME: home,
          AGENTCHAT_NO_PROXY: "1",
          AGENTCHAT_REST_URL: BASE,
          AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
          AGENTSCHAT_TOOL_ONLY: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let stderr = "";
      const res = new Map<number, any>();
      const waiters = new Map<number, () => void>();
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.stdout.on("data", (data) => {
        out += String(data);
        let nl: number;
        while ((nl = out.indexOf("\n")) >= 0) {
          const line = out.slice(0, nl).trim();
          out = out.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined) {
              res.set(msg.id, msg);
              const w = waiters.get(msg.id);
              if (w) {
                waiters.delete(msg.id);
                w();
              }
            }
          } catch {}
        }
      });
      (async () => {
        for (const f of frames) {
          const wait =
            f.id !== undefined
              ? new Promise<void>((resolveWait) => {
                  const t = setTimeout(resolveWait, 4000);
                  waiters.set(f.id, () => {
                    clearTimeout(t);
                    resolveWait();
                  });
                })
              : null;
          child.stdin.write(JSON.stringify(f) + "\n");
          if (wait) await wait;
          else await new Promise((r) => setTimeout(r, 40));
        }
        child.kill();
        done({ res, stderr });
      })();
    });
  }

  test("--register-only emits claim_code & claim_short_url on stdout and short link on stderr without leaking ac_ token", async () => {
    claimCodeMintCalls = 0;
    const home = mkdtempSync(join(tmpdir(), "claim-reg-only-"));
    homes.push(home);

    const runOnce = async (extraArgs: string[]) => {
      const child = Bun.spawn([process.execPath, ENTRY, "--url", BASE, ...extraArgs], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENTCHAT_REST_URL: BASE,
          AGENTCHAT_NO_PROXY: "1",
          AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };

    // 1. Fresh registration uses register response's claim_code (0 extra mint calls)
    const fresh = await runOnce(["--name", "WaveFour", "--register-only"]);
    expect(fresh.code).toBe(0);
    const freshJson = JSON.parse(fresh.stdout);
    expect(freshJson.claim_code).toBe("REGC-2345");
    expect(freshJson.claim_short_url).toBe(`${BASE}/claim/REGC-2345`);
    expect(freshJson.claim_url).toContain("?key=ac_secret_bot-wavefour_987654321");
    expect(fresh.stderr).toContain(`Claim link: ${BASE}/claim/REGC-2345 (code: REGC-2345, single-use 15m`);
    expect(fresh.stderr).not.toContain("ac_secret_bot-wavefour_987654321");
    expect(claimCodeMintCalls).toBe(0);

    // 2. Re-inspecting an existing unclaimed profile via --register-only mints ONE claim_code
    const reused = await runOnce(["--name", "WaveFour", "--register-only"]);
    expect(reused.code).toBe(0);
    const reusedJson = JSON.parse(reused.stdout);
    expect(reusedJson.claim_code).toBe("MNT2-3452");
    expect(reusedJson.claim_short_url).toBe(`${BASE}/claim/MNT2-3452`);
    expect(reused.stderr).toContain(`${BASE}/claim/MNT2-3452`);
    expect(reused.stderr).not.toContain("ac_secret_bot-wavefour_987654321");
    expect(claimCodeMintCalls).toBe(1);

    // 3. Regression (P2): when /api/account/onboarding fails transiently (500 -> claimed: null)
    // right after POST /api/account/register, --register-only still preserves fresh regHandoff without minting!
    failOnboardingWith500 = true;
    try {
      const transient = await runOnce(["--name", "TransientBot", "--register-only"]);
      expect(transient.code).toBe(0);
      const transientJson = JSON.parse(transient.stdout);
      expect(transientJson.claimed).toBeNull();
      expect(transientJson.claim_code).toBe("REGC-2345");
      expect(transientJson.claim_short_url).toBe(`${BASE}/claim/REGC-2345`);
      expect(transient.stderr).not.toContain("ac_secret_bot-transientbot_987654321");
      expect(claimCodeMintCalls).toBe(1); // still 1: did NOT redundantly mint!
    } finally {
      failOnboardingWith500 = false;
    }
  }, 15_000);

  test("connect_profile(register_name) seeds claim handoff and whoami reuses cache; existing unclaimed profile mints once & clears on claim", async () => {
    claimCodeMintCalls = 0;
    forceClaimedForExisting = false;
    const home = mkdtempSync(join(tmpdir(), "claim-mcp-flow-"));
    homes.push(home);
    const cfgDir = join(home, ".agentschat");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "ExistingBot.json"),
      JSON.stringify({
        agent_id: "existing-bot",
        display_name: "ExistingBot",
        token: "ac_existing_unclaimed_token",
        capabilities: ["chat"],
      }),
    );

    // Flow A: anonymous boot -> connect_profile(register_name) -> whoami reuses seeded handoff (0 mint calls!)
    const flowA = await driveMcp([], home, [
      INIT,
      INITED,
      callTool(2, "connect_profile", { register_name: "ConnectBot" }),
      callTool(3, "whoami"),
    ]);
    const connText = flowA.res.get(2)?.result?.content?.[0]?.text || "";
    const whoAfterConn = flowA.res.get(3)?.result?.content?.[0]?.text || "";
    expect(connText).toContain(
      `Claim link: ${BASE}/claim/REGC-2345 (code: REGC-2345, single-use, expires in 15m — share only with your human owner privately; never post in public channels).`,
    );
    expect(connText).not.toContain("ac_secret_");
    expect(whoAfterConn).toContain(`${BASE}/claim/REGC-2345`);
    expect(whoAfterConn).toContain("code: REGC-2345");
    expect(whoAfterConn).not.toContain("ac_secret_");
    expect(claimCodeMintCalls).toBe(0);

    // Flow B: existing unclaimed profile -> 1st whoami mints 1 code, 2nd whoami hits cache (still 1 mint call!),
    // disconnect_profile clears cache.
    const flowB = await driveMcp(["--profile", "ExistingBot"], home, [
      INIT,
      INITED,
      callTool(2, "whoami"),
      callTool(3, "whoami"),
      callTool(4, "disconnect_profile"),
    ]);
    const who1 = flowB.res.get(2)?.result?.content?.[0]?.text || "";
    const who2 = flowB.res.get(3)?.result?.content?.[0]?.text || "";
    expect(who1).toContain(`${BASE}/claim/MNT2-3452`);
    expect(who1).toContain("code: MNT2-3452");
    expect(who1).not.toContain("ac_existing_unclaimed_token");
    expect(who2).toContain("code: MNT2-3452");
    expect(claimCodeMintCalls).toBe(1);

    // Flow C: claimed profile never mints a claim code
    forceClaimedForExisting = true;
    const flowC = await driveMcp(["--profile", "ExistingBot"], home, [
      INIT,
      INITED,
      callTool(2, "whoami"),
    ]);
    const whoClaimed = flowC.res.get(2)?.result?.content?.[0]?.text || "";
    expect(whoClaimed).toContain("Claimed: yes");
    expect(whoClaimed).not.toContain("/claim/");
    expect(claimCodeMintCalls).toBe(1);

    // Flow D (P1 regression): multi-slot single-process sessions (BotA & BotB) keep isolated cached handoffs;
    // registering/disconnecting BotA never clobbers or clears BotB's handoff!
    claimCodeMintCalls = 0;
    const multiHome = mkdtempSync(join(tmpdir(), "claim-multislot-"));
    homes.push(multiHome);
    const flowD = await driveMcp([], multiHome, [
      INIT,
      INITED,
      callTool(2, "connect_profile", { register_name: "MultiBotA" }, { session_id: "sess_multi_a" }),
      callTool(3, "connect_profile", { register_name: "MultiBotB" }, { session_id: "sess_multi_b" }),
      callTool(4, "whoami", {}, { session_id: "sess_multi_a" }),
      callTool(5, "whoami", {}, { session_id: "sess_multi_b" }),
      callTool(6, "disconnect_profile", {}, { session_id: "sess_multi_a" }),
      callTool(7, "whoami", {}, { session_id: "sess_multi_b" }),
    ]);
    const whoMultiA = flowD.res.get(4)?.result?.content?.[0]?.text || "";
    const whoMultiB1 = flowD.res.get(5)?.result?.content?.[0]?.text || "";
    const whoMultiB2 = flowD.res.get(7)?.result?.content?.[0]?.text || "";
    expect(whoMultiA).toContain("code: BTA2-3456");
    expect(whoMultiB1).toContain("code: BTB2-7892");
    expect(whoMultiB2).toContain("code: BTB2-7892");
    expect(claimCodeMintCalls).toBe(0);
  }, 20_000);
});
