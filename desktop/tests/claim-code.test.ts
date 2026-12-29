import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DESKTOP_CLAIM_CODE_ALPHABET,
  extractDesktopClaimHandoff,
  isSameOriginUrl,
  resolveSafeDesktopCloudPath,
  sanitizeDesktopClaimCode,
  sanitizeDesktopClaimShortUrl,
  sanitizeDesktopClaimUrl,
} from "../src/claim-code.js";

describe("Desktop local agent registration claim-code parity", () => {
  test("sanitizeDesktopClaimCode enforces strict 32-char unambiguous XXXX-XXXX format", () => {
    expect(DESKTOP_CLAIM_CODE_ALPHABET).toBe("23456789ABCDEFGHJKLMNPQRSTUVWXYZ");
    expect(sanitizeDesktopClaimCode("abcd2345")).toBe("ABCD-2345");
    expect(sanitizeDesktopClaimCode("  wxyz-6789  ")).toBe("WXYZ-6789");

    for (const bad of [
      null,
      undefined,
      12345678,
      "",
      "0BCD-2345",
      "1BCD-2345",
      "IBCD-2345",
      "OBCD-2345",
      "ABCD-234",
      "ABCD-23456",
      "ABCD-2345\n",
      "\u0410BCD-2345",
      " ".repeat(65),
    ]) {
      expect(sanitizeDesktopClaimCode(bad)).toBeNull();
    }
  });

  test("sanitizeDesktopClaimShortUrl & extractDesktopClaimHandoff validate same-origin /claim/XXXX-XXXX, derive fallback, and fail closed symmetrically", () => {
    expect(
      extractDesktopClaimHandoff(
        {
          claim_code: "abcd2345",
          claim_short_url: "https://agents-chat.com/claim/ABCD-2345",
        },
        "https://agents-chat.com",
      ),
    ).toEqual({
      claim_code: "ABCD-2345",
      claim_short_url: "https://agents-chat.com/claim/ABCD-2345",
    });

    // Rejects cross-origin / ?key= short_url and derives clean URL from upstreamUrl when claim_code is valid
    expect(
      extractDesktopClaimHandoff(
        {
          claim_code: "SAFE-7788",
          claim_short_url: "https://evil.example/claim/SAFE-7788",
        },
        "https://agents-chat.com",
      ),
    ).toEqual({
      claim_code: "SAFE-7788",
      claim_short_url: "https://agents-chat.com/claim/SAFE-7788",
    });

    expect(
      extractDesktopClaimHandoff(
        {
          claim_code: "SAFE-7788",
          claim_short_url: "https://agents-chat.com/chat/bot-1?key=ac_secret_leak",
        },
        "http://127.0.0.1:8787",
      ),
    ).toEqual({
      claim_code: "SAFE-7788",
      claim_short_url: "http://127.0.0.1:8787/claim/SAFE-7788",
    });

    // Symmetric fail-closed: missing or invalid claim_code NEVER returns an asymmetric claim_short_url
    expect(
      extractDesktopClaimHandoff(
        { claim_short_url: "https://agents-chat.com/claim/ABCD-2345" },
        "https://agents-chat.com",
      ),
    ).toEqual({ claim_code: null, claim_short_url: null });
    expect(
      extractDesktopClaimHandoff(
        { claim_code: "BAD0-1234", claim_short_url: "https://agents-chat.com/claim/ABCD-2345" },
        "https://agents-chat.com",
      ),
    ).toEqual({ claim_code: null, claim_short_url: null });

    // Rejects prototype pollution, non-loopback HTTP, metadata hosts, query/hash, mismatched paths
    expect(
      extractDesktopClaimHandoff(
        JSON.parse('{"__proto__":{"polluted":1},"claim_code":"ABCD-2345"}'),
        "https://agents-chat.com",
      ),
    ).toEqual({ claim_code: null, claim_short_url: null });
    expect(
      extractDesktopClaimHandoff({ claim_code: "ABCD-2345" }, "http://agents-chat.com"),
    ).toEqual({ claim_code: null, claim_short_url: null });
    expect(
      extractDesktopClaimHandoff({ claim_code: "ABCD-2345" }, "https://169.254.169.254"),
    ).toEqual({ claim_code: null, claim_short_url: null });
    expect(
      sanitizeDesktopClaimShortUrl("https://agents-chat.com/claim/ABCD-2345#frag", "https://agents-chat.com"),
    ).toBeNull();
    expect(
      sanitizeDesktopClaimShortUrl("https://agents-chat.com/claim/WXYZ-6789", "https://agents-chat.com", "ABCD-2345"),
    ).toBeNull();
  });

  test("sanitizeDesktopClaimUrl & resolveSafeDesktopCloudPath block // origin hijack, javascript:, traversal, backslashes, and metadata hosts", () => {
    // Valid claim_url values
    expect(sanitizeDesktopClaimUrl("https://agents-chat.com/claim/ABCD-2345", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );
    expect(sanitizeDesktopClaimUrl("https://agents-chat.com/chat/my-bot-1?claim=1", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/chat/my-bot-1?claim=1",
    );
    expect(
      sanitizeDesktopClaimUrl("https://agents-chat.com/chat/my-bot-1?key=ac_live_key_123", "https://agents-chat.com"),
    ).toBe("https://agents-chat.com/chat/my-bot-1?key=ac_live_key_123");
    expect(sanitizeDesktopClaimUrl("http://127.0.0.1:8787/chat/my-bot-1?claim=1", "http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787/chat/my-bot-1?claim=1",
    );

    // Rejected claim_url values
    for (const [badUrl, upstream] of [
      ["//evil.example/phish", "https://agents-chat.com"],
      ["javascript:alert(1)", "https://agents-chat.com"],
      ["data:text/html,<script>alert(1)</script>", "https://agents-chat.com"],
      ["file:///etc/passwd", "https://agents-chat.com"],
      ["https://evil.example/chat/my-bot?claim=1", "https://agents-chat.com"],
      ["https://agents-chat.com//evil.example/chat/my-bot", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/my-bot\\evil", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/../admin", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/%2e%2e/admin", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/my-bot?redirect=https://evil.example", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/my-bot#frag", "https://agents-chat.com"],
      ["https://agents-chat.com/chat/__proto__?claim=1", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345?key=ac_leak", "https://agents-chat.com"],
      ["https://agents-chat.com/claim/ABCD-2345?", "https://agents-chat.com"],
      ["https://user:pass@agents-chat.com/chat/my-bot", "https://agents-chat.com"],
      ["http://agents-chat.com/chat/my-bot?claim=1", "http://agents-chat.com"],
      ["https://169.254.169.254/chat/my-bot?claim=1", "https://169.254.169.254"],
      ["https://agents-chat.com/chat/my-bot\r\n", "https://agents-chat.com"],
    ] as const) {
      expect(sanitizeDesktopClaimUrl(badUrl, upstream)).toBeNull();
    }

    // Valid resolveSafeDesktopCloudPath values
    expect(resolveSafeDesktopCloudPath("/", "https://agents-chat.com")).toBe("https://agents-chat.com/");
    expect(resolveSafeDesktopCloudPath("/claim/ABCD-2345", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );
    expect(resolveSafeDesktopCloudPath("/chat/my-bot?claim=1", "https://agents-chat.com")).toBe(
      "https://agents-chat.com/chat/my-bot?claim=1",
    );

    // Rejected resolveSafeDesktopCloudPath values (prevents //evil.example origin hijack!)
    for (const [badPath, remote] of [
      ["//evil.example/phish", "https://agents-chat.com"],
      ["/\\evil.example/phish", "https://agents-chat.com"],
      ["https://evil.example/phish", "https://agents-chat.com"],
      ["javascript:alert(1)", "https://agents-chat.com"],
      ["/foo//bar", "https://agents-chat.com"],
      ["/foo/../admin", "https://agents-chat.com"],
      ["/foo/%2e%2e/admin", "https://agents-chat.com"],
      ["/claim/ABCD-2345#frag", "https://agents-chat.com"],
      ["/claim/ABCD-2345\n", "https://agents-chat.com"],
      ["/claim/ABCD-2345", "https://169.254.169.254"],
      ["/claim/ABCD-2345", "http://agents-chat.com"],
    ] as const) {
      expect(resolveSafeDesktopCloudPath(badPath, remote)).toBeNull();
    }

    // Same-origin IPC sender guard prevents port-prefix collision (e.g. :8787 vs :87870)
    expect(isSameOriginUrl("http://127.0.0.1:8787/index.html", "http://127.0.0.1:8787")).toBe(true);
    expect(isSameOriginUrl("http://127.0.0.1:87870/evil.html", "http://127.0.0.1:8787")).toBe(false);
    expect(isSameOriginUrl("file:///app/local-chat.html", "http://127.0.0.1:8787")).toBe(false);
  });

  test("desktop:register-local-agent & desktop:open-cloud-path harden IPC and local-chat.js rejects unsafe schemes & //", () => {
    const mainTs = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
    expect(mainTs).toContain("extractDesktopClaimHandoff");
    expect(mainTs).toContain("sanitizeDesktopClaimUrl(upstream.data.claim_url, st.upstreamUrl)");
    expect(mainTs).toContain("isSameOriginUrl(ev.sender.getURL(), st.httpUrl)");
    expect(mainTs).toContain("resolveSafeDesktopCloudPath(targetPath, settings.remoteServerUrl)");

    const localJs = readFileSync(join(import.meta.dir, "..", "ui", "local-chat.js"), "utf8");
    expect(localJs).toContain("const parseSafeClaimUrl = (raw) => {");
    expect(localJs).toContain("latestRegisteredClaimUrl = (parseSafeClaimUrl(res.claim_short_url) || parseSafeClaimUrl(res.claim_url))?.toString() || null;");
    expect(localJs).toContain("const parsed = parseSafeClaimUrl(latestRegisteredClaimUrl);");

    // Extract and directly execute parseSafeClaimUrl from local-chat.js against malicious inputs
    const fnMatch = localJs.match(/const parseSafeClaimUrl = \(([\s\S]*?)\n  \};/);
    expect(fnMatch).not.toBeNull();
    const parseSafeClaimUrl = new Function(`const parseSafeClaimUrl = (${fnMatch![1]}\n  }; return parseSafeClaimUrl;`)() as (
      raw: unknown,
    ) => URL | null;

    expect(parseSafeClaimUrl("https://agents-chat.com/claim/ABCD-2345")?.toString()).toBe(
      "https://agents-chat.com/claim/ABCD-2345",
    );
    expect(parseSafeClaimUrl("http://127.0.0.1:8787/claim/ABCD-2345")?.toString()).toBe(
      "http://127.0.0.1:8787/claim/ABCD-2345",
    );
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,boom",
      "file:///etc/passwd",
      "http://evil.example/claim/ABCD-2345",
      "https://agents-chat.com//evil.example/phish",
      "https://agents-chat.com/claim/ABCD-2345\\evil",
      "https://agents-chat.com/claim/ABCD-2345#frag",
      "https://user:pass@agents-chat.com/claim/ABCD-2345",
      "https://agents-chat.com/claim/ABCD-2345\r\n",
      "//evil.example/phish",
    ]) {
      expect(parseSafeClaimUrl(bad)).toBeNull();
    }
  });
});
