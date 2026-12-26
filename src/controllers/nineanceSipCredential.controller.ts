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
    const { username, password, uri, websocketUrl } = req.body || {};
    if ([username, password, uri, websocketUrl].some((value) => typeof value !== "string")) {
      res.status(400).json({ success: false, message: "SIP username, password, SIP URI and WebSocket URL are required." });
      return;
    }
    const data = await saveSipCredentials(req.user!.id, { username, password, uri, websocketUrl });
    res.json({ success: true, message: "SIP details saved. Connect and register the line to verify it.", data });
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
