import type { RequestHandler } from "express";
import { getSipCredentialsForRegistration } from "../services/nineanceSipCredential.service.js";
import { getBrowserPhone, getNineanceConfiguration } from "../services/nineance.service.js";
import { AppError } from "../utils/AppError.js";
import { getTelephonySession } from "../services/telephony.service.js";

export const getBrowserPhoneController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const userId = req.user!.id;
    if (!(await getTelephonySession(userId)).canCall) {
      res.status(403).json({ success: false, message: "In-app audio is not enabled for your Dealquix account." });
      return;
    }
    const config = await getNineanceConfiguration(userId);
    if (!config?.agentId) throw new AppError("Your 9ance agent is not assigned.", 403, "NINEANCE_AGENT_DISABLED");
    const provider = await getBrowserPhone(config);
    if (provider.ready) {
      res.json({ success: true, data: { ...provider.phone, source: "provider" } });
      return;
    }
    // Explicitly saved credentials may be used only for this user's current agent.
    // Provider-disabled agents must be fixed at 9ance rather than bypassed locally.
    if (provider.blockers.some((blocker) => ["agent_not_active", "telephony_not_configured"].includes(blocker))) {
      throw new AppError("9ance has disabled this agent or telephony account. Contact your administrator.", 409, "NINEANCE_DIALER_BLOCKED");
    }
    try {
      const phone = await getSipCredentialsForRegistration(userId);
      res.json({ success: true, data: { ...phone, source: "stored" } });
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "SIP_CONFIGURATION_MISMATCH") throw error;
      throw new AppError("9ance could not supply audio settings for your assigned agent. Check the agent mapping or save your own SIP settings in Dialer > SIP configuration.", 409, "NINEANCE_AUDIO_CONFIGURATION_REQUIRED");
    }
  } catch (error) { next(error); }
};
