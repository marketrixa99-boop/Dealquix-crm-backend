import axios from "axios";
import { z } from "zod";
import { NineanceAgentAssignment } from "../models/NineanceAgentAssignment.js";

const agentIdSchema = z.uuid();
const agentsSchema = z.record(z.string().regex(/^[a-f0-9]{24}$/), agentIdSchema);

export async function getNineanceConfiguration(userId: string) {
  const token = process.env.NINEANCE_ACCESS_TOKEN?.trim();
  const serviceToken = process.env.NINEANCE_SERVICE_TOKEN?.trim();
  if (!token || /\s/.test(token) || (serviceToken && /\s/.test(serviceToken))) return null;
  try {
    const assignment = await NineanceAgentAssignment.findOne({ userId }).select("agentId isActive didNumber").lean();
    let legacyAgentId: string | undefined;
    try {
      const agents = agentsSchema.parse(JSON.parse(process.env.NINEANCE_AGENTS || "{}"));
      legacyAgentId = agents[userId];
    } catch {
      // A malformed legacy map must not block valid database assignments.
    }
    return {
      token,
      serviceToken,
      agentId: assignment ? (assignment.isActive ? assignment.agentId : undefined) : legacyAgentId,
      didNumber: assignment?.isActive ? (assignment.didNumber || undefined) : undefined,
    };
  } catch {
    return null;
  }
}

export type Configuration = NonNullable<Awaited<ReturnType<typeof getNineanceConfiguration>>>;

export async function requestNineanceCall(config: Configuration, agentId: string, number: string, didId?: string) {
  // 9ance expects Indian destination numbers without the +91 country prefix.
  // Keep the CRM's canonical number unchanged; strip 91 only for 12-digit
  // Indian numbers (91 + a 10-digit national number) sent to the provider.
  const providerNumber = /^91\d{10}$/.test(number) ? number.slice(2) : number;
  console.info("[9ance] Click-to-call number formatting.", {
    crmNumberLength: number.length,
    crmNumberHas91Prefix: /^91\d{10}$/.test(number),
    providerNumberLength: providerNumber.length,
    providerNumberHas91Prefix: /^91/.test(providerNumber),
    countryCodeRemoved: providerNumber.length !== number.length,
  });
  // Safe routing diagnostic: do not log full phone numbers or credentials.
  console.info("[9ance] Click-to-call routing diagnostic.", {
    agent_id: agentId,
    customer_number_last4: providerNumber.slice(-4),
    customer_number_length: providerNumber.length,
    caller_did_configured: Boolean(config.didNumber),
    did_id_sent: Boolean(didId),
  });
  const response = await axios.post(
    "https://crmapi.9ance.com/api/telephony/calls/click-to-call/",
    { customer_number: providerNumber, agent_id: agentId, ...(didId && { did_id: didId }) },
    {
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(config.serviceToken && { "X-Service-Token": config.serviceToken }),
      },
      timeout: 15000,
      maxRedirects: 0,
      maxContentLength: 65536,
      validateStatus: () => true,
    },
  );
  // Log only response metadata needed to diagnose provider acceptance. Never log
  // the raw response body because it may contain customer or account information.
  const responseData = response.data && typeof response.data === "object" ? response.data : {};
  console.info("[9ance] Click-to-call response diagnostic.", {
    httpStatus: response.status,
    responseKeys: Object.keys(responseData),
    success: typeof responseData.success === "boolean" ? responseData.success : null,
    status: typeof responseData.status === "string" ? responseData.status : null,
    hasCallId: typeof responseData.call_id === "string" || typeof responseData.id === "string",
    hasProviderCallId: typeof responseData.provider_call_id === "string",
    hasErrorCode: typeof responseData.error_code === "string" || typeof responseData.code === "string",
  });
  // 9ance documents a 200 acknowledgement, but production may return a 202 call record.
  const documentedAck = response.status === 200 && responseData.success === true;
  const acceptedCallRecord = response.status === 202 && responseData.status === "initiated" && responseData.success !== false;
  const callId = agentIdSchema.safeParse(
    documentedAck ? responseData.call_id : acceptedCallRecord ? responseData.id : undefined,
  );
  return {
    status: response.status === 200 && response.data?.success === false ? 400 : response.status,
    callId: callId.success ? callId.data : undefined,
    providerCallId: callId.success ? parseProviderCallId(responseData.provider_call_id) : undefined,
    fromNumber: parseProviderPhoneNumber(responseData.from_number) || parseProviderPhoneNumber(responseData.did_number),
    diagnostics: {
      httpStatus: response.status,
      hasConfirmedSuccess: responseData.success === true,
      hasExplicitFailure: responseData.success === false,
      hasValidCallId: callId.success,
      rateLimited: response.status === 503 && response.data?.provider_error === "rate_limited",
    },
  };
}

