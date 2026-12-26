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

    // Provider errors can contain authentication headers. Never pass them to the error logger.
    const phone = await getBrowserPhone(config).catch(() => null);
    if (!phone) {
      res.status(503).json({ success: false, message: "9ance has not made this agent’s browser line available." });
      return;
    }
    res.json({ success: true, data: phone });
  } catch (error) {
    next(error);
  }
};
