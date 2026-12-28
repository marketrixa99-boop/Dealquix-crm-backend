import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { requestNineanceCall } from "../dist/services/nineance.service.js";
import { startTelephonyCall } from "../dist/services/telephony.service.js";
import { NineanceAgentAssignment } from "../dist/models/NineanceAgentAssignment.js";
import { CallLog } from "../dist/models/CallLog.js";
import { User } from "../dist/models/User.js";
import { TelephonyCallLock, TelephonyRateBucket } from "../dist/models/TelephonyControl.js";

const user = { id: "507f1f77bcf86cd799439011", role: "head", branches: [], branchId: [] };
const agentId = "0d252bdb-fabd-44b9-9c67-fc1606f2448c";
const requestId = "0d252bdb-fabd-44b9-9c67-fc1606f2448d";
const chain = (value) => ({ select() { return this; }, lean: async () => value });

test("9ance receives its documented call payload, with the Indian prefix removed", async (t) => {
  t.mock.method(axios, "post", async (url, body, options) => {
    assert.equal(url, "https://crmapi.9ance.com/api/telephony/calls/click-to-call/");
    assert.deepEqual(body, { customer_number: "9876543210", agent_id: agentId });
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.maxRedirects, 0);
    return { status: 200, data: { success: true, call_id: requestId } };
  });
  assert.equal((await requestNineanceCall({ token: "test-token" }, agentId, "919876543210")).callId, requestId);
});

test("manual dialing normalizes Indian formats, rejects invalid numbers, and replays without another provider call", async (t) => {
  process.env.NINEANCE_ACCESS_TOKEN = "test-token";
  t.mock.method(NineanceAgentAssignment, "findOne", () => chain({ agentId, isActive: true }));
  t.mock.method(User, "findById", () => chain({ isActive: true }));
  let saved = null, requests = 0;
  t.mock.method(CallLog, "findOne", () => chain(saved));
  t.mock.method(CallLog, "create", async (value) => { saved = { ...value }; });
  t.mock.method(CallLog, "updateOne", async (_filter, value) => { Object.assign(saved, value.$set); });
  t.mock.method(TelephonyCallLock, "findOneAndUpdate", async () => ({}));
  t.mock.method(TelephonyRateBucket, "findOneAndUpdate", async () => ({}));
  t.mock.method(axios, "post", async (_url, body) => {
    requests++;
    assert.equal(body.customer_number, "9876543210");
    return { status: 200, data: { success: true, call_id: requestId } };
  });
  for (const number of ["9876543210", "+91 98765 43210", "09876543210"]) {
    saved = null;
    const result = await startTelephonyCall(user, { number, requestId });
    assert.equal(result.accepted, true);
    assert.equal(result.number, "9876543210");
    const before = requests;
    await startTelephonyCall(user, { number, requestId });
    assert.equal(requests, before);
  }
  for (const number of ["123", "98*76543210", "+44 1234567890"]) {
    await assert.rejects(startTelephonyCall(user, { number, requestId }), (error) => error.code === "INVALID_PHONE_NUMBER");
  }
});

function mockCall(t, provider) {
  process.env.NINEANCE_ACCESS_TOKEN = "test-token";
  t.mock.method(NineanceAgentAssignment, "findOne", () => chain({ agentId, isActive: true }));
  t.mock.method(User, "findById", () => chain({ isActive: true }));
  let saved = null, requests = 0, releases = 0;
  t.mock.method(CallLog, "findOne", () => chain(saved));
  t.mock.method(CallLog, "create", async (value) => { saved = { ...value }; });
  t.mock.method(CallLog, "updateOne", async (_filter, value) => { Object.assign(saved, value.$set); });
  t.mock.method(TelephonyCallLock, "findOneAndUpdate", async () => ({}));
  t.mock.method(TelephonyCallLock, "deleteOne", async () => { releases++; });
  t.mock.method(TelephonyRateBucket, "findOneAndUpdate", async () => ({}));
  t.mock.method(axios, "post", async (...args) => { requests++; return provider(...args); });
  return { get saved() { return saved; }, get requests() { return requests; }, get releases() { return releases; } };
}
for (const [status, data, code] of [
  [400, {}, "NINEANCE_CALL_REJECTED"], [401, {}, "NINEANCE_API_AUTH"],
  [403, {}, "NINEANCE_API_ACCESS"], [404, {}, "NINEANCE_AGENT_OR_CONFIG_MISSING"],
  [429, {}, "NINEANCE_RATE_LIMIT"], [503, { provider_error: "rate_limited" }, "NINEANCE_RATE_LIMIT"],
  [200, { success: false }, "NINEANCE_CALL_REJECTED"],
]) test(`9ance ${status} rejection (${code}) is logged without automatic retry`, async (t) => {
  const current = mockCall(t, async () => ({ status, data }));
  await assert.rejects(startTelephonyCall(user, { number: "9876543210", requestId }), (error) => error.code === code);
  assert.equal(current.saved.callStatus, "failed");
  assert.equal(current.releases, 1);
  assert.equal(current.requests, 1);
});
test("a timed-out or ambiguous call is retained and never automatically sent twice", async (t) => {
  const current = mockCall(t, async () => { throw new axios.AxiosError("timeout", "ECONNABORTED"); });
  await assert.rejects(startTelephonyCall(user, { number: "9876543210", requestId }), (error) => error.code === "NINEANCE_OUTCOME_UNKNOWN");
  assert.equal(current.saved.callStatus, "unknown"); assert.equal(current.releases, 0);
  await assert.rejects(startTelephonyCall(user, { number: "9876543210", requestId }));
  assert.equal(current.requests, 1);
});
test("changing a number cannot reuse an already-submitted request ID", async (t) => {
  const current = mockCall(t, async () => ({ status: 200, data: { success: true, call_id: requestId } }));
  await startTelephonyCall(user, { number: "9876543210", requestId });
  await assert.rejects(startTelephonyCall(user, { number: "9876543211", requestId }), (error) => error.code === "REQUEST_ID_CONFLICT");
  assert.equal(current.requests, 1);
});
test("cooldown and CRM rate limits prevent provider requests", async (t) => {
  const current = mockCall(t, async () => { throw new Error("Must not reach provider"); });
  TelephonyCallLock.findOneAndUpdate = async () => { throw { code: 11000 }; };
  await assert.rejects(startTelephonyCall(user, { number: "9876543210", requestId }), (error) => error.code === "CALL_COOLDOWN");
  assert.equal(current.saved, null);
  TelephonyCallLock.findOneAndUpdate = async () => ({});
  TelephonyRateBucket.findOneAndUpdate = async () => { throw { code: 11000 }; };
  await assert.rejects(startTelephonyCall(user, { number: "9876543210", requestId }), (error) => error.code === "TELEPHONY_RATE_LIMIT");
  assert.equal(current.saved.callStatus, "failed"); assert.equal(current.requests, 0);
});
test("202 initiated responses need a valid call ID and must not contain an explicit failure", async (t) => {
  let data = { status: "initiated", id: requestId };
  t.mock.method(axios, "post", async () => ({ status: 202, data }));
  assert.equal((await requestNineanceCall({ token: "test-token" }, agentId, "9876543210")).callId, requestId);
  data = { ...data, success: false };
  assert.equal((await requestNineanceCall({ token: "test-token" }, agentId, "9876543210")).callId, undefined);
});
