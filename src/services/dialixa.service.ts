import axios from "axios";
import { getNineanceConfiguration, isBrowserPhoneAgent, requestNineanceCall } from "./nineance.service.js";
import { DialixaConfig, DialixaCallLock, DialixaRateBucket } from "../models/DialixaConfig.js";
import { CallLog } from "../models/CallLog.js";
import { User } from "../models/User.js";
import { Lead } from "../models/Lead.js";
import type { AuthenticatedUser } from "../types/auth.js";
import { operationsScope } from "../validators/operations.validator.js";
import { dialixaCallInput, normalizeDialixaNumber, validateDialixaBaseUrl } from "../validators/dialixa.validator.js";
import { decryptSecret } from "../utils/crypto.js";
import { AppError } from "../utils/AppError.js";

export const CALL_COOLDOWN_SECONDS = 20;
const duplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

export async function getDialixaSession(userId: string) {
  const [config, agent] = await Promise.all([
    DialixaConfig.findById("dialixa").lean(),
    User.findById(userId).select("dialixaExtension dialerEnabled isActive").lean(),
  ]);
  if (process.env.DIALER_PROVIDER === "9ance") {
    const nineance = getNineanceConfiguration(userId);
    const extension = nineance?.agentId ? "Assigned" : null;
    return {
      provider: "9ance", configured: !!nineance, enabled: !!nineance, extension,
      browserPhone: isBrowserPhoneAgent(nineance?.agentId) && !!agent?.isActive,
      canCall: !!(extension && agent?.isActive), cooldownSeconds: CALL_COOLDOWN_SECONDS,
    };
  }
  const configured = !!(config?.apiBaseUrl && config?.keyConfigured);
  const enabled = !!config?.enabled;
  const extension = agent?.dialixaExtension || null;
  const canCall = !!(configured && enabled && agent?.isActive && agent.dialerEnabled && extension);
  return { provider: "dialixa", configured, enabled, extension, canCall, cooldownSeconds: CALL_COOLDOWN_SECONDS };
}

function replay(log: { callStatus: string; requestErrorCode?: string; toNumber: string; provider?: string }) {
  if (log.callStatus === "requested") return {
    accepted: true, status: "requested", number: log.toNumber,
    message: log.provider === "9ance"
      ? "Call request sent to 9ance. Check your agent phone."
      : "Call request sent. Answer your Dialixa softphone to dial the customer.",
    cooldownSeconds: CALL_COOLDOWN_SECONDS,
  };
  throw new AppError(
    log.callStatus === "failed"
      ? "This call request was rejected. Check the previous error before submitting a new request."
      : "This request may already have reached the calling provider. Check your softphone before making another request.",
    409, log.requestErrorCode || "CALL_REQUEST_ALREADY_SUBMITTED",
  );
}

async function acquireAgentLock(userId: string) {
  const now = new Date();
  try {
    await DialixaCallLock.findOneAndUpdate(
      { _id: userId, expiresAt: { $lte: now } },
      { $set: { expiresAt: new Date(now.getTime() + CALL_COOLDOWN_SECONDS * 1000) } },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    throw new AppError("A call was just requested. Wait 20 seconds and check your softphone.", 429, "CALL_COOLDOWN");
  }
}

async function reserveRateSlot() {
  const minute = Math.floor(Date.now() / 60000);
  try {
    await DialixaRateBucket.findOneAndUpdate(
      { _id: String(minute), count: { $lt: 60 } },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((minute + 2) * 60000) } },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    throw new AppError("The CRM's 60 requests per minute limit has been reached. Try again shortly.", 429, "DIALIXA_RATE_LIMIT");
  }
}

