import type { RequestHandler } from "express";
import { getTelephonySession } from "../services/telephony.service.js";
import { getBrowserPhone, getNineanceConfiguration, isBrowserPhoneAgent } from "../services/nineance.service.js";

export const getBrowserPhoneController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const userId = req.user!.id;
    const config = await getNineanceConfiguration(userId);
    if (!config?.agentId || !isBrowserPhoneAgent(config.agentId)
      || !(await getTelephonySession(userId)).canCall) {
      res.status(403).json({ success: false, message: "In-app audio is not enabled for your agent line." });
      return;
    }

    // Provider errors can contain authentication headers. Return only sanitized blocker codes.
    const result = await getBrowserPhone(config);
    if (!result.ready) {
      res.status(result.providerStatus ? 502 : 409).json({
        success: false,
        message: "9ance browser line is not ready.",
        blockers: result.blockers,
        ...(result.providerStatus ? { providerStatus: result.providerStatus } : {}),
      });
      return;
    }
    res.json({ success: true, data: result.phone });
  } catch (error) {
    next(error);
  }
};
