import axios from "axios";
import { z } from "zod";
import { Types } from "mongoose";
import { User } from "../models/User.js";
import { NineanceAgentAssignment } from "../models/NineanceAgentAssignment.js";
import { AppError } from "../utils/AppError.js";
import { removeSipCredentials, saveSipCredentials } from "./nineanceSipCredential.service.js";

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

async function fetchAllNineanceAgents(options: ReturnType<typeof credentials>): Promise<unknown[]> {
  const pageSize = 100;
  const maxPages = 100;
  const all: unknown[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await axios.get("https://crmapi.9ance.com/api/telephony/agents/", {
      ...options,
      params: { page, page_size: pageSize },
    });
    const payload = response.data;
    const rows: unknown[] = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.results) ? payload.results : [];
    all.push(...rows);
    if (Array.isArray(payload) || rows.length < pageSize || payload?.next === null) return all;
  }
  throw new AppError("9ance returned too many agent pages to safely process.", 502, "NINEANCE_AGENT_PAGINATION_LIMIT");
}

type NineanceDid = { id?: unknown; provider_did_id?: unknown; number?: unknown; is_default?: unknown; is_active?: unknown };

async function fetchNineanceDids(options: ReturnType<typeof credentials>): Promise<NineanceDid[]> {
  // Refresh DID inventory first, then read the tenant's current DID records.
  await axios.post("https://crmapi.9ance.com/api/telephony/dids/sync/", {}, options);
  const response = await axios.get("https://crmapi.9ance.com/api/telephony/dids/", options);
  const payload = response.data;
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.results) ? payload.results : [];
  return rows.filter((row): row is NineanceDid => !!row && typeof row === "object");
}

function resolveAgentDid(agent: Record<string, unknown>, dids: NineanceDid[]) {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
  const direct = text(agent.effective_did) || text(agent.default_did_number);
  if (direct) return direct;

  const agentDidId = text(agent.default_did);
  if (agentDidId) {
    const assignedDid = dids.find((did) =>
      String(did.id ?? "") === agentDidId || String(did.provider_did_id ?? "") === agentDidId);
    const assignedNumber = text(assignedDid?.number);
    if (assignedNumber) return assignedNumber;
  }

  // 9ance documents the tenant default DID as the fallback when an agent has
  // no individual default DID configured.
  if (!agentDidId) {
    const tenantDefault = dids.find((did) => did.is_default === true && did.is_active !== false);
    return text(tenantDefault?.number);
  }
  return null;
}

function agentSnapshot(agent: Record<string, unknown>, dids: NineanceDid[] = []) {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
  return {
    agentName: text(agent.name) || text(agent.agent_name),
    agentEmail: text(agent.email),
    extension: text(agent.extension),
    didNumber: resolveAgentDid(agent, dids),
    sipUsername: text(agent.sip_username),
    lastSyncedAt: new Date(),
  };
}

function legacyAssignments() {
  try {
    return legacyMapSchema.parse(JSON.parse(process.env.NINEANCE_AGENTS || "{}"));
  } catch {
    return {};
  }
}

/**
 * Normalize the provider WebSocket endpoint. Some Render configurations may
 * contain only the host/root URL; 9ance's browser SIP endpoint requires /ws.
 */
function configuredSipWebsocketUrl() {
  const value = process.env.NINEANCE_SIP_WEBSOCKET_URL?.trim();
  if (!value) {
    throw new AppError("Set NINEANCE_SIP_WEBSOCKET_URL in the backend environment.", 503, "NINEANCE_SIP_TRANSPORT_NOT_CONFIGURED");
  }
  let url: URL;
  try { url = new URL(value); } catch {
    throw new AppError("NINEANCE_SIP_WEBSOCKET_URL is invalid.", 503, "NINEANCE_SIP_TRANSPORT_INVALID");
  }
  if (url.protocol !== "wss:") {
    throw new AppError("NINEANCE_SIP_WEBSOCKET_URL must use secure WSS.", 503, "NINEANCE_SIP_TRANSPORT_INVALID");
  }
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/ws";
  if (url.pathname.replace(/\/+$/, "") !== "/ws") {
    throw new AppError("NINEANCE_SIP_WEBSOCKET_URL must use the /ws path.", 503, "NINEANCE_SIP_WEBSOCKET_PATH_INVALID");
  }
  return url.toString().replace(/\/$/, "");
}

