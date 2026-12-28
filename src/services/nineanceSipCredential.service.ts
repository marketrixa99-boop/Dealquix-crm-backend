import { z } from "zod";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { NineanceSipCredential } from "../models/NineanceSipCredential.js";
import { NineanceAgentAssignment } from "../models/NineanceAgentAssignment.js";
import { AppError } from "../utils/AppError.js";

const iceServerSchema = z.object({
  urls: z.union([z.string().regex(/^(stun|stuns|turn|turns):/), z.array(z.string().regex(/^(stun|stuns|turn|turns):/)).min(1)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});
function configuredIceServers() {
  try {
    return z.array(iceServerSchema).parse(JSON.parse(process.env.NINEANCE_ICE_SERVERS || "[]"));
  } catch {
    throw new AppError("Browser audio network settings are invalid. Contact your administrator.", 503, "SIP_ICE_CONFIGURATION_INVALID");
  }
}

function encryptionKey() {
  const value = process.env.NINEANCE_SIP_ENCRYPTION_KEY?.trim();
  if (!value) throw new AppError("SIP credential encryption is not configured. Contact your CRM administrator.", 503, "SIP_ENCRYPTION_NOT_CONFIGURED");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw new AppError("SIP credential encryption key is invalid. Contact your CRM administrator.", 503, "SIP_ENCRYPTION_KEY_INVALID");
  return key;
}

function encrypt(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

function decrypt(value: string) {
  const [iv, tag, payload] = value.split(".");
  if (!iv || !tag || !payload) throw new AppError("Stored SIP credentials could not be read. Please save them again.", 500, "SIP_CREDENTIAL_DECRYPT_FAILED");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(payload, "base64")), decipher.final()]).toString("utf8");
}

function validateSipInput(input: { username: string; password: string; uri: string; websocketUrl: string }) {
  const username = input.username.trim();
  const uri = input.uri.trim();
  const websocketUrl = input.websocketUrl.trim();
  if (!username || username.length > 100) throw new AppError("Enter a valid SIP username.", 400, "SIP_USERNAME_INVALID");
  if (!input.password || input.password.length > 512) throw new AppError("Enter a valid SIP password.", 400, "SIP_PASSWORD_INVALID");
  if (!uri.startsWith("sip:") || uri.length > 255) throw new AppError("Enter the SIP URI supplied by 9ance.", 400, "SIP_URI_INVALID");
  let ws: URL;
  try { ws = new URL(websocketUrl); } catch { throw new AppError("Enter a valid SIP WebSocket URL supplied by 9ance.", 400, "SIP_WEBSOCKET_INVALID"); }
  if (ws.protocol !== "wss:") throw new AppError("The SIP WebSocket URL must use secure WSS.", 400, "SIP_WEBSOCKET_INSECURE");
  return { username, uri, websocketUrl, normalized: username.toLowerCase() };
}

export async function getSipCredentialStatus(userId: string) {
  const [assignment, credential] = await Promise.all([
    NineanceAgentAssignment.findOne({ userId, isActive: true }).select("agentId").lean(),
    NineanceSipCredential.findOne({ userId }).select("sipUsername sipUri websocketUrl verifiedAt agentId").lean(),
  ]);
  return {
    agentAssigned: !!assignment,
    configured: !!credential,
    verified: !!credential?.verifiedAt && credential.agentId === assignment?.agentId,
    username: credential?.sipUsername || null,
    sipUri: credential?.sipUri || null,
    websocketUrl: credential?.websocketUrl || null,
    verifiedAt: credential?.verifiedAt || null,
  };
}

export async function saveSipCredentials(userId: string, input: { username: string; password: string; uri: string; websocketUrl: string }) {
  const assignment = await NineanceAgentAssignment.findOne({ userId, isActive: true }).select("agentId").lean();
  if (!assignment) throw new AppError("Your 9ance agent must be assigned before configuring SIP.", 409, "NINEANCE_AGENT_NOT_ASSIGNED");
  const parsed = validateSipInput(input);
  const encryptedPassword = encrypt(input.password);
  try {
    const current = await NineanceSipCredential.findOne({ userId }).select("+encryptedPassword");
    if (current) {
      current.agentId = assignment.agentId;
      current.sipUsername = parsed.username;
      current.normalizedSipUsername = parsed.normalized;
      current.encryptedPassword = encryptedPassword;
      current.sipUri = parsed.uri;
      current.websocketUrl = parsed.websocketUrl;
      // A newly saved password must be registered again before it is verified.
      current.verifiedAt = undefined;
      await current.save();
    } else {
      await NineanceSipCredential.create({
        userId, agentId: assignment.agentId, sipUsername: parsed.username,
        normalizedSipUsername: parsed.normalized, encryptedPassword,
        sipUri: parsed.uri, websocketUrl: parsed.websocketUrl,
      });
    }
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw new AppError("This SIP username is already linked to another Dealquix account.", 409, "SIP_ACCOUNT_ALREADY_LINKED");
    throw error;
  }
  return getSipCredentialStatus(userId);
}

export async function markSipCredentialsVerified(userId: string) {
  const assignment = await NineanceAgentAssignment.findOne({ userId, isActive: true }).select("agentId").lean();
  const credential = await NineanceSipCredential.findOne({ userId });
  if (!assignment || !credential || credential.agentId !== assignment.agentId) {
    throw new AppError("Save SIP details for your currently assigned 9ance agent first.", 409, "SIP_CONFIGURATION_MISMATCH");
  }
  credential.verifiedAt = new Date();
  await credential.save();
  return getSipCredentialStatus(userId);
}

export async function getVerifiedSipCredentials(userId: string) {
  const assignment = await NineanceAgentAssignment.findOne({ userId, isActive: true }).select("agentId").lean();
  const credential = await NineanceSipCredential.findOne({ userId }).select("+encryptedPassword");
  if (!assignment || !credential || !credential.verifiedAt || credential.agentId !== assignment.agentId) {
    throw new AppError("Configure and verify your SIP line before connecting audio.", 409, "SIP_NOT_VERIFIED");
  }
  return {
    username: credential.sipUsername,
    password: decrypt(credential.encryptedPassword),
    aor: credential.sipUri,
    websocket: credential.websocketUrl,
    iceServers: configuredIceServers(),
  };
}

export async function removeSipCredentials(userId: string) {
  await NineanceSipCredential.deleteOne({ userId });
}


export async function getSipCredentialsForRegistration(userId: string) {
  const assignment = await NineanceAgentAssignment.findOne({ userId, isActive: true }).select("agentId").lean();
  const credential = await NineanceSipCredential.findOne({ userId }).select("+encryptedPassword");
  if (!assignment || !credential || credential.agentId !== assignment.agentId) {
    throw new AppError("Save SIP details for your currently assigned 9ance agent first.", 409, "SIP_CONFIGURATION_MISMATCH");
  }
  return {
    username: credential.sipUsername,
    password: decrypt(credential.encryptedPassword),
    aor: credential.sipUri,
    websocket: credential.websocketUrl,
    iceServers: configuredIceServers(),
  };
}
