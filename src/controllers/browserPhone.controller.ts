import type { RequestHandler } from "express";
import { getTelephonySession } from "../services/telephony.service.js";
import { getVerifiedSipCredentials } from "../services/nineanceSipCredential.service.js";

export const getBrowserPhoneController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const userId = req.user!.id;
    if (!(await getTelephonySession(userId)).canCall) {
      res.status(403).json({ success: false, message: "In-app audio is not enabled for your assigned agent line." });
      return;
    }
    const phone = await getVerifiedSipCredentials(userId);
    res.json({ success: true, data: phone });
  } catch (error) { next(error); }
};
