import type { Request, Response } from "express";
import { getTelephonySession, markBrowserAgentReady, saveBrowserCall, startTelephonyCall } from "../services/telephony.service.js";
export async function getSession(req: Request, res: Response) {
  res.json({ success: true, data: await getTelephonySession(req.user!.id) });
}
export async function clickToCall(req: Request, res: Response) {
  res.json({ success: true, data: await startTelephonyCall(req.user!, req.body) });
}
export async function putBrowserCall(req: Request, res: Response) {
  res.json({ success: true, data: await saveBrowserCall(req.user!, req.params.requestId, req.body) });
}
export async function postAgentReady(req: Request, res: Response) {
  await markBrowserAgentReady(req.user!.id);
  res.json({ success: true, data: { ready: true } });
}
