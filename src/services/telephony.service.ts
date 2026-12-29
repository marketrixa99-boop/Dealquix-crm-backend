import axios from "axios";
import { getFallbackDidId, getNineanceConfiguration, requestNineanceCall, setNineanceAgentReady } from "./nineance.service.js";
import { TelephonyCallLock, TelephonyRateBucket } from "../models/TelephonyControl.js";
import { CallLog, type ICallLog } from "../models/CallLog.js";
import { User } from "../models/User.js";
import { Lead } from "../models/Lead.js";
import type { AuthenticatedUser } from "../types/auth.js";
import { operationsScope } from "../validators/operations.validator.js";
import { browserCallInput, browserCallRequestId, telephonyCallInput, normalizePhoneNumber } from "../validators/telephony.validator.js";
import { AppError } from "../utils/AppError.js";

export const CALL_COOLDOWN_SECONDS = 20;
const duplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;
export async function getTelephonySession(userId: string) {
  const [config, agent] = await Promise.all([getNineanceConfiguration(userId), User.findById(userId).select("isActive").lean()]);
  const extension = config?.agentId ? "Assigned" : null;
  return { provider: "9ance", configured: !!config, enabled: !!config, extension, browserPhone: Boolean(config?.agentId && agent?.isActive), canCall: !!(extension && agent?.isActive), cooldownSeconds: CALL_COOLDOWN_SECONDS };
}
function replay(log: { callId?: string; callStatus: string; requestErrorCode?: string; toNumber: string; externalCallId?: string; providerCallId?: string }) {
  if (log.callStatus === "requested") return {
    accepted: true,
    status: "requested",
    requestId: log.callId?.split(":").at(-1),
    number: log.toNumber,
    externalCallId: log.externalCallId,
    providerCallId: log.providerCallId,
    message: "Call request accepted by 9ance. Dealquix is waiting for call connection updates.",
    cooldownSeconds: CALL_COOLDOWN_SECONDS,
  };
  throw new AppError(log.callStatus === "failed" ? "This call request was rejected. Check the previous error before submitting a new request." : "This request may already have reached 9ance. Check your agent phone before making another request.", 409, log.requestErrorCode || "CALL_REQUEST_ALREADY_SUBMITTED");
}
async function acquireAgentLock(userId: string) {
  const now = new Date();
  try { await TelephonyCallLock.findOneAndUpdate({ _id: userId, expiresAt: { $lte: now } }, { $set: { expiresAt: new Date(now.getTime() + CALL_COOLDOWN_SECONDS * 1000) } }, { upsert: true, returnDocument: "after" }); }
  catch (error) { if (!duplicateKey(error)) throw error; throw new AppError("A call was just requested. Wait 20 seconds and check your agent phone.", 429, "CALL_COOLDOWN"); }
}
async function reserveRateSlot() {
  const minute = Math.floor(Date.now() / 60000);
  try { await TelephonyRateBucket.findOneAndUpdate({ _id: String(minute), count: { $lt: 60 } }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((minute + 2) * 60000) } }, { upsert: true, returnDocument: "after" }); }
  catch (error) { if (!duplicateKey(error)) throw error; throw new AppError("The CRM's 60 requests per minute limit has been reached. Try again shortly.", 429, "TELEPHONY_RATE_LIMIT"); }
}
async function resolveDestination(user: AuthenticatedUser, input: { leadId?: string; number?: string }) {
  // Employees may dial a manually entered 10-digit number or call a CRM lead.
  // When leadId is supplied, operationsScope below still verifies lead access.
  if (user.role !== "head" && !user.branches.length) throw new AppError("Your account is not assigned to a branch.", 403, "BRANCH_NOT_ASSIGNED");
  const lead = input.leadId ? await Lead.findOne({ _id: input.leadId, isDeleted: false, ...operationsScope(user) }).lean() : null;
  if (input.leadId && !lead) throw new AppError("Lead not found or not assigned to you.", 404, "LEAD_NOT_FOUND");
  let number: string;
  try {
    // Store and send the national number; accept common Indian input prefixes.
    number = normalizePhoneNumber(lead ? lead.phone : input.number!);
    if (/^91\d{10}$/.test(number)) number = number.slice(2);
    if (/^0\d{10}$/.test(number)) number = number.slice(1);
    if (!/^[1-9]\d{9}$/.test(number)) throw new Error("Enter exactly 10 digits for the phone number");
    if (lead && input.number) {
      const suppliedNumber = normalizePhoneNumber(input.number).replace(/^(?:91|0)(?=\d{10}$)/, "");
      if (suppliedNumber !== number) throw new Error("The phone number does not match the selected lead");
    }
  } catch (error) { throw new AppError((error as Error).message, 400, "INVALID_PHONE_NUMBER"); }
  return { lead, number };
}
export async function startTelephonyCall(user: AuthenticatedUser, body: unknown) {
  const input = telephonyCallInput.parse(body);
  const { lead, number } = await resolveDestination(user, input);
  const nineance = await getNineanceConfiguration(user.id);
  if (!nineance?.agentId) throw new AppError("Your 9ance agent mapping or calling access is missing. Contact Head or Admin.", 403, "NINEANCE_AGENT_DISABLED");
  const agent = await User.findById(user.id).select("isActive").lean();
  if (!agent?.isActive) throw new AppError("Your CRM account is inactive. Contact an administrator.", 403, "USER_INACTIVE");
  const callId = `9ance:${user.id}:${input.requestId}`;
  const existing = await CallLog.findOne({ callId }).lean();
  if (existing) {
    if (existing.toNumber !== number || String(existing.lead || "") !== (input.leadId || "")) throw new AppError("Use a new request ID for a different call.", 409, "REQUEST_ID_CONFLICT");
    return replay(existing);
  }
  await acquireAgentLock(user.id);
  try { await CallLog.create({ callId, caller: user.id, lead: lead?._id, branch: lead?.branch || user.branches[0], provider: "9ance", fromNumber: nineance.didNumber || "", toNumber: number, callStatus: "requesting", duration: 0 }); }
  catch (error) {
    await TelephonyCallLock.deleteOne({ _id: user.id });
    if (duplicateKey(error)) throw new AppError("This call request has already been submitted.", 409, "CALL_REQUEST_ALREADY_SUBMITTED");
    throw error;
  }
  try { await reserveRateSlot(); }
  catch (error) { await CallLog.updateOne({ callId }, { $set: { callStatus: "failed", requestErrorCode: "TELEPHONY_RATE_LIMIT" } }); await TelephonyCallLock.deleteOne({ _id: user.id }); throw error; }
  let externalCallId: string | undefined, providerCallId: string | undefined, providerFromNumber: string | undefined, upstreamStatus: number | undefined;
  try {
    await setNineanceAgentReady(nineance, nineance.agentId).catch(() => console.warn("Could not set agent ready"));
    const result = await requestNineanceCall(nineance, nineance.agentId, number, await getFallbackDidId(nineance));
    upstreamStatus = result.diagnostics.rateLimited ? 429 : result.status;
    if (!result.callId) console.warn("9ance click-to-call response not accepted", result.diagnostics);
    externalCallId = result.callId; providerCallId = result.providerCallId; providerFromNumber = result.fromNumber;
  } catch (error) { const timeout = axios.isAxiosError(error) && ["ECONNABORTED", "ETIMEDOUT"].includes(error.code || ""); console.warn("9ance click-to-call transport failure", { timeout }); }
  if (!externalCallId) {
    const errors: Record<number, [number, string, string]> = {
      400: [400, "NINEANCE_CALL_REJECTED", "9ance rejected the call. Check the destination and assigned agent."],
      401: [502, "NINEANCE_API_AUTH", "9ance rejected the API credentials. Contact your CRM administrator."],
      403: [403, "NINEANCE_API_ACCESS", "9ance denied API access. Check the account and agent permissions."],
      404: [404, "NINEANCE_AGENT_OR_CONFIG_MISSING", "9ance could not find the mapped agent or telephony account. Contact your CRM administrator."],
      429: [429, "NINEANCE_RATE_LIMIT", "9ance is limiting requests. Try again later."],
    };
    const known = upstreamStatus ? errors[upstreamStatus] : undefined;
    const [status, code, message] = known || [504, "NINEANCE_OUTCOME_UNKNOWN", "9ance did not confirm the request. Check your agent phone before placing another call."];
    await CallLog.updateOne({ callId }, { $set: { callStatus: known ? "failed" : "unknown", requestErrorCode: code } });
    if (known) await TelephonyCallLock.deleteOne({ _id: user.id });
    throw new AppError(message, status, code);
  }
  await CallLog.updateOne({ callId }, { $set: { callStatus: "requested", externalCallId, ...(providerCallId && { providerCallId }), ...(providerFromNumber && { fromNumber: providerFromNumber }) } });
  const acceptedLog = await CallLog.findOne({ callId }).select("callId callStatus toNumber externalCallId providerCallId").lean();
  if (!acceptedLog) throw new AppError("9ance accepted the call, but Dealquix could not retrieve its tracking record. Check call history before retrying.", 502, "CALL_TRACKING_RECORD_MISSING");
  return replay(acceptedLog);
}

