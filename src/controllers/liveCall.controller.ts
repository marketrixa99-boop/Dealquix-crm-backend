import type { RequestHandler } from "express";
import { CallLog, type ICallLog } from "../models/CallLog.js";
import { findNineanceCall, getNineanceConfiguration } from "../services/nineance.service.js";

const finishedStatuses = new Set(["ended", "completed", "cancelled", "canceled", "no_answer", "missed", "busy", "failed", "rejected", "hangup"]);
const finalLogStatuses = new Set<ICallLog["callStatus"]>(["ended", "missed", "failed", "rejected"]);
type StatusUpdate = Partial<Pick<ICallLog, "callStatus" | "answeredAt" | "endedAt" | "duration">>;

function validTime(raw: unknown) {
  if (typeof raw !== "string") return undefined;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function getNineanceStatusUpdate(record: Record<string, unknown>, previousAnswer?: Date): StatusUpdate {
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  const answeredAt = validTime(record.answered_at) ?? previousAnswer;
  const endedAt = validTime(record.ended_at);

  if (endedAt || finishedStatuses.has(status)) {
    const duration = typeof record.talk_duration_secs === "number" && Number.isFinite(record.talk_duration_secs)
      ? Math.max(0, Math.floor(record.talk_duration_secs))
      : endedAt && answeredAt ? Math.max(0, Math.floor((endedAt.getTime() - answeredAt.getTime()) / 1000)) : 0;
    return {
      callStatus: status === "failed" ? "failed" : answeredAt || duration > 0 ? "ended" : ["rejected", "cancelled", "canceled"].includes(status) ? "rejected" : "missed",
      duration, ...(answeredAt && { answeredAt }), ...(endedAt && { endedAt }),
    };
  }
  if (answeredAt || ["answered", "connected"].includes(status)) {
    return { callStatus: "answered", ...(answeredAt && { answeredAt }) };
  }
  if (status === "ringing") return { callStatus: "started" };
  return {};
}

export const getCurrentLiveCall: RequestHandler = async (req, res, next) => {
  try {
    const userId = req.user!.id;
    const config = await getNineanceConfiguration(userId);
    if (!config?.agentId) { res.json({ success: true, data: null }); return; }

    const log = await CallLog.findOne({
      caller: userId,
      provider: "9ance",
      externalCallId: { $exists: true },
      createdAt: { $gte: new Date(Date.now() - 2 * 60 * 60_000) },
    }).sort({ createdAt: -1 }).lean();
    if (!log?.externalCallId) { res.json({ success: true, data: null }); return; }

    let current = log;
    let tracking: "confirmed" | "waiting" | "unavailable" = "waiting";
    if (finalLogStatuses.has(log.callStatus)) {
      tracking = "confirmed";
    } else {
      try {
        const record = await findNineanceCall(config, log.externalCallId, log.providerCallId,
          { number: log.toNumber, createdAt: log.createdAt });
        if (record) {
          const change = getNineanceStatusUpdate(record, log.answeredAt);
          if (change.callStatus === "started" && log.callStatus === "answered") delete change.callStatus;
          const changed = Object.entries(change).some(([key, value]) =>
            String(value) !== String(log[key as keyof StatusUpdate]));
          if (changed) {
            current = await CallLog.findOneAndUpdate(
              { _id: log._id, updatedAt: log.updatedAt, callStatus: { $nin: [...finalLogStatuses] } },
              { $set: change }, { returnDocument: "after" },
            ).lean() ?? await CallLog.findById(log._id).lean() ?? log;
          }
          tracking = "confirmed";
        }
      } catch {
        // Keep the last confirmed state when a provider request fails.
        tracking = "unavailable";
      }
    }

    res.json({ success: true, data: {
      id: current._id,
      requestId: current.callId.split(":").at(-1),
      externalCallId: current.externalCallId,
      providerCallId: current.providerCallId,
      leadId: current.lead,
      lastFour: current.toNumber.replace(/\D/g, "").slice(-4),
      status: current.callStatus,
      createdAt: current.createdAt,
      answeredAt: current.answeredAt,
      endedAt: current.endedAt,
      talkSeconds: current.duration,
      serverTime: new Date().toISOString(),
      tracking,
    } });
  } catch (error) { next(error); }
};
