import type { RequestHandler } from "express";
import { getNineanceConfiguration, getBrowserPhone } from "../services/nineance.service.js";
import { getTelephonySession } from "../services/telephony.service.js";

export const getBrowserPhoneController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const userId = req.user!.id;
    if (!(await getTelephonySession(userId)).canCall) {
      res.status(403).json({ success: false, message: "In-app audio is not enabled for your assigned agent line." });
      return;
    }
    const config = await getNineanceConfiguration(userId);
    if (!config?.agentId) {
      res.status(409).json({ success: false, message: "Your 9ance agent is not assigned.", blockers: ["agent_not_linked"] });
      return;
    }
    const result = await getBrowserPhone(config);
    if (!result.ready) {
      res.status(409).json({
        success: false,
        message: "9ance has not returned a ready SIP configuration for your assigned agent.",
        blockers: result.blockers,
      });
      return;
    }
    res.json({ success: true, data: result.phone });
  } catch (error) { next(error); }
};
