import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import axios from "axios";
import { getBrowserPhoneController } from "../dist/controllers/browserPhone.controller.js";
import { getBrowserPhone, findNineanceCall } from "../dist/services/nineance.service.js";
import { NineanceAgentAssignment } from "../dist/models/NineanceAgentAssignment.js";
import { NineanceSipCredential } from "../dist/models/NineanceSipCredential.js";
import { User } from "../dist/models/User.js";
import { getNineanceStatusUpdate } from "../dist/controllers/liveCall.controller.js";

const userId = "507f1f77bcf86cd799439011";
const agentId = "0d252bdb-fabd-44b9-9c67-fc1606f2448c";
const otherAgent = "0d252bdb-fabd-44b9-9c67-fc1606f2448d";
const config = { token: "test-token", agentId };
const chain = (value) => ({ select() { return this; }, lean: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const dialer = (id = agentId) => ({ ready: true, mode: "sip", agent: { id }, sip: { username: "test-agent", password: "test-only", uri: "sip:agent@example.test" }, ws: { url: "wss://sip.example.test/ws" }, ice: { stun: ["stun:stun.example.test"], turn: [{ urls: "turn:turn.example.test", username: "test", credential: "test-only" }] } });
function setup(t) {
  process.env.NINEANCE_ACCESS_TOKEN = config.token;
  t.mock.method(NineanceAgentAssignment, "findOne", () => chain({ agentId, isActive: true }));
  t.mock.method(User, "findById", () => chain({ isActive: true }));
}
async function controller() {
  let body, error;
  const headers = {};
  const res = { set(key, value) { headers[key] = value; return this; }, status() { return this; }, json(value) { body = value; return this; } };
  await getBrowserPhoneController({ user: { id: userId } }, res, (value) => { error = value; });
  return { body, error, headers };
}

test("browser audio uses 9ance's scoped settings, including STUN/TURN, without needing saved SIP credentials", async (t) => {
  setup(t);
  let localReads = 0;
  t.mock.method(NineanceSipCredential, "findOne", () => { localReads++; return chain(null); });
  t.mock.method(axios, "get", async (url, options) => {
    assert.equal(url, "https://crmapi.9ance.com/api/telephony/dialer/config/");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    return { status: 200, data: dialer() };
  });
  const result = await controller();
  assert.equal(result.error, undefined);
  assert.equal(result.body.data.source, "provider");
  assert.equal(result.body.data.username, "test-agent");
  assert.deepEqual(result.body.data.iceServers, [{ urls: "stun:stun.example.test" }, { urls: "turn:turn.example.test", username: "test", credential: "test-only" }]);
  assert.equal(localReads, 0);
  assert.equal(result.headers["Cache-Control"], "no-store");
});

test("a different 9ance agent's SIP password is never returned to the CRM user", async (t) => {
  setup(t);
  t.mock.method(NineanceSipCredential, "findOne", () => chain(null));
  t.mock.method(axios, "get", async () => ({ status: 200, data: dialer(otherAgent) }));
  const result = await controller();
  assert.equal(result.body, undefined);
  assert.equal(result.error.code, "NINEANCE_AUDIO_CONFIGURATION_REQUIRED");
  assert(!result.error.message.includes("test-only"));
});

test("explicit provider blockers prevent browser registration even if ready is true", async (t) => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: { ...dialer(), blockers: ["agent_not_active"] } }));
  const result = await getBrowserPhone(config);
  assert.equal(result.ready, false);
  assert(result.blockers.includes("agent_not_active"));
});

test("a provider-disabled agent cannot bypass the restriction with saved SIP settings", async (t) => {
  setup(t);
  t.mock.method(NineanceSipCredential, "findOne", () => { throw new Error("Must not read local credentials for a disabled agent"); });
  t.mock.method(axios, "get", async () => ({ status: 200, data: { ...dialer(), ready: false, blockers: ["agent_not_active"] } }));
  const result = await controller();
  assert.equal(result.error.code, "NINEANCE_DIALER_BLOCKED");
});

