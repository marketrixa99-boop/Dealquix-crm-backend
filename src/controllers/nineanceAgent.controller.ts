import type { RequestHandler } from "express";
import {
  assignNineanceAgent,
  listNineanceAgentManagement,
  syncNineanceAgents,
  unassignNineanceAgent,
} from "../services/nineanceAgentManagement.service.js";

export const syncNineanceAgentsController: RequestHandler = async (_req, res, next) => {
  try {
    const result = await syncNineanceAgents();
    res.set("Cache-Control", "no-store");
    res.json({ success: true, message: "9ance agents synced successfully.", data: result });
  } catch (error) { next(error); }
};

export const listNineanceAgentsController: RequestHandler = async (_req, res, next) => {
  try {
    const data = await listNineanceAgentManagement();
    res.set("Cache-Control", "no-store");
    res.json({ success: true, data });
  } catch (error) { next(error); }
};

export const assignNineanceAgentController: RequestHandler = async (req, res, next) => {
  try {
    const agentId = req.body?.agentId;
    if (typeof agentId !== "string") {
      res.status(400).json({ success: false, message: "agentId is required.", code: "AGENT_ID_REQUIRED" });
      return;
    }
    const assignment = await assignNineanceAgent(req.params.userId as string, agentId, req.user!.id);
    res.status(200).json({
      success: true,
      message: "9ance agent assigned successfully.",
      data: { userId: String(assignment.userId), agentId: assignment.agentId, isActive: assignment.isActive },
    });
  } catch (error) { next(error); }
};

export const unassignNineanceAgentController: RequestHandler = async (req, res, next) => {
  try {
    const assignment = await unassignNineanceAgent(req.params.userId as string);
    res.json({
      success: true,
      message: "9ance agent unassigned successfully.",
      data: { userId: String(assignment.userId), agentId: assignment.agentId, isActive: assignment.isActive },
    });
  } catch (error) { next(error); }
};
