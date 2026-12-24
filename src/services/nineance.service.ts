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

type Configuration = NonNullable<ReturnType<typeof getNineanceConfiguration>>;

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
    diagnostics: {
      httpStatus: response.status,
      hasConfirmedSuccess: response.data?.success === true,
      hasExplicitFailure: response.data?.success === false,
      hasValidCallId: callId.success,
      rateLimited: response.status === 503 && response.data?.provider_error === "rate_limited",
    },
  };
}
