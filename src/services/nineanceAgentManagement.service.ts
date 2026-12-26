import axios from "axios";
import { z } from "zod";
import { Types } from "mongoose";
import { User } from "../models/User.js";
import { NineanceAgentAssignment } from "../models/NineanceAgentAssignment.js";
import { AppError } from "../utils/AppError.js";

const agentIdSchema = z.uuid();
const legacyMapSchema = z.record(z.string().regex(/^[a-f0-9]{24}$/), agentIdSchema);

function credentials() {
  const token = process.env.NINEANCE_ACCESS_TOKEN?.trim();
  const serviceToken = process.env.NINEANCE_SERVICE_TOKEN?.trim();
  if (!token || /\s/.test(token) || (serviceToken && /\s/.test(serviceToken))) {
    throw new AppError("9ance API credentials are not configured.", 503, "NINEANCE_NOT_CONFIGURED");
  }
  return {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(serviceToken && { "X-Service-Token": serviceToken }),
    },
    timeout: 10000,
    maxRedirects: 0,
    maxContentLength: 1_000_000,
  };
}

function legacyAssignments() {
  try {
    return legacyMapSchema.parse(JSON.parse(process.env.NINEANCE_AGENTS || "{}"));
  } catch {
    return {};
  }
}

export async function listNineanceAgentManagement() {
  const options = credentials();
  const [response, users, assignments] = await Promise.all([
    axios.get("https://crmapi.9ance.com/api/telephony/agents/?page_size=100", options),
    User.find({}).select("_id name email role isActive branches").populate("branches", "name").sort({ name: 1 }).lean(),
    NineanceAgentAssignment.find({}).lean(),
  ]);
  const rawAgents: unknown[] = Array.isArray(response.data)
    ? response.data
    : Array.isArray(response.data?.results) ? response.data.results : [];
  const safeAgents = rawAgents.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const parsedId = agentIdSchema.safeParse(row.id);
    if (!parsedId.success) return [];
    return [{
      id: parsedId.data,
      name: typeof row.name === "string" ? row.name : typeof row.agent_name === "string" ? row.agent_name : "9ance Agent",
      isActive: row.is_active === true,
    }];
  });
  const legacy = legacyAssignments();
  const assignmentByUser = new Map(assignments.map((item) => [String(item.userId), item]));
  const dbAgentOwner = new Map(assignments.filter((item) => item.isActive).map((item) => [item.agentId, String(item.userId)]));
  const legacyAgentOwner = new Map(Object.entries(legacy).map(([userId, agentId]) => [agentId, userId]));
  return {
    users: users.map((user) => {
      const assigned = assignmentByUser.get(String(user._id));
      const legacyAgentId = legacy[String(user._id)];
      return {
        id: String(user._id), name: user.name, email: user.email, role: user.role,
        isActive: user.isActive, branches: user.branches,
        agentId: assigned ? (assigned.isActive ? assigned.agentId : null) : legacyAgentId || null,
        assignmentSource: assigned ? (assigned.isActive ? "database" : "unassigned") : legacyAgentId ? "legacy" : "unassigned",
      };
    }),
    agents: safeAgents.map((agent) => ({
      ...agent,
      assignedToUserId: dbAgentOwner.get(agent.id) || legacyAgentOwner.get(agent.id) || null,
    })),
  };
}

export async function assignNineanceAgent(userId: string, agentId: string, actorId: string) {
  if (!Types.ObjectId.isValid(userId)) throw new AppError("Invalid CRM user ID.", 400, "INVALID_USER_ID");
  const parsedAgentId = agentIdSchema.safeParse(agentId);
  if (!parsedAgentId.success) throw new AppError("Invalid 9ance agent ID.", 400, "INVALID_NINEANCE_AGENT_ID");

  const [user, response] = await Promise.all([
    User.findById(userId).select("_id isActive"),
    axios.get("https://crmapi.9ance.com/api/telephony/agents/?page_size=100", credentials()),
  ]);
  if (!user) throw new AppError("CRM user not found.", 404, "USER_NOT_FOUND");
  if (!user.isActive) throw new AppError("Activate the CRM user before assigning a calling agent.", 400, "USER_INACTIVE");

  const rawAgents: unknown[] = Array.isArray(response.data)
    ? response.data
    : Array.isArray(response.data?.results) ? response.data.results : [];
  const exists = rawAgents.some((raw) =>
    !!raw && typeof raw === "object" && (raw as Record<string, unknown>).id === parsedAgentId.data
      && (raw as Record<string, unknown>).is_active === true);
  if (!exists) throw new AppError("This 9ance agent was not found or is inactive.", 400, "NINEANCE_AGENT_UNAVAILABLE");

  const legacy = legacyAssignments();
  const legacyOwner = Object.entries(legacy).find(([legacyUserId, legacyAgentId]) =>
    legacyAgentId === parsedAgentId.data && legacyUserId !== userId);
  if (legacyOwner) {
    throw new AppError("This agent is still mapped through the legacy configuration for another CRM user. Migrate that assignment before reusing it.", 409, "NINEANCE_AGENT_LEGACY_ASSIGNED");
  }

  const current = await NineanceAgentAssignment.findOne({ userId });
  const conflicting = await NineanceAgentAssignment.findOne({ agentId: parsedAgentId.data, userId: { $ne: userId }, isActive: true });
  if (conflicting) throw new AppError("This 9ance agent is already assigned to another CRM user.", 409, "NINEANCE_AGENT_ALREADY_ASSIGNED");

  if (current) {
    current.agentId = parsedAgentId.data;
    current.assignedBy = new Types.ObjectId(actorId);
    current.isActive = true;
    await current.save();
    return current;
  }
  return NineanceAgentAssignment.create({
    userId: new Types.ObjectId(userId),
    agentId: parsedAgentId.data,
    assignedBy: new Types.ObjectId(actorId),
    isActive: true,
  });
}

export async function unassignNineanceAgent(userId: string) {
  if (!Types.ObjectId.isValid(userId)) throw new AppError("Invalid CRM user ID.", 400, "INVALID_USER_ID");
  const assignment = await NineanceAgentAssignment.findOneAndUpdate(
    { userId, isActive: true }, { $set: { isActive: false } }, { returnDocument: "after" },
  );
  if (!assignment) throw new AppError("No database-managed agent assignment was found for this user.", 404, "NINEANCE_ASSIGNMENT_NOT_FOUND");
  return assignment;
}
