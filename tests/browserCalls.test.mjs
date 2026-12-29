import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import axios from "axios";
process.env.MONGO_URI = "mongodb://127.0.0.1/isolated-browser-calls-test";
process.env.JWT_SECRET = "isolated-browser-calls-test-secret";
process.env.NINEANCE_ACCESS_TOKEN = "test-only-provider-token";
const { default: routes } = await import("../dist/routes/dialer.routes.js");
const { errorHandler } = await import("../dist/middleware/error.middleware.js");
const { User } = await import("../dist/models/User.js");
const { Lead } = await import("../dist/models/Lead.js");
const { CallLog } = await import("../dist/models/CallLog.js");
const { NineanceAgentAssignment } = await import("../dist/models/NineanceAgentAssignment.js");
const uid = "507f1f77bcf86cd799439011", branch = "507f1f77bcf86cd799439012", leadId = "507f1f77bcf86cd799439013";
const agent = "0d252bdb-fabd-44b9-9c67-fc1606f2448c";
const chain = (value) => ({ select() { return this; }, sort() { return this; }, lean: async () => value });

async function setup(t) {
  const state = { logs: new Map(), assigned: true, lead: null, hideExisting: false };
  t.mock.method(User, "findById", () => chain({ _id: uid, name: "Test", email: "test@example.test", role: "employee", branches: [branch], isActive: true }));
  t.mock.method(NineanceAgentAssignment, "findOne", () => chain({ agentId: agent, isActive: state.assigned }));
  t.mock.method(Lead, "findOne", (filter) => { state.leadFilter = filter; return chain(state.lead); });
  t.mock.method(CallLog, "exists", async ({ callId }) => !state.hideExisting && state.logs.has(callId) ? {} : null);
  t.mock.method(CallLog, "create", async (value) => {
    if (state.logs.has(value.callId)) throw Object.assign(new Error("duplicate"), { code: 11000 });
    state.logs.set(value.callId, { ...value });
  });
  t.mock.method(CallLog, "updateOne", async ({ callId, callStatus }, { $set }) => {
    const log = state.logs.get(callId);
    if (typeof callStatus === "string" ? log.callStatus === callStatus : !callStatus.$nin.includes(log.callStatus)) Object.assign(log, $set);
  });
  const app = express(); app.use(express.json()); app.use("/dialer", routes); app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const headers = { Authorization: `Bearer ${jwt.sign({ sub: uid }, process.env.JWT_SECRET)}`, "Content-Type": "application/json" };
  state.put = async (id, body, auth = headers) => (await fetch(`http://127.0.0.1:${server.address().port}/dialer/browser-calls/${id}`, { method: "PUT", headers: auth, body: JSON.stringify(body) })).status;
  state.ready = async () => (await fetch(`http://127.0.0.1:${server.address().port}/dialer/agent-ready`, { method: "POST", headers })).status;
  state.log = (id) => state.logs.get(`browser:${uid}:${id}`);
  return state;
}

test("a browser call is saved from start to end and cannot be changed after it ends", async (t) => {
  const s = await setup(t), id = crypto.randomUUID(), number = "+91 98765 43210";
  assert.equal(await s.put(id, { status: "started", number }), 200);
  assert.equal(s.log(id).callStatus, "started");
  assert.equal(s.log(id).toNumber, "9876543210");
  assert.equal(String(s.log(id).caller), uid);
  assert.equal(String(s.log(id).branch), branch);
  assert.equal(await s.put(id, { status: "answered", number }), 200);
  assert(s.log(id).answeredAt instanceof Date);
  assert.equal(await s.put(id, { status: "ended", number, talkSeconds: 42 }), 200);
  const log = s.log(id);
  assert.equal(log.callStatus, "ended"); assert.equal(log.duration, 42);
  assert.equal(log.endedAt - log.answeredAt, 42000);
  // Late or repeated reports, as after a dropped connection.
  for (const late of [{ status: "started" }, { status: "answered" }, { status: "ended", talkSeconds: 9000 }, { status: "missed" }]) assert.equal(await s.put(id, { ...late, number }), 200);
  assert.equal(log.callStatus, "ended"); assert.equal(log.duration, 42);
  assert.equal(s.logs.size, 1);
});

