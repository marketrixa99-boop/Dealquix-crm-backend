import type { RequestHandler } from "express";
import { getNineanceDiagnostics } from "../services/nineanceDiagnostics.service.js";
import { AppError } from "../utils/AppError.js";

export const getNineanceDiagnosticsController: RequestHandler = async (req, res, next) => {
  try {
    // Account-wide call metadata, so limited to Head.
    if (req.user?.role !== "head") throw new AppError("Only Head can view 9ance diagnostics.", 403, "FORBIDDEN");
    res.set("Cache-Control", "no-store");
    res.json({ success: true, data: await getNineanceDiagnostics() });
  } catch (error) { next(error); }
};