export function parseProviderPhoneNumber(value: unknown) {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 32 && /^[+\d*#(). -]+$/.test(normalized) ? normalized : undefined;
}

export function parseProviderCallId(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

type RecordList = Record<string, unknown>[];
type FeedCache = { expiresAt: number; records: Promise<RecordList> };
const feedCache = new Map<string, FeedCache>();

async function getCallFeed(config: Configuration, path: string, ttlMs = 4500): Promise<RecordList> {
  const cacheKey = JSON.stringify([config.token, config.serviceToken || "", path]);
  const cached = feedCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.records;

  const records = axios.get(`https://crmapi.9ance.com/api/telephony/${path}`, {
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(config.serviceToken && { "X-Service-Token": config.serviceToken }),
    },
    timeout: 6000,
    maxRedirects: 0,
    maxContentLength: 2_000_000,
  }).then(({ data }) => {
    const rows = Array.isArray(data) ? data : data?.results;
    if (!Array.isArray(rows)) throw new Error("Unrecognized 9ance call feed");
    return rows.filter((record: unknown) => record !== null && typeof record === "object") as RecordList;
  }).catch((error: unknown) => {
    if (feedCache.get(cacheKey)?.records === records) feedCache.delete(cacheKey);
    throw error;
  });

  for (const [key, entry] of feedCache) if (entry.expiresAt <= Date.now()) feedCache.delete(key);
  feedCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, records });
  return records;
}

/**
 * 9ance dials out from the request's did_id, else the agent's number, else the
 * account default. When neither of the last two exists, name the number here,
 * but only if the account has exactly one active number: never guess which
 * number customers should see.
 */
export async function getFallbackDidId(config: Configuration): Promise<string | undefined> {
  if (config.didNumber) return undefined;
  try {
    const dids = await getCallFeed(config, "dids/", 5 * 60_000);
    const active = dids.filter((did) => did.is_active !== false);
    const hasDefault = active.some((did) => did.is_default === true);
    const only = !hasDefault && active.length === 1 ? agentIdSchema.safeParse(active[0]?.id) : undefined;
    const didId = only?.success ? only.data : undefined;
    console.info("[9ance] Caller number lookup.", { activeCount: active.length, hasDefault, usingOnlyNumber: Boolean(didId) });
    return didId;
  } catch {
    // The caller number is best effort; 9ance still decides whether to accept the call.
    console.warn("[9ance] Could not read caller numbers.");
    return undefined;
  }
}

