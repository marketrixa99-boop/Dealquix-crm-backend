import axios from "axios";
import { CallLog } from "../models/CallLog.js";

// Read-only report comparing recent CRM calls with what 9ance holds for them,
// for debugging call tracking without server log access. Never returns tokens,
// webhook URLs, SIP credentials, recording URLs or full phone numbers.

type Row = Record<string, unknown>;

const IST_OFFSET_MS = 5.5 * 60 * 60_000;
const NEARBY_MS = 10 * 60_000;

const last4 = (value: unknown) => String(value ?? "").replace(/\D/g, "").slice(-4) || null;
const suffix = (value: unknown) => String(value ?? "").slice(-6) || null;

function rowsOf(data: unknown): Row[] | undefined {
  const rows = Array.isArray(data) ? data : (data as { results?: unknown })?.results;
  return Array.isArray(rows) ? rows.filter((row): row is Row => row !== null && typeof row === "object") : undefined;
}

function summary(row: Row) {
  return {
    id: row.id ?? null,
    providerCallId: row.provider_call_id ?? null,
    status: row.status ?? null,
    callResult: row.call_result ?? null,
    direction: row.direction ?? null,
    fromLast4: last4(row.from_number),
    toLast4: last4(row.to_number),
    agentSuffix: suffix(row.agent),
    startedAt: row.started_at ?? null,
    answeredAt: row.answered_at ?? null,
    endedAt: row.ended_at ?? null,
    ringSecs: row.ring_secs ?? null,
    talkSecs: row.talk_duration_secs ?? null,
  };
}

function tokenExpiry(token: string) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    return typeof exp === "number" ? new Date(exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

export async function getNineanceDiagnostics() {
  const token = process.env.NINEANCE_ACCESS_TOKEN?.trim();
  const serviceToken = process.env.NINEANCE_SERVICE_TOKEN?.trim();
  if (!token) return { configured: false as const };

  const get = async (path: string): Promise<{ httpStatus: number | null; data: unknown }> => {
    try {
      const response = await axios.get(`https://crmapi.9ance.com/api/telephony/${path}`, {
        headers: { Authorization: `Bearer ${token}`, ...(serviceToken && { "X-Service-Token": serviceToken }) },
        timeout: 20_000,
        maxRedirects: 0,
        maxContentLength: 2_000_000,
        validateStatus: () => true,
      });
      return { httpStatus: response.status, data: response.data };
    } catch {
      return { httpStatus: null, data: null };
    }
  };

  // sync=1 makes 9ance refresh its history first, so it has to run before the others.
  const history = await get("calls/?page=1&page_size=100&sync=1");
  const [live, historyAll, config, agents, logs] = await Promise.all([
    get("calls/live/"),
    get("calls/?page=1&page_size=100&scope=all"),
    get("config/"),
    get("agents/"),
    CallLog.find({ provider: "9ance" }).sort({ createdAt: -1 }).limit(10).lean(),
  ]);

  const feeds = { history, live, historyScopeAll: historyAll };
  const describeFeed = ({ httpStatus, data }: { httpStatus: number | null; data: unknown }) => {
    const rows = rowsOf(data);
    const detail = (data as { detail?: unknown })?.detail;
    return {
      httpStatus,
      rowCount: rows?.length ?? null,
      total: (data as { count?: unknown })?.count ?? null,
      keys: rows?.[0] ? Object.keys(rows[0]) : [],
      firstStartedAt: rows?.[0]?.started_at ?? null,
      lastStartedAt: rows?.at(-1)?.started_at ?? null,
      ...(httpStatus !== 200 && typeof detail === "string" && { detail: detail.slice(0, 200) }),
    };
  };

  const calls = logs.map((log) => {
    const ids = [log.externalCallId, log.providerCallId].filter(Boolean) as string[];
    const created = new Date(log.createdAt).getTime();
    const found: Record<string, unknown[]> = {};
    const nearby: Record<string, unknown[]> = {};
    for (const [name, feed] of Object.entries(feeds)) {
      const rows = rowsOf(feed.data) ?? [];
      const sameId = (row: Row) => [row.id, row.call_uuid, row.call_id, row.provider_call_id]
        .some((value) => value != null && ids.includes(String(value)));
      // 9ance has been seen returning IST wall-clock times labelled as UTC.
      const sameCustomerAndTime = (row: Row) => {
        const started = Date.parse(String(row.started_at ?? ""));
        return last4(log.toNumber) !== null
          && [row.from_number, row.to_number].some((value) => last4(value) === last4(log.toNumber))
          && [0, IST_OFFSET_MS].some((offset) => Math.abs(started - offset - created) <= NEARBY_MS);
      };
      found[name] = rows.filter(sameId).slice(0, 3).map(summary);
      nearby[name] = rows.filter((row) => !sameId(row) && sameCustomerAndTime(row)).slice(0, 3).map(summary);
    }
    return {
      createdAt: log.createdAt,
      crmStatus: log.callStatus,
      externalCallId: log.externalCallId ?? null,
      providerCallId: log.providerCallId ?? null,
      toLast4: last4(log.toNumber),
      fromLast4: last4(log.fromNumber),
      requestErrorCode: log.requestErrorCode ?? null,
      matchedById: found,
      sameNumberAndTimeButDifferentId: nearby,
    };
  });

  const configEntry = (rowsOf(config.data)?.[0] ?? config.data ?? {}) as Row;
  return {
    configured: true as const,
    generatedAt: new Date().toISOString(),
    tokenExpiresAt: tokenExpiry(token),
    serviceTokenSet: Boolean(serviceToken),
    config: {
      httpStatus: config.httpStatus,
      provider: config.httpStatus === 200 ? configEntry.provider_key ?? null : null,
      active: config.httpStatus === 200 ? configEntry.is_active ?? null : null,
      hasWebhookUrl: config.httpStatus === 200 ? Boolean(configEntry.webhook_url) : null,
    },
    feeds: Object.fromEntries(Object.entries(feeds).map(([name, feed]) => [name, describeFeed(feed)])),
    agents: {
      httpStatus: agents.httpStatus,
      rows: (rowsOf(agents.data) ?? []).map((agent) => ({
        agentSuffix: suffix(agent.id),
        type: agent.agent_type ?? null,
        active: agent.is_active ?? null,
        status: agent.status ?? null,
        sipPasswordSet: agent.sip_password_set ?? null,
        didLast4: last4(agent.effective_did),
      })),
    },
    calls,
  };
}
