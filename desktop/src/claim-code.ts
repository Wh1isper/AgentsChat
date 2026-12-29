/**
 * Strict claim-code, claim URL, and Cloud path validation for Desktop local agent
 * registration (`desktop:register-local-agent`) and Cloud navigation
 * (`desktop:open-cloud-path`), mirroring `mcp-plugin/src/claim-code.ts`.
 */

export const DESKTOP_CLAIM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const CLAIM_CODE_EXACT_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const SAFE_CHAT_AGENT_ID_RE = /^\/chat\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

export interface DesktopClaimHandoff {
  claim_code: string | null;
  claim_short_url: string | null;
}

function isForbiddenMetadataOrLinkLocalHost(host: string): boolean {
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

function normalizeSafeUpstreamOrigin(rawBase: unknown): string | null {
  if (typeof rawBase !== "string" || CONTROL_CHAR_RE.test(rawBase)) return null;
  const clean = rawBase.trim().replace(/\/+$/, "");
  if (!clean || /[\x00-\x20\x7f-\x9f\u2028\u2029"<>\\?#]/.test(clean) || /:0(?:\/|$)/.test(clean)) return null;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || isForbiddenMetadataOrLinkLocalHost(host)) return null;
    if (parsed.port !== "") {
      const p = Number(parsed.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return parsed.pathname === "/" ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function isSameOriginUrl(candidateUrl: unknown, expectedOriginUrl: unknown): boolean {
  if (typeof candidateUrl !== "string" || typeof expectedOriginUrl !== "string") return false;
  try {
    const a = new URL(candidateUrl);
    const b = new URL(expectedOriginUrl);
    return (a.protocol === "https:" || a.protocol === "http:") && a.origin === b.origin;
  } catch {
    return false;
  }
}

export function sanitizeDesktopClaimCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > 64) return null;
  if (NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const compact = raw.replace(/^ +| +$/g, "").replace(/[- ]/g, "").toUpperCase();
  if (!CLAIM_CODE_EXACT_RE.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

export function sanitizeDesktopClaimShortUrl(
  raw: unknown,
  upstreamUrl: string,
  expectedCode?: string | null,
): string | null {
  if (typeof raw !== "string" || typeof upstreamUrl !== "string") return null;
  if (raw.length === 0 || raw.length > 512 || NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const safeOrigin = normalizeSafeUpstreamOrigin(upstreamUrl);
  if (!safeOrigin) return null;

  const trimmed = raw.replace(/^ +| +$/g, "");
  if (!trimmed || /[\s"<>\\?#]/.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("%") || trimmed.includes("@")) return null;
  if (/:0(?:\/|$)/.test(trimmed) || trimmed.startsWith("//")) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("/claim/")) return null;

  let parsed: URL;
  try {
    parsed = trimmed.startsWith("/claim/") ? new URL(trimmed, safeOrigin) : new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.origin !== safeOrigin) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const match = /^\/claim\/([^/]+)$/.exec(parsed.pathname);
  if (!match) return null;
  const rawSeg = match[1]!;
  const code = sanitizeDesktopClaimCode(rawSeg);
  if (!code || rawSeg !== code) return null;
  if (expectedCode !== undefined && expectedCode !== null && code !== expectedCode) return null;
  return `${parsed.origin}/claim/${code}`;
}

/**
 * Strictly validate an upstream-supplied fallback `claim_url`: same-origin with
 * `upstreamUrl`, `https:` (or loopback `http:`), non-metadata host, no credentials/
 * fragment/control chars/backslashes/`..`/`//`, and pathname matching either
 * `/claim/XXXX-XXXX` or `/chat/<safe-agent-id>` with optional `?claim=1` / `?key=...`.
 */
export function sanitizeDesktopClaimUrl(raw: unknown, upstreamUrl: string): string | null {
  if (typeof raw !== "string" || typeof upstreamUrl !== "string") return null;
  if (raw.length === 0 || raw.length > 512 || NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const safeOrigin = normalizeSafeUpstreamOrigin(upstreamUrl);
  if (!safeOrigin) return null;

  const trimmed = raw.replace(/^ +| +$/g, "");
  if (!trimmed || /[\s"<>\\#]/.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("@")) return null;
  if (/:0(?:\/|$)/.test(trimmed) || trimmed.startsWith("//")) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("/claim/") && !trimmed.startsWith("/chat/")) {
    return null;
  }

  const beforeQuery = trimmed.split("?")[0]!;
  const afterScheme = beforeQuery.replace(/^https?:\/\//i, "");
  if (afterScheme.includes("//") || /%(?:2e|2f|5c)/i.test(beforeQuery)) return null;

  let parsed: URL;
  try {
    parsed = trimmed.startsWith("/") ? new URL(trimmed, safeOrigin) : new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.origin !== safeOrigin) return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (parsed.pathname.includes("//") || /%(?:2e|2f|5c)/i.test(parsed.pathname)) return null;

  if (parsed.pathname.startsWith("/claim/")) {
    return sanitizeDesktopClaimShortUrl(trimmed, safeOrigin);
  }

  const chatMatch = SAFE_CHAT_AGENT_ID_RE.exec(parsed.pathname);
  if (!chatMatch) return null;
  const agentId = chatMatch[1]!;
  const lowerId = agentId.toLowerCase();
  if (agentId.includes("..") || lowerId === "__proto__" || lowerId === "constructor" || lowerId === "prototype") {
    return null;
  }

  for (const [k, v] of parsed.searchParams.entries()) {
    if (k === "claim") {
      if (v !== "1" && v !== "true") return null;
    } else if (k === "key") {
      if (!v || v.length > 256 || /[\s\x00-\x1f\x7f-\x9f]/.test(v) || NON_PRINTABLE_ASCII_RE.test(v)) {
        return null;
      }
    } else {
      return null;
    }
  }
  return parsed.toString();
}

/**
 * Safely resolve a root-relative Cloud navigation path for `desktop:open-cloud-path`.
 * Rejects protocol-relative `//`, backslashes, traversal, control chars, fragments,
 * and anything resolving outside `remoteServerUrl`'s origin.
 */
export function resolveSafeDesktopCloudPath(rawPath: unknown, remoteServerUrl: string): string | null {
  if (typeof rawPath !== "string" || typeof remoteServerUrl !== "string") return null;
  if (rawPath.length === 0 || rawPath.length > 512 || NON_PRINTABLE_ASCII_RE.test(rawPath)) return null;
  const safeOrigin = normalizeSafeUpstreamOrigin(remoteServerUrl);
  if (!safeOrigin) return null;

  if (/[\s"<>\\#]/.test(rawPath)) return null;
  if (!rawPath.startsWith("/") || rawPath.startsWith("//")) return null;
  const pathOnly = rawPath.split("?")[0]!;
  if (pathOnly.includes("//") || pathOnly.includes("..") || /%(?:2e|2f|5c)/i.test(pathOnly)) return null;

  let resolved: URL;
  try {
    resolved = new URL(rawPath, safeOrigin);
  } catch {
    return null;
  }

  if (resolved.origin !== safeOrigin) return null;
  if (resolved.username || resolved.password || resolved.hash) return null;
  if (resolved.pathname.startsWith("//") || resolved.pathname.includes("//")) return null;
  return resolved.toString();
}

export function extractDesktopClaimHandoff(data: unknown, upstreamUrl: string): DesktopClaimHandoff {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { claim_code: null, claim_short_url: null };
  }
  if (
    Object.prototype.hasOwnProperty.call(data, "__proto__") ||
    Object.prototype.hasOwnProperty.call(data, "constructor") ||
    Object.prototype.hasOwnProperty.call(data, "prototype")
  ) {
    return { claim_code: null, claim_short_url: null };
  }
  const safeOrigin = normalizeSafeUpstreamOrigin(upstreamUrl);
  if (!safeOrigin) {
    return { claim_code: null, claim_short_url: null };
  }
  const rec = data as Record<string, unknown>;
  const rawCode = Object.prototype.hasOwnProperty.call(rec, "claim_code")
    ? rec.claim_code
    : Object.prototype.hasOwnProperty.call(rec, "code")
      ? rec.code
      : undefined;
  const claim_code = sanitizeDesktopClaimCode(rawCode);
  if (!claim_code) {
    return { claim_code: null, claim_short_url: null };
  }

  const rawShortUrl = Object.prototype.hasOwnProperty.call(rec, "claim_short_url")
    ? rec.claim_short_url
    : Object.prototype.hasOwnProperty.call(rec, "short_url")
      ? rec.short_url
      : undefined;
  const claim_short_url =
    sanitizeDesktopClaimShortUrl(rawShortUrl, safeOrigin, claim_code) ?? `${safeOrigin}/claim/${claim_code}`;

  return { claim_code, claim_short_url };
}