export async function findNineanceCall(
  config: Configuration,
  externalCallId: string,
  providerCallId?: string,
  customerNumber?: string,
) {
  const matches = (row: Record<string, unknown>) =>
    row.id === externalCallId ||
    row.call_uuid === externalCallId ||
    row.call_id === externalCallId ||
    (!!providerCallId && row.provider_call_id != null && String(row.provider_call_id) === String(providerCallId));

  const results = await Promise.allSettled([
    getCallFeed(config, "calls/live/", 4500),
    getCallFeed(config, "calls/?page=1&page_size=100&sync=1", 10_000),
  ]);
  const live = results[0].status === "fulfilled" ? results[0].value.find(matches) : undefined;
  const history = results[1].status === "fulfilled" ? results[1].value.find(matches) : undefined;
  if (history?.ended_at) return history;
  if (live) return live;
  if (history) return history;
  if (results.some((result) => result.status === "rejected")) throw new Error("9ance call feed unavailable");
  // The account has more calls than one history page holds, so also ask for
  // this customer's calls. No `since` filter: it could drop records that do not
  // have a start time yet.
  let phoneSearchCount: number | null = null;
  if (customerNumber) {
    const query = new URLSearchParams({ phone: customerNumber.slice(-10), page: "1", page_size: "100", sync: "1" });
    const rows = await getCallFeed(config, `calls/?${query}`, 10_000);
    const found = rows.find(matches);
    if (found) return found;
    phoneSearchCount = rows.length;
  }
  const liveCount = results[0].status === "fulfilled" ? results[0].value.length : null;
  const historyRows = results[1].status === "fulfilled" ? results[1].value : undefined;
  console.warn("[9ance] Call not found in live or synced history feed.", {
    hasExternalCallId: Boolean(externalCallId),
    hasProviderCallId: Boolean(providerCallId),
    liveCount,
    historyCount: historyRows?.length ?? null,
    historyFirstStartedAt: historyRows?.[0]?.started_at ?? null,
    historyLastStartedAt: historyRows?.at(-1)?.started_at ?? null,
    phoneSearchCount,
    sampleKeys: historyRows?.[0] ? Object.keys(historyRows[0]) : [],
  });
  return undefined;
}

const sipUsername = z.string().min(1).max(100);
const secureWebSocketUrl = z.string().url().refine((value) => value.startsWith("wss://"), "SIP WebSocket must use secure WSS");

export function isBrowserPhoneAgent(agentId?: string) {
  // Every actively assigned 9ance agent can attempt the official per-agent
  // browser-dialer configuration endpoint. That endpoint decides readiness.
  return Boolean(agentId);
}

const browserDialerConfig = z.object({
  // The primary dialer endpoint uses ready; the alternative softphone endpoint
  // uses enabled plus web_dialer_enabled/browser_phone.
  ready: z.boolean().optional(),
  enabled: z.boolean().optional(),
  web_dialer_enabled: z.boolean().optional(),
  browser_phone: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  blockers: z.array(z.string()).default([]),
  mode: z.string().optional(),
  provider: z.string().optional(),
  agent: z.object({ id: z.uuid() }).passthrough().optional(),
  agent_id: z.uuid().optional(),
  sip: z.object({
    username: sipUsername,
    password: z.string().min(1).max(512),
    uri: z.string().min(1).max(255).refine((value) => value.startsWith("sip:"), "Invalid SIP URI"),
    // The softphone-config shape may omit server; SIP.js uses the supplied URI
    // and WebSocket URL, so this field is not required by the browser client.
    server: z.string().min(1).max(255).optional(),
    display_name: z.string().optional(),
  }).passthrough().optional(),
  ws: z.object({ url: secureWebSocketUrl }).passthrough().optional(),
  ice: z.object({
    stun: z.array(z.string().min(1)).default([]),
    turn: z.array(z.unknown()).default([]),
  }).passthrough().optional(),
}).passthrough();

export type BrowserPhoneResult =
  | { ready: false; blockers: string[]; providerStatus?: number }
  | { ready: true; phone: { username: string; password: string; aor: string; websocket: string; iceServers: RTCIceServer[] } };

