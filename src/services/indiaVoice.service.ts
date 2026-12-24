import axios from "axios";
import { z } from "zod";

const agentSchema = z.object({
  number: z.string().regex(/^\d{7,15}$/),
  uid: z.number().int().positive().optional(),
  deskphone: z.string().regex(/^\*?\d{2,20}$/).optional(),
});
const agentMapSchema = z.record(z.string().regex(/^[a-f0-9]{24}$/i), agentSchema);

export function getIndiaVoiceConfiguration(userId: string) {
  const username = process.env.INDIAVOICE_API_USERNAME?.trim();
  const password = process.env.INDIAVOICE_API_PASSWORD?.trim();
  if (!username || !password) return null;

  try {
    const agents = agentMapSchema.parse(JSON.parse(process.env.INDIAVOICE_AGENTS || "{}"));
    return { username, password, agent: agents[userId] };
  } catch {
    return null;
  }
}

type IndiaVoiceConfiguration = NonNullable<ReturnType<typeof getIndiaVoiceConfiguration>>;

export async function requestIndiaVoiceCall(config: IndiaVoiceConfiguration, number: string) {
  if (!config.agent) throw new Error("IndiaVoice agent mapping is missing");
  const response = await axios.get("https://indiavoice.rpdigitalphone.com/api_v3/click_to_call_v2", {
    auth: { username: config.username, password: config.password },
    params: {
      calling_party_a: config.agent.number,
      calling_party_b: number,
      uid: config.agent.uid,
      deskphone: config.agent.deskphone,
    },
    timeout: 15000,
    maxRedirects: 0,
    maxContentLength: 65536,
    validateStatus: () => true,
  });
  // Swagger does not specify a response body. A structured rejection overrides HTTP 200.
  if (response.status === 200 && (
    response.data?.success === false ||
    response.data?.status === false ||
    ["error", "failed", "failure"].includes(String(response.data?.status).toLowerCase()) ||
    Boolean(response.data?.error)
  )) return 400;
  return response.status;
}
