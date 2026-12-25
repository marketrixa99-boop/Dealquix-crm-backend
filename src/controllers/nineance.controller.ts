import type { Request, Response } from "express";
import { Types } from "mongoose";
import { z } from "zod";
import { User } from "../models/User.js";
import { getNineanceConfiguration } from "../services/nineance.service.js";
import { getNineanceSession, startNineanceCall } from "../services/nineance-dialer.service.js";
import { objectId } from "../validators/operations.validator.js";
import { AppError } from "../utils/AppError.js";

export async function getSession(req: Request, res: Response) {
  res.json({ success: true, data: await getNineanceSession(req.user!.id) });
}

export async function getSettings(req: Request, res: Response) {
  const config = getNineanceConfiguration(req.user!.id);
  res.json({ success: true, data: { provider: "9ance", configured: !!config?.agentId, keyConfigured: !!config } });
}

function agentScope(req: Request): Record<string, unknown> {
  const user = req.user!;
  if (user.role === "head") return {};
  const branches = user.branches.map((id) => new Types.ObjectId(id));
  return { $or: [
    { _id: user.id },
    { role: { $in: ["manager", "employee"] }, branches: { $in: branches, $not: { $elemMatch: { $nin: branches } } } },
  ] };
}

export async function getAgents(req: Request, res: Response) {
  const { page, search } = z.object({
    page: z.coerce.number().int().min(1).max(10000).default(1),
    search: z.string().trim().max(100).default(""),
  }).parse(req.query);
  const filter: Record<string, unknown> = { ...agentScope(req) };
  if (search) {
    const term = new RegExp(search.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "i");
    filter.$and = [{ $or: [{ name: term }, { email: term }] }];
  }
  const [users, total] = await Promise.all([
    User.find(filter).select("name email role branches isActive").populate("branches", "name")
      .sort({ name: 1, _id: 1 }).skip((page - 1) * 25).limit(25).lean(),
    User.countDocuments(filter),
  ]);
  const data = users.map((item) => ({ ...item, nineanceAgentMapped: !!getNineanceConfiguration(String(item._id)) }));
  res.json({ success: true, data, pagination: { page, limit: 25, total, totalPages: Math.ceil(total / 25) } });
}

export async function clickToCall(req: Request, res: Response) {
  const data = await startNineanceCall(req.user!, req.body);
  res.json({ success: true, data });
}

export async function updateAgent(_req: Request, _res: Response) {
  throw new AppError("9ance agent mappings are managed securely through the NINEANCE_AGENTS environment variable.", 405, "NINEANCE_MAPPING_ENV_ONLY");
}

export async function validateAgentId(req: Request) {
  return objectId.parse(req.params.userId);
}
