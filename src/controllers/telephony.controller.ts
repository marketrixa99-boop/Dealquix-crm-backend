import type { Request, Response } from "express";
import { getTelephonySession, startTelephonyCall } from "../services/telephony.service.js";
export async function getSession(req: Request, res: Response) {
  res.json({ success: true, data: await getTelephonySession(req.user!.id) });
}
export async function clickToCall(req: Request, res: Response) {
  res.json({ success: true, data: await startTelephonyCall(req.user!, req.body) });
}