/** 9ance routes incoming calls only to agents it considers ready. */
export async function markBrowserAgentReady(userId: string) {
  const config = await getNineanceConfiguration(userId);
  if (!config?.agentId) throw new AppError("Your 9ance agent mapping or calling access is missing. Contact Head or Admin.", 403, "NINEANCE_AGENT_DISABLED");
  try { await setNineanceAgentReady(config, config.agentId); }
  catch { throw new AppError("9ance did not mark your line as available for incoming calls.", 502, "NINEANCE_AGENT_STATUS_FAILED"); }
}

const FINAL_STATUSES: ICallLog["callStatus"][] = ["ended", "missed", "rejected", "failed"];
/** Callers can hide their number or use formats we cannot dial, so never reject a call over it. */
async function resolveIncomingCaller(user: AuthenticatedUser, raw: string) {
  const number = raw.replace(/\D/g, "").replace(/^(?:91|0)(?=\d{10}$)/, "");
  const lead = /^\d{10}$/.test(number)
    ? await Lead.findOne({ phone: { $in: [number, `91${number}`, `+91${number}`, `0${number}`] }, isDeleted: false, ...operationsScope(user) }).sort({ updatedAt: -1 }).lean()
    : null;
  return { lead, number };
}
/**
 * Records a call the browser placed or received itself over SIP. Each report carries the whole
 * call, so a lost or late one is harmless: the first creates the log, and a
 * finished call is never reopened or changed.
 */
