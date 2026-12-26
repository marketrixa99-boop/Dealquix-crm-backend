import type { RequestHandler } from "express";
import {
  getSipCredentialStatus, markSipCredentialsVerified, removeSipCredentials, saveSipCredentials,
} from "../services/nineanceSipCredential.service.js";

export const getSipCredentialStatusController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try { res.json({ success: true, data: await getSipCredentialStatus(req.user!.id) }); }
  catch (error) { next(error); }
};

export const saveSipCredentialsController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const { username, password } = req.body || {};
    if ([username, password].some((value) => typeof value !== "string")) {
      res.status(400).json({ success: false, message: "SIP username and password are required." });
      return;
    }
    const data = await saveSipCredentials(req.user!.id, { username, password });
    res.json({ success: true, message: "SIP credentials saved. Connect and register the line to verify it.", data });
  } catch (error) { next(error); }
};

export const verifySipCredentialsController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try { res.json({ success: true, message: "SIP line marked as verified.", data: await markSipCredentialsVerified(req.user!.id) }); }
  catch (error) { next(error); }
};

export const deleteSipCredentialsController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    await removeSipCredentials(req.user!.id);
    res.json({ success: true, message: "SIP configuration removed." });
  } catch (error) { next(error); }
};