const upstreamErrors: Record<number, [number, string, string]> = {
  400: [400, "DIALIXA_CALL_REJECTED", "Dialixa could not start the call. Check that the number is allowed and your agent is not already on a call."],
  401: [502, "DIALIXA_INVALID_API_KEY", "Dialixa rejected the API key. Ask Head to update the Dialixa settings."],
  403: [403, "DIALIXA_ACCESS_DISABLED", "Dialixa API access is disabled, or the account or agent is inactive. Check the Dialixa panel."],
  404: [400, "DIALIXA_EXTENSION_NOT_FOUND", "This extension was not found in the Dialixa account. Ask Head or Admin to check your extension."],
  429: [429, "DIALIXA_RATE_LIMIT", "Dialixa's request limit has been reached. Wait a minute before trying again."],
};

export async function startDialixaCall(user: AuthenticatedUser, body: unknown) {
  const input = dialixaCallInput.parse(body);
  if (user.role === "employee" && !input.leadId) {
    throw new AppError("Employees can only call their assigned CRM leads.", 403, "ASSIGNED_LEAD_REQUIRED");
  }
  if (user.role !== "head" && !user.branches.length) {
    throw new AppError("Your account is not assigned to a branch.", 403, "BRANCH_NOT_ASSIGNED");
  }
  const lead = input.leadId ? await Lead.findOne({
    _id: input.leadId, isDeleted: false, ...operationsScope(user),
  }).lean() : null;
  if (input.leadId && !lead) throw new AppError("Lead not found or not assigned to you.", 404, "LEAD_NOT_FOUND");

  let number: string;
  try {
    // Lead phone fields are stored as country code + national number in the CRM.
    number = normalizeDialixaNumber(lead ? `${lead.phoneCountryCode}${lead.phone}` : input.number!);
    if (lead && input.number && normalizeDialixaNumber(input.number) !== number) {
      throw new Error("The phone number does not match the selected lead");
    }
  } catch (error) { throw new AppError((error as Error).message, 400, "INVALID_PHONE_NUMBER"); }

  const callId = `dialixa:${user.id}:${input.requestId}`;
  const existing = await CallLog.findOne({ callId }).lean();
  if (existing) {
    if (existing.toNumber !== number || String(existing.lead || "") !== (input.leadId || "")) {
      throw new AppError("Use a new request ID for a different call.", 409, "REQUEST_ID_CONFLICT");
    }
    return replay(existing);
  }

  const useNineance = process.env.DIALER_PROVIDER === "9ance";
  const nineance = useNineance ? getNineanceConfiguration(user.id) : null;
  if (useNineance && !nineance) {
    throw new AppError("9ance API settings are missing or invalid. Contact your CRM administrator.", 503, "NINEANCE_NOT_CONFIGURED");
  }
  const [config, agent] = await Promise.all([
    useNineance ? null : DialixaConfig.findById("dialixa").select("+apiKeyEncrypted").lean(),
    User.findById(user.id).select("dialixaExtension dialerEnabled isActive").lean(),
  ]);
  if (!useNineance && (!config?.enabled || !config.apiBaseUrl || !config.apiKeyEncrypted)) {
    throw new AppError("Dialixa has not been enabled by Head. Complete Dialer setup first.", 503, "DIALIXA_NOT_CONFIGURED");
  }
  const agentLine = useNineance ? nineance?.agentId : agent?.dialixaExtension;
  if (!agent?.isActive || (!useNineance && !agent.dialerEnabled) || !agentLine) {
    throw new AppError(
      useNineance ? "Your 9ance agent mapping or calling access is missing. Contact Head or Admin."
        : "Your Dialixa extension is not enabled. Contact Head or Admin.",
      403, useNineance ? "NINEANCE_AGENT_DISABLED" : "DIALIXA_AGENT_DISABLED",
    );
  }

  let apiKey = "";
  let apiBaseUrl = "";
  try {
    if (config?.apiBaseUrl && config.apiKeyEncrypted) {
      apiBaseUrl = validateDialixaBaseUrl(config.apiBaseUrl);
      apiKey = decryptSecret(config.apiKeyEncrypted);
    }
  } catch {
    throw new AppError("The saved Dialixa configuration cannot be used. Ask Head to save the API settings again.", 503, "DIALIXA_CONFIG_ERROR");
  }

  const provider = useNineance ? "9ance" : "dialixa";
  await acquireAgentLock(user.id);
  try {
    await CallLog.create({
      callId, caller: user.id, lead: lead?._id,
      branch: lead?.branch || user.branches[0],
      provider, fromNumber: useNineance ? "" : agentLine,
      toNumber: number, callStatus: "requesting", duration: 0,
    });
  } catch (error) {
    await DialixaCallLock.deleteOne({ _id: user.id });
    if (duplicateKey(error)) throw new AppError("This call request has already been submitted.", 409, "CALL_REQUEST_ALREADY_SUBMITTED");
    throw error;
  }

  try { await reserveRateSlot(); }
  catch (error) {
    await CallLog.updateOne({ callId }, { $set: { callStatus: "failed", requestErrorCode: "DIALIXA_RATE_LIMIT" } });
    await DialixaCallLock.deleteOne({ _id: user.id });
    throw error;
  }

  let upstreamStatus: number | undefined;
  let externalCallId: string | undefined;
  let providerCallId: string | undefined;
  try {
    if (nineance) {
      const result = await requestNineanceCall(nineance, agentLine, number);
      upstreamStatus = result.diagnostics.rateLimited ? 429 : result.status;
      if (!result.callId) console.warn("9ance click-to-call response not accepted", result.diagnostics);
      externalCallId = result.callId;
      providerCallId = result.providerCallId;
    } else {
      const response = await axios.post(`${apiBaseUrl}/api/v1/public/click-to-call`, {
        extension: agentLine, number,
        ...((lead?.name || input.contactName) ? { contactName: lead?.name || input.contactName } : {}),
      }, {
        headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        timeout: 15000,
        maxRedirects: 0,
        maxContentLength: 65536,
        validateStatus: () => true,
      });
      upstreamStatus = response.status;
    }
  } catch (error) {
    if (useNineance) {
      const timeout = axios.isAxiosError(error) && ["ECONNABORTED", "ETIMEDOUT"].includes(error.code || "");
      console.warn("9ance click-to-call transport failure", { timeout });
    }
    // Do not log/return Axios errors: they contain the secret request header.
    // A timeout is ambiguous, so this request ID must never be retried upstream.
  }

  if (useNineance ? !externalCallId : upstreamStatus !== 200) {
    const nineanceErrors: Record<number, [number, string, string]> = {
      400: [400, "NINEANCE_CALL_REJECTED", "9ance rejected the call. Check the destination and assigned agent."],
      401: [502, "NINEANCE_API_AUTH", "9ance rejected the API credentials. Contact your CRM administrator."],
      403: [403, "NINEANCE_API_ACCESS", "9ance denied API access. Check the account and agent permissions."],
      404: [404, "NINEANCE_AGENT_OR_CONFIG_MISSING", "9ance could not find the mapped agent or telephony account. Contact your CRM administrator."],
      429: [429, "NINEANCE_RATE_LIMIT", "9ance is limiting requests. Try again later."],
    };
    const known = upstreamStatus ? (useNineance ? nineanceErrors : upstreamErrors)[upstreamStatus] : undefined;
    const [httpStatus, code, message] = known || [
      504, useNineance ? "NINEANCE_OUTCOME_UNKNOWN" : "DIALIXA_OUTCOME_UNKNOWN",
      "The calling provider did not confirm the request. Check your agent phone before placing another call.",
    ];
    await CallLog.updateOne({ callId }, { $set: {
      callStatus: known ? "failed" : "unknown", requestErrorCode: code,
    } });
    if (known) await DialixaCallLock.deleteOne({ _id: user.id });
    throw new AppError(message, httpStatus, code);
  }

  // Acceptance only: no invented answer state, duration, recording or provider answer status.
  // If this DB write fails, the existing "requesting" row still prevents a duplicate.
  await CallLog.updateOne({ callId }, { $set: { callStatus: "requested", ...(externalCallId && { externalCallId }), ...(providerCallId && { providerCallId }) } });
  return replay({ callStatus: "requested", toNumber: number, provider });
}