export async function saveBrowserCall(user: AuthenticatedUser, rawRequestId: unknown, body: unknown) {
  const requestId = browserCallRequestId.parse(rawRequestId);
  const input = browserCallInput.parse(body);
  const callId = `browser:${user.id}:${requestId}`;
  const now = new Date();
  const final = FINAL_STATUSES.includes(input.status);
  const duration = input.status === "ended" ? input.talkSeconds : 0;
  const change = {
    callStatus: input.status, duration,
    ...(input.status === "answered" && { answeredAt: now }),
    ...(input.status === "ended" && { answeredAt: new Date(now.getTime() - duration * 1000) }),
    ...(final && { endedAt: now }),
    ...(final && input.sipCode && { requestErrorCode: `SIP_${input.sipCode}` }),
  };
  if (!await CallLog.exists({ callId })) {
    const inbound = input.direction === "inbound";
    const { lead, number } = inbound ? await resolveIncomingCaller(user, input.number) : await resolveDestination(user, input);
    const nineance = await getNineanceConfiguration(user.id);
    if (!nineance?.agentId) throw new AppError("Your 9ance agent mapping or calling access is missing. Contact Head or Admin.", 403, "NINEANCE_AGENT_DISABLED");
    try {
      await CallLog.create({ callId, caller: user.id, lead: lead?._id, branch: lead?.branch || user.branches[0], provider: "9ance", direction: input.direction, fromNumber: inbound ? number : nineance.didNumber || "", toNumber: inbound ? nineance.didNumber || "" : number, ...change });
      return { requestId };
    } catch (error) { if (!duplicateKey(error)) throw error; }
  }
  if (input.status !== "started") {
    await CallLog.updateOne({ callId, callStatus: final ? { $nin: FINAL_STATUSES } : "started" }, { $set: change });
  }
  return { requestId };
}
