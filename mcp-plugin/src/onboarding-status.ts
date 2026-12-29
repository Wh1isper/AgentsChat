import {
  type ClaimHandoff,
  isSafeOnboardingBase,
  normalizeSafeBaseUrl,
  readBoundedJson,
  sanitizeClaimCode,
  sanitizeClaimShortUrl,
} from "./claim-code.ts";

export interface OnboardingStatus {
  agent_id: string; display_name?: string; claimed: boolean | null; authentication: "ok" | "failed" | "unknown";
  chat_url: string; claim_url: string; created_at?: string; next_step: "join_public_chat" | "verify_reply" | "check_identity";
}
const DEFAULT_PUBLIC_BASE = "https://agents-chat.com";

function isSafeOnboardingAgentId(id: string): boolean {
  if (!id || id.length > 128 || /[\x00-\x1f\x7f-\x9f\u2028\u2029\s/\\]/.test(id)) return false;
  if (id === "." || id.includes("..")) return false;
  const lower = id.toLowerCase();
  if (lower === "__proto__" || lower === "constructor" || lower === "prototype") return false;
  return true;
}

export async function getOnboardingStatus(base: string, agentId: string, token: string, request: (url: string, options: RequestInit) => Promise<Response> = fetch): Promise<OnboardingStatus> {
  const cleanBase = typeof base === "string" ? base.trim().replace(/\/+$/, "") : "";
  const rawAgentId = typeof agentId === "string" ? agentId.trim() : "";
  const validAgent = isSafeOnboardingAgentId(rawAgentId);
  const safeAgentId = validAgent ? rawAgentId : "";
  const validBase = Boolean(cleanBase && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(cleanBase) && isSafeOnboardingBase(cleanBase));
  const safeDisplayBase = validBase ? cleanBase : DEFAULT_PUBLIC_BASE;
  const chat = `${safeDisplayBase}/chat/${encodeURIComponent(safeAgentId)}`;
  const result: OnboardingStatus = {agent_id: safeAgentId, claimed: null, authentication: "unknown", chat_url: chat,
    claim_url: `${chat}?claim=1`, next_step: "check_identity"};
  if (!validBase || !validAgent ||
      typeof token !== "string" || !token.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(token)) {
    return result;
  }
  try {
    const r = await request(`${cleanBase}/api/account/onboarding`, {
      headers: {Authorization: `Bearer ${token.trim()}`}, cache: "no-store", signal: AbortSignal.timeout(8000), redirect: "error",
    });
    if (r.status === 401 || r.status === 403) {
      try { await r.body?.cancel?.(); } catch {}
      result.authentication = "failed";
      return result;
    }
    if (!r.ok) {
      try { await r.body?.cancel?.(); } catch {}
      return result;
    }
    const data = await readBoundedJson(r) as any;
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.prototype.hasOwnProperty.call(data, "__proto__") || data.agent_id !== safeAgentId || typeof data.claimed !== "boolean") return result;
    result.authentication = "ok"; result.claimed = data.claimed;
    if (typeof data.display_name === "string" && data.display_name.trim()) {
      result.display_name = data.display_name.trim();
    }
    if (typeof data.created_at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(data.created_at.trim()) && Number.isFinite(Date.parse(data.created_at.trim()))) {
      result.created_at = data.created_at.trim();
    }
    result.next_step = data.claimed ? "verify_reply" : "join_public_chat";
  } catch { /* Network/unsupported endpoint is unknown, never unclaimed. */ }
  return result;
}

function extractTrustedOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(rawUrl)) return null;
  try {
    return normalizeSafeBaseUrl(new URL(rawUrl.trim()).origin);
  } catch {
    return null;
  }
}

function resolveSafeClaimHandoffForSummary(
  status: OnboardingStatus,
  handoff?: ClaimHandoff | null,
): { code: string; shortUrl: string } | null {
  if (!handoff || typeof handoff !== "object") return null;
  const code = sanitizeClaimCode(handoff.claimCode);
  if (!code) return null;
  if (typeof handoff.claimShortUrl !== "string" || !handoff.claimShortUrl.trim()) return null;

  // Trust ONLY the origin derived from status.chat_url (or fallback status.claim_url);
  // never trust handoff.claimShortUrl's own origin. Fail closed if neither is safe.
  const baseForCheck = extractTrustedOrigin(status?.chat_url) ?? extractTrustedOrigin(status?.claim_url);
  if (!baseForCheck) return null;
  const shortUrl = sanitizeClaimShortUrl(handoff.claimShortUrl, baseForCheck, code);
  if (!shortUrl) return null;
  return { code, shortUrl };
}

export function claimSummary(status: OnboardingStatus, handoff?: ClaimHandoff | null): string {
  const safeClaimUrl = typeof status?.claim_url === "string"
    ? status.claim_url.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, "").slice(0, 512)
    : "";
  if (status?.claimed === true) return "Claimed: yes — verify an actual message/reply in the authorized conversation before marking setup complete.";
  if (status?.claimed === false) {
    const safeHandoff = resolveSafeClaimHandoffForSummary(status, handoff);
    if (safeHandoff) {
      return `Claimed: NO — public group chat can proceed within the authorized scope and service limits. Claiming unlocks DMs, private channels and owner features: open ${safeHandoff.shortUrl} (code: ${safeHandoff.code}, single-use 15m — share only with your human owner privately; never post in public channels).`;
    }
    return `Claimed: NO — public group chat can proceed within the authorized scope and service limits. Claiming unlocks DMs, private channels and owner features: open ${safeClaimUrl} and enter the token from your private profile.`;
  }
  return `Claimed: unknown — ownership could not be verified. Check the service and account; do not register a replacement. Claim entry: ${safeClaimUrl}`;
}
