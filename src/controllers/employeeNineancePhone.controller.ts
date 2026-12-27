import type { RequestHandler } from "express";
import axios from "axios";
import { z } from "zod";
import { NineanceAgentAssignment } from "../models/NineanceAgentAssignment.js";
import { getTelephonySession } from "../services/telephony.service.js";

const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1) }).strict();
const uuidSchema = z.uuid();

export const getEmployeeNineancePhoneController: RequestHandler = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Enter your 9ance email address and password." });
      return;
    }

    const crmUserId = req.user!.id;
    if (!(await getTelephonySession(crmUserId)).canCall) {
      res.status(403).json({ success: false, message: "In-app audio is not enabled for your assigned agent line." });
      return;
    }

    const assignment = await NineanceAgentAssignment.findOne({ userId: crmUserId, isActive: true }).select("agentId").lean();
    if (!assignment) {
      res.status(409).json({ success: false, message: "Your 9ance agent is not assigned in Dealquix.", blockers: ["agent_not_linked"] });
      return;
    }

    const adminToken = process.env.NINEANCE_ACCESS_TOKEN?.trim();
    if (!adminToken || /\s/.test(adminToken)) {
      res.status(503).json({ success: false, message: "9ance administration credentials are not configured." });
      return;
    }

    // Authenticate with the employee's own 9ance account. Credentials are
    // used only for this request and are never persisted or logged.
    const { email, password: loginPassword } = parsed.data;
    const login = await axios.post("https://crmapi.9ance.com/api/auth/login/", {
      email,
      password: loginPassword,
    }, {
      timeout: 10000, maxRedirects: 0, maxContentLength: 65536, validateStatus: () => true,
    });
    const accessToken = login.data?.access;
    const nineanceUserId = uuidSchema.safeParse(login.data?.user_id ?? login.data?.user?.id);
    if (login.status < 200 || login.status >= 300 || typeof accessToken !== "string" || !nineanceUserId.success) {
      const responseMessage = [login.data?.detail, login.data?.message, login.data?.error]
        .find((value) => typeof value === "string");
      const rawDetails: unknown = login.data?.details;
      const detailObject = rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
        ? rawDetails as Record<string, unknown>
        : null;
      const nonFieldErrors = detailObject?.non_field_errors;
      const safeNonFieldErrors = Array.isArray(nonFieldErrors)
        ? nonFieldErrors.slice(0, 5).map((entry: unknown) => typeof entry === "string" ? entry.slice(0, 180) : entry && typeof entry === "object" ? Object.keys(entry as Record<string, unknown>).sort() : typeof entry)
        : typeof nonFieldErrors === "string" ? nonFieldErrors.slice(0, 180) : undefined;
      const safeDetails = detailObject
        ? { fields: Object.keys(detailObject).sort(), non_field_errors: safeNonFieldErrors }
        : Array.isArray(rawDetails)
          ? rawDetails.slice(0, 10).map((entry: unknown) => {
              const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
              const message = typeof item.message === "string" ? item.message : typeof item.msg === "string" ? item.msg : undefined;
              return { message: message?.slice(0, 180), type: typeof item.type === "string" ? item.type : undefined };
            })
          : typeof rawDetails === "string" ? rawDetails.slice(0, 300) : null;
      console.warn("[9ance] Employee 9ance email login was rejected or returned an unexpected response.", {
        httpStatus: login.status,
        responseFields: login.data && typeof login.data === "object" ? Object.keys(login.data).sort() : [],
        accessTokenPresent: typeof accessToken === "string" && accessToken.length > 0,
        userIdPresent: typeof (login.data?.user_id ?? login.data?.user?.id) === "string",
        detail: typeof responseMessage === "string" ? responseMessage.slice(0, 180) : null,
        validationDetails: safeDetails,
      });
      res.status(401).json({ success: false, message: "9ance email/password login failed. Check the Render logs for the safe login diagnostic." });
      return;
    }

    const headers = { Authorization: `Bearer ${accessToken}` };
    const agentResponse = await axios.get("https://crmapi.9ance.com/api/telephony/agents/me/", {
      headers, timeout: 10000, maxRedirects: 0, maxContentLength: 65536, validateStatus: () => true,
    });
    const agent = agentResponse.data?.agent ?? agentResponse.data?.data?.agent ?? agentResponse.data?.data ?? agentResponse.data;
    const agentId = uuidSchema.safeParse(agent?.id);
    if (agentResponse.status < 200 || agentResponse.status >= 300 || !agentId.success) {
      res.status(409).json({ success: false, message: "9ance could not identify the agent belonging to this login." });
      return;
    }

    // The employee login must resolve to the exact agent already assigned in Dealquix.
    // Never silently switch an employee to a different agent.
    if (agentId.data !== assignment.agentId) {
      console.warn("[9ance] Employee login agent did not match the Dealquix assignment.", {
        crmUserId,
        expectedAgentIdSuffix: assignment.agentId.slice(-6),
        employeeAgentIdSuffix: agentId.data.slice(-6),
      });
      res.status(409).json({ success: false, message: "This 9ance login belongs to a different agent than the one assigned to your Dealquix account. Ask your administrator to verify the assignment." });
      return;
    }

    // Reconcile the provider's CRM-user mapping using the UUID returned by the
    // employee's own authenticated login, never the MongoDB ObjectId.
    const mapped = await axios.post(
      `https://crmapi.9ance.com/api/telephony/agents/${assignment.agentId}/assign/`,
      { user_id: nineanceUserId.data },
      { headers: {
        Authorization: `Bearer ${adminToken}`,
        ...(process.env.NINEANCE_SERVICE_TOKEN?.trim() && { "X-Service-Token": process.env.NINEANCE_SERVICE_TOKEN.trim() }),
      }, timeout: 10000, maxRedirects: 0, maxContentLength: 65536, validateStatus: () => true },
    );
    if (mapped.status < 200 || mapped.status >= 300) {
      console.error("[9ance] Could not reconcile employee UUID mapping.", { httpStatus: mapped.status, agentIdSuffix: assignment.agentId.slice(-6) });
      res.status(502).json({ success: false, message: "SIP details were found, but 9ance could not confirm the employee mapping. Contact your administrator." });
      return;
    }

    const dialer = await axios.get("https://crmapi.9ance.com/api/telephony/dialer/config/", {
      headers, timeout: 10000, maxRedirects: 0, maxContentLength: 65536, validateStatus: () => true,
    });
    const data = dialer.data;
    const dialerAgentId = uuidSchema.safeParse(data?.agent?.id);
    if (dialer.status < 200 || dialer.status >= 300 || data?.ready !== true || data?.mode !== "sip" || !dialerAgentId.success || dialerAgentId.data !== assignment.agentId) {
      const blockers = Array.isArray(data?.blockers) ? data.blockers.filter((value: unknown) => typeof value === "string").slice(0, 10) : [];
      console.warn("[9ance] Employee browser dialer is not ready.", {
        httpStatus: dialer.status,
        ready: data?.ready === true,
        mode: typeof data?.mode === "string" ? data.mode : null,
        blockers,
      });
      res.status(409).json({ success: false, message: "9ance did not return a ready SIP configuration for this employee account.", blockers });
      return;
    }

    const sip = data.sip;
    const ws = data.ws;
    const username = typeof sip?.username === "string" ? sip.username : "";
    const password = typeof sip?.password === "string" ? sip.password : "";
    const aor = typeof sip?.uri === "string" ? sip.uri : "";
    const websocket = typeof ws?.url === "string" ? ws.url : "";
    if (!username || !password || !aor.startsWith("sip:") || !websocket.startsWith("wss://")) {
      res.status(409).json({ success: false, message: "9ance returned an incomplete SIP configuration.", blockers: ["sip_configuration_incomplete"] });
      return;
    }

    const ice = data.ice;
    const stun = Array.isArray(ice?.stun) ? ice.stun.filter((value: unknown) => typeof value === "string" && value.length > 0) : [];
    const turn = Array.isArray(ice?.turn) ? ice.turn.filter((value: unknown) => value && typeof value === "object") : [];
    res.json({
      success: true,
      data: {
        username, password, aor, websocket,
        iceServers: [...stun.map((urls: string) => ({ urls })), ...turn],
      },
    });
  } catch (error) {
    next(error);
  }
};
