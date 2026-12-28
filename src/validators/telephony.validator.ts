import { z } from "zod";
import { objectId } from "./operations.validator.js";
export const telephonyCallInput = z.object({
  requestId: z.string().uuid(),
  leadId: objectId.optional(),
  number: z.string().trim().max(32).optional(),
  contactName: z.string().trim().max(150).optional(),
  didId: z.string().trim().min(1).max(100).optional(),
  waitSeconds: z.number().int().min(5).max(120).optional(),
}).strict().refine((v) => !!(v.leadId || v.number), "Choose a lead or enter a phone number");
export function normalizePhoneNumber(raw: string) {
  if (!/^\+?[\d\s().-]+$/.test(raw)) throw new Error("Enter a valid phone number");
  const number = raw.replace(/\D/g, "");
  if (!/^[1-9]\d{6,14}$/.test(number)) throw new Error("Phone number must contain 7 to 15 digits");
  return number;
}