export async function syncNineanceAgents() {
  const options = credentials();
  const response = await axios.post("https://crmapi.9ance.com/api/telephony/agents/sync/", {}, options);
  const [rawAgents, assignments, dids] = await Promise.all([
    fetchAllNineanceAgents(options),
    NineanceAgentAssignment.find({ isActive: true }).select("userId agentId").lean(),
    fetchNineanceDids(options),
  ]);
  const sipDomain = process.env.NINEANCE_SIP_DOMAIN?.trim();
  const websocketUrl = configuredSipWebsocketUrl();
  let credentialsUpdated = 0;

  // Refresh credentials only for agents already assigned to a Dealquix employee.
  // Never share an administrator's SIP identity across employee accounts.
  for (const assignment of assignments) {
    const agent = rawAgents.find((raw) =>
      !!raw && typeof raw === "object"
      && (raw as Record<string, unknown>).id === assignment.agentId
      && (raw as Record<string, unknown>).is_active === true) as Record<string, unknown> | undefined;
    const sipUsername = typeof agent?.sip_username === "string" ? agent.sip_username.trim() : "";
    if (!agent || agent.agent_type !== "sip" || !sipUsername) continue;
    if (!sipDomain || !websocketUrl) {
      throw new AppError("Set NINEANCE_SIP_DOMAIN and NINEANCE_SIP_WEBSOCKET_URL in the backend environment to sync employee SIP credentials.", 503, "NINEANCE_SIP_TRANSPORT_NOT_CONFIGURED");
    }
    await NineanceAgentAssignment.updateOne(
      { _id: assignment._id, isActive: true },
      { $set: agentSnapshot(agent, dids) },
    );
    await saveSipCredentials(String(assignment.userId), {
      username: sipUsername,
      password: sipUsername,
      uri: `sip:${sipUsername}@${sipDomain}`,
      websocketUrl,
    });
    credentialsUpdated += 1;
  }

  return { ...response.data, sipCredentialsUpdated: credentialsUpdated };
}

