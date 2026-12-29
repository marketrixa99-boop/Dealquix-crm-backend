import { z } from "zod";
import { objectId } from "./operations.validator.js";
export const telephonyCallInput = z.object({
  requestId: z.string().uuid(), leadId: objectId.optional(),
  number: z.string().trim().max(32).optional(), contactName: z.string().trim().max(150).optional(),
}).strict().refine((v) => !!(v.leadId || v.number), "Choose a lead or enter a phone number");
export const browserCallRequestId = z.string().uuid();
export const browserCallInput = z.object({
  direction: z.enum(["inbound", "outbound"]).default("outbound"),
  status: z.enum(["started", "answered", "ended", "missed", "rejected", "failed"]),
  leadId: objectId.optional(), number: z.string().trim().max(32),
  talkSeconds: z.number().int().min(0).max(12 * 60 * 60).default(0),
  sipCode: z.number().int().min(100).max(699).optional(),
}).strict();
export function normalizePhoneNumber(raw: string) {
  if (!/^\+?[\d\s().-]+$/.test(raw)) throw new Error("Enter a valid phone number");
  const number = raw.replace(/\D/g, "");
  if (!/^\d{7,15}$/.test(number)) throw new Error("Phone number must contain 7 to 15 digits");
  return number;
}