test("a call whose first reports were lost is still saved, including a simultaneous create", async (t) => {
  const s = await setup(t), id = crypto.randomUUID(), number = "9876543210";
  assert.equal(await s.put(id, { status: "rejected", number, sipCode: 486, talkSeconds: 30 }), 200);
  assert.equal(s.log(id).callStatus, "rejected");
  assert.equal(s.log(id).requestErrorCode, "SIP_486");
  assert.equal(s.log(id).duration, 0);
  const raced = crypto.randomUUID();
  await s.put(raced, { status: "started", number });
  s.hideExisting = true;
  assert.equal(await s.put(raced, { status: "ended", number, talkSeconds: 5 }), 200);
  assert.equal(s.log(raced).duration, 5);
});

test("browser calls enforce sign-in, line assignment, lead access and valid input", async (t) => {
  const s = await setup(t), id = crypto.randomUUID(), number = "9876543210", started = { status: "started", number };
  assert.equal(await s.put(id, started, { "Content-Type": "application/json" }), 401);
  assert.equal(await s.put("not-an-id", started), 400);
  assert.equal(await s.put(id, { ...started, number: "123" }), 400);
  assert.equal(await s.put(id, { status: "requested", number }), 400);
  assert.equal(await s.put(id, { ...started, leadId }), 404);
  assert.equal(String(s.leadFilter.assignedTo), uid);
  s.lead = { _id: leadId, branch, phone: "9876500000" };
  assert.equal(await s.put(id, { ...started, leadId }), 400);
  s.assigned = false;
  assert.equal(await s.put(id, started), 403);
  assert.equal(s.logs.size, 0);
  s.assigned = true; s.lead.phone = "+919876543210";
  assert.equal(await s.put(id, { ...started, leadId }), 200);
  assert.equal(s.log(id).lead, leadId);
});

test("a connected browser line is marked ready at 9ance for incoming calls", async (t) => {
  const s = await setup(t), requests = [];
  let status = 200;
  t.mock.method(axios, "post", async (url, body) => { requests.push([url, body]); return { status, data: {} }; });
  assert.equal(await s.ready(), 200);
  assert.deepEqual(requests, [[`https://crmapi.9ance.com/api/telephony/agents/${agent}/status/`, { status: "ready" }]]);
  status = 403;
  assert.equal(await s.ready(), 502);
  s.assigned = false;
  assert.equal(await s.ready(), 403);
  assert.equal(requests.length, 2);
});

test("incoming calls are saved from the customer, linked to an accessible lead, and never rejected over the number", async (t) => {
  const s = await setup(t), id = crypto.randomUUID();
  s.lead = { _id: leadId, branch, phone: "9876543210" };
  assert.equal(await s.put(id, { direction: "inbound", status: "answered", number: "+919876543210" }), 200);
  assert.equal(await s.put(id, { direction: "inbound", status: "ended", number: "+919876543210", talkSeconds: 12 }), 200);
  const log = s.log(id);
  assert.equal(log.direction, "inbound"); assert.equal(log.fromNumber, "9876543210");
  assert.equal(log.lead, leadId); assert.equal(log.callStatus, "ended"); assert.equal(log.duration, 12);
  assert(s.leadFilter.phone.$in.includes("9876543210"));
  assert.equal(String(s.leadFilter.assignedTo), uid);
  for (const [number, saved] of [["anonymous", ""], ["", ""], ["01141234567", "1141234567"], ["1860", "1860"]]) {
    s.lead = null;
    const other = crypto.randomUUID();
    assert.equal(await s.put(other, { direction: "inbound", status: "missed", number }), 200);
    assert.equal(s.log(other).fromNumber, saved);
    assert.equal(s.log(other).callStatus, "missed");
  }
});