export async function listNineanceAgentManagement() {
  const options = credentials();
  const [rawAgents, users, assignments] = await Promise.all([
    fetchAllNineanceAgents(options),
    User.find({}).select("_id name email role isActive branches").populate("branches", "name").sort({ name: 1 }).lean(),
    NineanceAgentAssignment.find({}).lean(),
  ]);
  const safeAgents = rawAgents.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const parsedId = agentIdSchema.safeParse(row.id);
    if (!parsedId.success) return [];
    return [{
      id: parsedId.data,
      name: typeof row.name === "string" ? row.name : typeof row.agent_name === "string" ? row.agent_name : "9ance Agent",
      email: typeof row.email === "string" ? row.email : null,
      phone: typeof row.phone === "string" ? row.phone : null,
      extension: typeof row.extension === "string" ? row.extension : null,
      did: typeof row.effective_did === "string" ? row.effective_did : typeof row.default_did_number === "string" ? row.default_did_number : null,
      sipUsername: typeof row.sip_username === "string" ? row.sip_username : null,
      status: typeof row.status === "string" ? row.status : null,
      linkedNineanceUserId: typeof row.user === "string" ? row.user : null,
      linkedNineanceUserName: typeof row.user_name === "string" ? row.user_name : null,
      linkedNineanceUserEmail: typeof row.user_email === "string" ? row.user_email : null,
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

  const [user, rawAgents] = await Promise.all([
    User.findById(userId).select("_id isActive"),
    fetchAllNineanceAgents(credentials()),
  ]);
  if (!user) throw new AppError("CRM user not found.", 404, "USER_NOT_FOUND");
  if (!user.isActive) throw new AppError("Activate the CRM user before assigning a calling agent.", 400, "USER_INACTIVE");

  const selectedAgent = rawAgents.find((raw) =>
    !!raw && typeof raw === "object" && (raw as Record<string, unknown>).id === parsedAgentId.data
      && (raw as Record<string, unknown>).is_active === true) as Record<string, unknown> | undefined;
  if (!selectedAgent) throw new AppError("This 9ance agent was not found or is inactive.", 400, "NINEANCE_AGENT_UNAVAILABLE");
  const sipUsername = typeof selectedAgent.sip_username === "string" ? selectedAgent.sip_username.trim() : "";
  if (!sipUsername || selectedAgent.agent_type !== "sip") {
    throw new AppError("This 9ance agent does not have a usable SIP username.", 409, "NINEANCE_SIP_USERNAME_MISSING");
  }
  const sipDomain = process.env.NINEANCE_SIP_DOMAIN?.trim();
  const websocketUrl = configuredSipWebsocketUrl();
  if (!sipDomain || !websocketUrl) {
    throw new AppError("Set NINEANCE_SIP_DOMAIN and NINEANCE_SIP_WEBSOCKET_URL in the backend environment before assigning SIP agents.", 503, "NINEANCE_SIP_TRANSPORT_NOT_CONFIGURED");
  }
  let parsedWebsocket: URL;
  try { parsedWebsocket = new URL(websocketUrl); } catch {
    throw new AppError("NINEANCE_SIP_WEBSOCKET_URL is invalid.", 503, "NINEANCE_SIP_TRANSPORT_INVALID");
  }
  if (parsedWebsocket.protocol !== "wss:") {
    throw new AppError("NINEANCE_SIP_WEBSOCKET_URL must use secure WSS.", 503, "NINEANCE_SIP_TRANSPORT_INVALID");
  }

  const legacy = legacyAssignments();
  const legacyOwner = Object.entries(legacy).find(([legacyUserId, legacyAgentId]) =>
    legacyAgentId === parsedAgentId.data && legacyUserId !== userId);
  if (legacyOwner) {
    throw new AppError("This agent is still mapped through the legacy configuration for another CRM user. Migrate that assignment before reusing it.", 409, "NINEANCE_AGENT_LEGACY_ASSIGNED");
  }

  const current = await NineanceAgentAssignment.findOne({ userId });
  const conflicting = await NineanceAgentAssignment.findOne({ agentId: parsedAgentId.data, userId: { $ne: userId }, isActive: true });
  if (conflicting) throw new AppError("This 9ance agent is already assigned to another CRM user.", 409, "NINEANCE_AGENT_ALREADY_ASSIGNED");

  // Set the agent to ready by default before linking it to the CRM employee.
  // This updates availability only; it does not change SIP identity/configuration.
  await axios.post(
    `https://crmapi.9ance.com/api/telephony/agents/${parsedAgentId.data}/status/`,
    { status: "ready" },
    credentials(),
  );

  // 9ance expects the external CRM employee UUID in user_id.
  await axios.post(
    `https://crmapi.9ance.com/api/telephony/agents/${parsedAgentId.data}/assign/`,
    { user_id: userId },
    credentials(),
  );

  try {
    const assignment = current
      ? await (async () => {
          current.agentId = parsedAgentId.data;
          Object.assign(current, agentSnapshot(selectedAgent, await fetchNineanceDids(credentials())));
          current.assignedBy = new Types.ObjectId(actorId);
          current.isActive = true;
          return current.save();
        })()
      : await NineanceAgentAssignment.create({
          userId: new Types.ObjectId(userId),
          agentId: parsedAgentId.data,
          ...agentSnapshot(selectedAgent, await fetchNineanceDids(credentials())),
          assignedBy: new Types.ObjectId(actorId),
          isActive: true,
        });

    // 9ance support confirmed that each SIP password is identical to its SIP username.
    // Build the AOR from the configured provider domain; never infer it from the phone number.
    await saveSipCredentials(userId, {
      username: sipUsername,
      password: sipUsername,
      uri: `sip:${sipUsername}@${sipDomain}`,
      websocketUrl,
    });
    return assignment;
  } catch {
    // Compensate the provider assignment if CRM persistence fails.
    try {
      await axios.post(
        `https://crmapi.9ance.com/api/telephony/agents/${parsedAgentId.data}/assign/`,
        { user_id: null },
        credentials(),
      );
    } catch {
      console.error("[9ance] Assignment compensation failed; provider and CRM may need reconciliation.", {
        userId,
        agentId: parsedAgentId.data,
      });
    }
    throw new AppError(
      "The 9ance assignment was accepted but Dealquix could not save it. The provider assignment was rolled back where possible; verify the agent mapping before retrying.",
      502,
      "NINEANCE_ASSIGNMENT_PERSISTENCE_FAILED",
    );
  }
}

export async function unassignNineanceAgent(userId: string) {
  if (!Types.ObjectId.isValid(userId)) throw new AppError("Invalid CRM user ID.", 400, "INVALID_USER_ID");
  const existing = await NineanceAgentAssignment.findOne({ userId, isActive: true });
  if (!existing) throw new AppError("No database-managed agent assignment was found for this user.", 404, "NINEANCE_ASSIGNMENT_NOT_FOUND");

  await axios.post(
    `https://crmapi.9ance.com/api/telephony/agents/${existing.agentId}/assign/`,
    { user_id: null },
    credentials(),
  );
  try {
    const assignment = await NineanceAgentAssignment.findOneAndUpdate(
      { userId, isActive: true }, { $set: { isActive: false } }, { returnDocument: "after" },
    );
    if (!assignment) throw new Error("Assignment record disappeared during unassignment.");
    await removeSipCredentials(userId);
    return assignment;
  } catch {
    // Restore the provider mapping if the CRM could not persist the unassignment.
    try {
      await axios.post(
        `https://crmapi.9ance.com/api/telephony/agents/${existing.agentId}/assign/`,
        { user_id: userId },
        credentials(),
      );
    } catch {
      console.error("[9ance] Unassignment compensation failed; provider and CRM may need reconciliation.", {
        userId,
        agentId: existing.agentId,
      });
    }
    throw new AppError(
      "Dealquix could not save the unassignment. The provider mapping was restored where possible; verify the mapping before retrying.",
      502,
      "NINEANCE_UNASSIGNMENT_PERSISTENCE_FAILED",
    );
  }
}
