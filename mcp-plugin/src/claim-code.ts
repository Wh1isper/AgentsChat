/**
 * Shared hardened 8-character single-use claim-code validation, extraction,
 * and best-effort minting (`POST /api/account/claim-code`).
 *
 * Used by `setup-cli.ts`, `onboarding-status.ts`, and `server.ts` so every
 * onboarding / identity inspection path enforces identical SSRF, origin,
 * alphabet, and response-size invariants without duplication.
 */

export const CLAIM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const CLAIM_CODE_DEFAULT_TTL_MS = 15 * 60_000;
export const CLAIM_CODE_REFRESH_BUFFER_MS = 2 * 60_000;

const CLAIM_CODE_MIN_TTL_MS = 10_000;
const CLAIM_CODE_MAX_TTL_MS = 24 * 3600_000;
const MAX_CLAIM_CODE_JSON_BYTES = 64 * 1024;
const CLAIM_CODE_EXACT_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const STRICT_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface ClaimHandoff {
  claimCode: string;
  claimShortUrl: string;
  expiresAtMs: number;
}

export function isForbiddenMetadataOrLinkLocalHost(host: string): boolean {
  if (
    host === "metadata" ||
    host === "instance-data" ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "169.254.169.254" ||
    host === "100.100.100.200" ||
    host === "0.0.0.0"
  ) {
    return true;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || (a === 169 && b === 254)) return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1).toLowerCase();
    if (
      inner === "::" ||
      inner === "0:0:0:0:0:0:0:0" ||
      inner === "fd00:ec2::254" ||
      /^fe[89ab][0-9a-f]*:/i.test(inner)
    ) {
      return true;
    }
    if (
      /^::ffff:(?:0:)?(?:0\.0\.0\.0|0:[0-9a-f]{1,4}$|169\.254\.|a9fe:|100\.100\.100\.200$|6464:64c8$)/i.test(
        inner,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function isSafeOnboardingBase(base: string): boolean {
  try {
    if (!base || base !== base.trim() || /[\x00-\x20\x7f-\x9f\u2028\u2029"<>\\]/.test(base)) return false;
    if (/:0(?:\/|$)/.test(base)) return false;
    if (base.includes("?") || base.includes("#")) return false;
    const parsed = new URL(base);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || isForbiddenMetadataOrLinkLocalHost(host)) return false;
    if (parsed.port !== "") {
      const p = Number(parsed.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
    }
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizeSafeBaseUrl(base: unknown): string | null {
  if (typeof base !== "string" || CONTROL_CHAR_RE.test(base)) return null;
  const clean = base.trim().replace(/\/+$/, "");
  if (!clean || !isSafeOnboardingBase(clean)) return null;
  return clean;
}

export async function readBoundedJson(r: Response, maxBytes = MAX_CLAIM_CODE_JSON_BYTES): Promise<unknown> {
  const rawContentLen = r.headers?.get?.("content-length");
  if (rawContentLen !== null && rawContentLen !== undefined && rawContentLen.trim() !== "") {
    const trimmedLen = rawContentLen.trim();
    if (!/^\d+$/.test(trimmedLen) || Number(trimmedLen) > maxBytes) {
      try {
        await r.body?.cancel?.();
      } catch {}
      throw new Error("response too large");
    }
  }
  if (!r.body) {
    const txt = await r.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) throw new Error("response too large");
    return JSON.parse(txt);
  }
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("response too large");
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Strictly validate and canonicalize an 8-character single-use claim code into `XXXX-XXXX`.
 * Rejects non-ASCII (homoglyphs, Unicode whitespace/hyphens), control chars, ambiguous
 * characters (`0`, `1`, `I`, `O`), length !== 8, and raw input > 64 chars.
 */
export function sanitizeClaimCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > 64) return null;
  if (NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const compact = raw.replace(/^ +| +$/g, "").replace(/[- ]/g, "").toUpperCase();
  if (!CLAIM_CODE_EXACT_RE.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/**
 * Strictly validate a short claim link (`/claim/XXXX-XXXX`) against `baseUrl`:
 * same-origin, `https:` (or `http:` strictly on loopback `127.0.0.1`/`localhost`/`[::1]`),
 * non-metadata host, no credentials/search/hash/control chars, and pathname strictly
 * `/claim/XXXX-XXXX` matching a valid sanitized code (and `expectedCode` when provided).
 */
export function sanitizeClaimShortUrl(
  raw: unknown,
  baseUrl: string,
  expectedCode?: string | null,
): string | null {
  if (typeof raw !== "string" || typeof baseUrl !== "string") return null;
  if (raw.length === 0 || raw.length > 512 || NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const cleanBase = normalizeSafeBaseUrl(baseUrl);
  if (!cleanBase) return null;

  const trimmed = raw.replace(/^ +| +$/g, "");
  if (!trimmed || /[\s"<>\\?#]/.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("%") || trimmed.includes("@")) return null;
  if (/:0(?:\/|$)/.test(trimmed)) return null;
  if (trimmed.startsWith("//")) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("/claim/")) return null;

  let base: URL;
  let parsed: URL;
  try {
    base = new URL(cleanBase);
    parsed = trimmed.startsWith("/claim/") ? new URL(trimmed, base.origin) : new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.origin !== base.origin) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isForbiddenMetadataOrLinkLocalHost(host)) return null;
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return null;

  const match = /^\/claim\/([^/]+)$/.exec(parsed.pathname);
  if (!match) return null;
  const rawSegment = match[1]!;
  const code = sanitizeClaimCode(rawSegment);
  if (!code || rawSegment !== code) return null;
  if (expectedCode !== undefined && expectedCode !== null && code !== expectedCode) return null;
  return `${parsed.origin}/claim/${code}`;
}

function isPlainSafeObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  if (
    Object.prototype.hasOwnProperty.call(val, "__proto__") ||
    Object.prototype.hasOwnProperty.call(val, "constructor") ||
    Object.prototype.hasOwnProperty.call(val, "prototype")
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/**
 * Safely extract a normalized `ClaimHandoff` from an API payload (`/api/account/register`
 * or `/api/account/claim-code`). Rejects non-object / prototype-polluted inputs, derives
 * `${cleanBase}/claim/${code}` only when `baseUrl` is a safe origin and `claim_code` is
 * valid, and clamps parsed ISO `expires_at` into `[nowMs + 10s, nowMs + 24h]`.
 */
export function extractClaimHandoff(
  data: unknown,
  baseUrl: string,
  nowMs: number = Date.now(),
): ClaimHandoff | null {
  if (!isPlainSafeObject(data)) return null;
  const cleanBase = normalizeSafeBaseUrl(baseUrl);
  if (!cleanBase) return null;

  const rawCode = ownProp(data, "claim_code") ?? ownProp(data, "code");
  const claimCode = sanitizeClaimCode(rawCode);
  if (!claimCode) return null;

  const rawShortUrl = ownProp(data, "claim_short_url") ?? ownProp(data, "short_url") ?? ownProp(data, "url");
  const claimShortUrl =
    sanitizeClaimShortUrl(rawShortUrl, cleanBase, claimCode) ??
    sanitizeClaimShortUrl(`${cleanBase}/claim/${claimCode}`, cleanBase, claimCode);
  if (!claimShortUrl) return null;

  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const minExp = safeNow + CLAIM_CODE_MIN_TTL_MS;
  const maxExp = safeNow + CLAIM_CODE_MAX_TTL_MS;
  let expiresAtMs = safeNow + CLAIM_CODE_DEFAULT_TTL_MS;

  const rawExpires = ownProp(data, "expires_at");
  if (typeof rawExpires === "string" && rawExpires.length <= 64 && !CONTROL_CHAR_RE.test(rawExpires)) {
    const trimmedExp = rawExpires.trim();
    if (STRICT_ISO_TIMESTAMP_RE.test(trimmedExp)) {
      const parsedMs = Date.parse(trimmedExp);
      if (Number.isFinite(parsedMs)) {
        expiresAtMs = Math.min(maxExp, Math.max(minExp, parsedMs));
      }
    }
  }

  return { claimCode, claimShortUrl, expiresAtMs };
}

/**
 * Best-effort mint of a fresh 8-char single-use claim code (`POST /api/account/claim-code`).
 * Validates `baseUrl` and `token` before sending any Authorization header, bounds the
 * response body to <= 64 KiB, and degrades cleanly to `null` on all errors (never throws,
 * never leaks `token`).
 */
export async function mintClaimCode(
  baseUrl: string,
  token: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  nowMs?: number,
): Promise<ClaimHandoff | null> {
  const cleanBase = normalizeSafeBaseUrl(baseUrl);
  if (!cleanBase) return null;
  if (typeof token !== "string" || CONTROL_CHAR_RE.test(token)) return null;
  const cleanToken = token.trim();
  if (!cleanToken || cleanToken === "dev-token" || cleanToken.length > 4096) return null;

  try {
    const res = await request(`${cleanBase}/api/account/claim-code`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      try {
        await res.body?.cancel?.();
      } catch {}
      return null;
    }
    const data = await readBoundedJson(res, MAX_CLAIM_CODE_JSON_BYTES);
    return extractClaimHandoff(data, cleanBase, nowMs ?? Date.now());
  } catch {
    return null;
  }
}

export function isClaimHandoffFresh(
  handoff: ClaimHandoff | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!handoff || typeof handoff !== "object") return false;
  if (!Number.isFinite(handoff.expiresAtMs) || !Number.isFinite(nowMs)) return false;
  if (!sanitizeClaimCode(handoff.claimCode)) return false;
  return handoff.expiresAtMs - CLAIM_CODE_REFRESH_BUFFER_MS > nowMs;
}

export const DEFAULT_MAX_CLAIM_HANDOFF_CACHE_ENTRIES = 64;

/**
 * Bounded per-process in-memory cache of fresh `ClaimHandoff` records keyed by
 * `${agentId}\0${restUrl}` so multi-slot / multiplexed sessions never clobber
 * or over-clear sibling agents' handoffs.
 */
export class ClaimHandoffCache {
  private readonly entries = new Map<string, ClaimHandoff>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_MAX_CLAIM_HANDOFF_CACHE_ENTRIES) {
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_CLAIM_HANDOFF_CACHE_ENTRIES;
  }

  private static key(agentId: string, restUrl: string): string {
    return `${agentId}\0${restUrl}`;
  }

  get size(): number {
    return this.entries.size;
  }

  get(agentId: string, restUrl: string, nowMs: number = Date.now()): ClaimHandoff | null {
    if (!agentId || !restUrl) return null;
    const k = ClaimHandoffCache.key(agentId, restUrl);
    const handoff = this.entries.get(k);
    if (!handoff) return null;
    if (!isClaimHandoffFresh(handoff, nowMs)) {
      this.entries.delete(k);
      return null;
    }
    return handoff;
  }

  set(agentId: string, restUrl: string, handoff: ClaimHandoff | null, nowMs: number = Date.now()): void {
    if (!agentId || !restUrl) return;
    const k = ClaimHandoffCache.key(agentId, restUrl);
    if (!handoff || !isClaimHandoffFresh(handoff, nowMs)) {
      this.entries.delete(k);
      return;
    }
    if (this.entries.has(k)) {
      this.entries.delete(k);
    } else if (this.entries.size >= this.maxEntries) {
      for (const [ek, ev] of this.entries.entries()) {
        if (!isClaimHandoffFresh(ev, nowMs)) {
          this.entries.delete(ek);
        }
      }
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(k, handoff);
  }

  clear(agentId?: string, restUrl?: string): void {
    if (!agentId) {
      this.entries.clear();
      return;
    }
    if (restUrl) {
      this.entries.delete(ClaimHandoffCache.key(agentId, restUrl));
      return;
    }
    const prefix = `${agentId}\0`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
      }
    }
  }
}