export async function getBrowserPhone(config: Configuration): Promise<BrowserPhoneResult> {
  if (!config.agentId) {
    return { ready: false, blockers: ["agent_assignment_missing"] };
  }
  // Try both documented per-agent endpoints. Never return credentials unless the
  // provider confirms that the returned agent is the CRM user's assigned agent.
  const endpoints = [
    "/api/telephony/dialer/config/",
    "/api/telephony/agents/me/softphone-config/",
  ];
  const blockers: string[] = [];
  for (const path of endpoints) {
    try {
      const response = await axios.get(`https://crmapi.9ance.com${path}`, {
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(config.serviceToken && { "X-Service-Token": config.serviceToken }),
        },
        timeout: 8000,
        maxRedirects: 0,
        maxContentLength: 65536,
        validateStatus: () => true,
      });
      if (response.status < 200 || response.status >= 300) {
        console.warn("[9ance] Browser dialer endpoint returned a non-success status.", {
          endpoint: path,
          httpStatus: response.status,
          responseKeys: response.data && typeof response.data === "object" ? Object.keys(response.data) : [],
        });
        blockers.push("provider_request_failed");
        continue;
      }
      const parsed = browserDialerConfig.safeParse(response.data);
      if (!parsed.success) {
        console.warn("[9ance] Browser dialer response did not match the documented schema.", {
          endpoint: path,
          responseKeys: response.data && typeof response.data === "object" ? Object.keys(response.data) : [],
          validationIssues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            code: issue.code,
          })),
        });
        blockers.push("provider_response_invalid");
        continue;
      }
      const data = parsed.data;
      const ready = data.ready ?? data.enabled ?? false;
      const browserPhoneDisabled =
        data.web_dialer_enabled === false ||
        data.browser_phone === false;
      if (!ready || browserPhoneDisabled || data.blockers.length > 0) {
        console.warn("[9ance] Browser dialer is not ready for the provider agent.", {
          endpoint: path,
          blockers: data.blockers,
          enabled: data.enabled ?? null,
          webDialerEnabled: data.web_dialer_enabled ?? null,
          browserPhoneEnabled: typeof data.browser_phone === "boolean" ? data.browser_phone : null,
          mode: data.mode ?? null,
        });
        blockers.push(...data.blockers);
        continue;
      }
      if (data.mode && data.mode !== "sip") {
        console.warn("[9ance] Browser dialer returned an unsupported mode.", {
          endpoint: path,
          mode: data.mode ?? null,
        });
        blockers.push("unsupported_dialer_mode");
        continue;
      }
      const returnedAgentId = data.agent?.id ?? data.agent_id;
      if (!returnedAgentId || returnedAgentId !== config.agentId) {
        console.warn("[9ance] Browser dialer agent identity did not match the CRM assignment.", {
          endpoint: path,
          expectedAgentIdSuffix: config.agentId.slice(-6),
          providerAgentIdSuffix: returnedAgentId?.slice(-6) ?? null,
          providerAgentIdPresent: Boolean(returnedAgentId),
        });
        blockers.push("agent_identity_mismatch");
        continue;
      }
      if (!data.sip || !data.ws) {
        blockers.push("sip_configuration_incomplete");
        continue;
      }
      const { sip, ws, ice } = data;
      return {
        ready: true,
        phone: {
          username: sip.username,
          password: sip.password,
          aor: sip.uri,
          websocket: ws.url,
          iceServers: [
            ...(ice?.stun || []).map((urls) => ({ urls })),
            ...(ice?.turn || []).filter((entry): entry is RTCIceServer => typeof entry === "object" && entry !== null),
          ],
        },
      };
    } catch {
      blockers.push("provider_request_failed");
    }
  }
  return { ready: false, blockers: [...new Set(blockers.length ? blockers : ["provider_request_failed"])] };
}

export async function setNineanceAgentReady(config: Configuration, agentId: string) {
  const response = await axios.post(
    `https://crmapi.9ance.com/api/telephony/agents/${agentId}/status/`,
    { status: "ready" },
    {
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(config.serviceToken && { "X-Service-Token": config.serviceToken }),
      },
      timeout: 10000,
      maxRedirects: 0,
      maxContentLength: 65536,
      validateStatus: () => true,
    },
  );
  console.info("[9ance] Set agent ready.", {
    httpStatus: response.status,
    agentIdSuffix: agentId.slice(-6),
    success: response.status >= 200 && response.status < 300,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`9ance agent status update failed with HTTP ${response.status}`);
  }
  return response.status;
}
