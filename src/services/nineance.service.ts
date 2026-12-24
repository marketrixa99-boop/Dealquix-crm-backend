import axios from "axios";
import { z } from "zod";

const agentIdSchema = z.uuid();
const agentsSchema = z.record(z.string().regex(/^[a-f0-9]{24}$/), agentIdSchema);

export function getNineanceConfiguration(userId: string) {
  const token = process.env.NINEANCE_ACCESS_TOKEN?.trim();
  const serviceToken = process.env.NINEANCE_SERVICE_TOKEN?.trim();
  if (!token || /\s/.test(token) || (serviceToken && /\s/.test(serviceToken))) return null;
  try {
    const agents = agentsSchema.parse(JSON.parse(process.env.NINEANCE_AGENTS || "{}"));
    return { token, serviceToken, agentId: agents[userId] };
  } catch {
    return null;
  }
}

export type Configuration = NonNullable<ReturnType<typeof getNineanceConfiguration>>;

export async function requestNineanceCall(config: Configuration, agentId: string, number: string) {
  const response = await axios.post(
    "https://crmapi.9ance.com/api/telephony/calls/click-to-call/",
    { customer_number: number, agent_id: agentId },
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
  // 9ance documents a 200 acknowledgement, but production may return a 202 call record.
  const documentedAck = response.status === 200 && response.data?.success === true;
  const acceptedCallRecord = response.status === 202 && response.data?.status === "initiated";
  const callId = agentIdSchema.safeParse(
    documentedAck ? response.data.call_id : acceptedCallRecord ? response.data.id : undefined,
  );
  return {
    status: response.status === 200 && response.data?.success === false ? 400 : response.status,
    callId: callId.success ? callId.data : undefined,
    providerCallId: callId.success ? parseProviderCallId(response.data?.provider_call_id) : undefined,
    diagnostics: {
      httpStatus: response.status,
      hasConfirmedSuccess: response.data?.success === true,
      hasExplicitFailure: response.data?.success === false,
      hasValidCallId: callId.success,
      rateLimited: response.status === 503 && response.data?.provider_error === "rate_limited",
    },
  };
}

export function parseProviderCallId(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

type RecordList = Record<string, unknown>[];
type FeedCache = { expiresAt: number; records: Promise<RecordList> };
const feedCache = new Map<string, FeedCache>();

async function getCallFeed(config: Configuration, path: string): Promise<RecordList> {
  const cached = feedCache.get(path);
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
    if (!Array.isArray(data?.results)) throw new Error("Unrecognized 9ance call feed");
    return data.results.filter((record: unknown) => record !== null && typeof record === "object") as RecordList;
  }).catch((error: unknown) => {
    if (feedCache.get(path)?.records === records) feedCache.delete(path);
    throw error;
  });

  feedCache.set(path, { expiresAt: Date.now() + 4500, records });
  return records;
}

export async function findNineanceCall(config: Configuration, externalCallId: string, providerCallId?: string) {
  const matches = (row: Record<string, unknown>) =>
    row.id === externalCallId || row.call_uuid === externalCallId ||
    (!!providerCallId && row.provider_call_id === providerCallId);

  const results = await Promise.allSettled([
    getCallFeed(config, "calls/live/"),
    getCallFeed(config, "calls/?page=1&page_size=100"),
  ]);
  const live = results[0].status === "fulfilled" ? results[0].value.find(matches) : undefined;
  const history = results[1].status === "fulfilled" ? results[1].value.find(matches) : undefined;
  if (history?.ended_at) return history;
  if (live) return live;
  if (history) return history;
  if (results.some((result) => result.status === "rejected")) throw new Error("9ance call feed unavailable");
  return undefined;
}

export function isBrowserPhoneAgent(agentId?: string) {
  return Boolean(agentId && agentId === process.env.NINEANCE_BROWSER_AGENT_ID?.trim());
}

const browserDialerConfig = z.object({
  ready: z.literal(true),
  mode: z.literal("sip"),
  agent: z.object({ id: z.uuid() }),
  sip: z.object({
    username: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    password: z.string().min(1).max(512),
    server: z.literal("sip.rpdigitalphone.com"),
  }),
  ws: z.object({ url: z.literal("wss://sip.rpdigitalphone.com:5000/ws") }),
});

export async function getBrowserPhone(config: Configuration) {
  const response = await axios.get("https://crmapi.9ance.com/api/telephony/dialer/config/", {
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(config.serviceToken && { "X-Service-Token": config.serviceToken }),
    },
    timeout: 8000,
    maxRedirects: 0,
    maxContentLength: 65536,
  });
  const parsed = browserDialerConfig.safeParse(response.data);
  if (!parsed.success || parsed.data.agent.id !== config.agentId) return null;

  const { sip, ws } = parsed.data;
  return { username: sip.username, password: sip.password, aor: `sip:${sip.username}@${sip.server}`, websocket: ws.url };
}