test("stored SIP fallback stays bound to the assigned agent and uses explicit ICE settings", async (t) => {
  setup(t);
  const key = Buffer.alloc(32, 7), iv = Buffer.alloc(12, 9);
  process.env.NINEANCE_SIP_ENCRYPTION_KEY = key.toString("base64");
  process.env.NINEANCE_ICE_SERVERS = JSON.stringify([{ urls: "stun:stun.example.test" }]);
  t.after(() => { delete process.env.NINEANCE_ICE_SERVERS; delete process.env.NINEANCE_SIP_ENCRYPTION_KEY; });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update("test-only", "utf8"), cipher.final()]);
  const stored = { agentId, sipUsername: "local-agent", sipUri: "sip:agent@example.test", websocketUrl: "wss://sip.example.test/ws", encryptedPassword: [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64")).join(".") };
  t.mock.method(NineanceSipCredential, "findOne", () => chain(stored));
  t.mock.method(axios, "get", async () => ({ status: 503, data: {} }));
  const result = await controller();
  assert.equal(result.error, undefined);
  assert.equal(result.body.data.source, "stored");
  assert.equal(result.body.data.password, "test-only");
  assert.deepEqual(result.body.data.iceServers, [{ urls: "stun:stun.example.test" }]);
  stored.agentId = otherAgent;
  assert.equal((await controller()).error.code, "NINEANCE_AUDIO_CONFIGURATION_REQUIRED");
});

test("insecure provider transports and missing SIP fields never reach the browser", async (t) => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: { ...dialer(), ws: { url: "ws://insecure.example.test" } } }));
  assert.equal((await getBrowserPhone(config)).ready, false);
});

test("call feeds accept arrays and pagination, prefer a final record, and isolate account caches", async (t) => {
  let requests = 0;
  const urls = [];
  t.mock.method(axios, "get", async (url, options) => {
    requests++;
    urls.push(String(url));
    const id = options.headers.Authorization.includes("second-account") ? "second-call" : "first-call";
    return { data: url.includes("/live/") ? [{ id, status: "answered" }] : { results: [{ id, status: "completed", ended_at: "2026-12-28T12:00:00Z" }] } };
  });
  const first = { ...config, token: "feed-first-account" };
  assert.equal((await findNineanceCall(first, "first-call")).status, "completed");
  assert(urls.some((url) => url.includes("sync=1")));
  await findNineanceCall(first, "first-call");
  assert.equal(requests, 2);
  assert.equal((await findNineanceCall({ ...config, token: "feed-second-account" }, "second-call")).id, "second-call");
  assert.equal(requests, 4);
});

test("findNineanceCall matches numeric provider_call_id and call_id", async (t) => {
  t.mock.method(axios, "get", async (url) => ({
    data: url.includes("/live/") ? [] : { results: [{ provider_call_id: 12551133, status: "no_answer", ended_at: "2026-12-28T18:42:00Z" }] },
  }));
  const byProviderId = await findNineanceCall({ ...config, token: "feed-numeric-provider-id" }, "missing-uuid", "12551133");
  assert.equal(byProviderId.status, "no_answer");
  t.mock.method(axios, "get", async (url) => ({
    data: url.includes("/live/") ? [] : { results: [{ call_id: "cbdf8971-ffb3-4f39-ae13-611dc727145c", status: "completed", ended_at: "2026-12-28T18:42:00Z" }] },
  }));
  const byCallId = await findNineanceCall({ ...config, token: "feed-call-id-key" }, "cbdf8971-ffb3-4f39-ae13-611dc727145c");
  assert.equal(byCallId.status, "completed");
});

test("call status mapping distinguishes ringing, answered, rejected and completed talk time", () => {
  assert.equal(getNineanceStatusUpdate({ status: "ringing" }).callStatus, "started");
  const answered = getNineanceStatusUpdate({ status: "answered", answered_at: "2026-12-28T12:00:00Z" });
  assert.equal(answered.callStatus, "answered");
  const ended = getNineanceStatusUpdate({ status: "completed", ended_at: "2026-12-28T12:02:00Z" }, answered.answeredAt);
  assert.equal(ended.callStatus, "ended"); assert.equal(ended.duration, 120);
  assert.equal(getNineanceStatusUpdate({ status: "rejected" }).callStatus, "rejected");
  assert.equal(getNineanceStatusUpdate({ status: "no_answer" }).callStatus, "missed");
  assert.equal(getNineanceStatusUpdate({ status: "failed" }).callStatus, "failed");
});

test("findNineanceCall searches by phone when the call is not on the first history page", async (t) => {
  const urls = [];
  t.mock.method(axios, "get", async (url) => {
    urls.push(url);
    return { data: { results: url.includes("phone=") ? [{ id: "wanted", status: "no_answer" }] : [{ id: "other" }] } };
  });
  const record = await findNineanceCall(
    { ...config, token: "feed-phone-search" }, "wanted", undefined,
    { number: "9876543210", createdAt: new Date("2026-12-29T10:00:00Z") },
  );
  assert.equal(record.status, "no_answer");
  const query = new URL(urls.at(-1)).searchParams;
  assert.equal(query.get("phone"), "9876543210");
  assert.equal(query.get("since"), "2026-12-28T10:00:00.000Z");
  assert.equal(query.get("sync"), "1");
});
