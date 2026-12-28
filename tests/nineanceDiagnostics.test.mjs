import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { getNineanceDiagnostics } from "../dist/services/nineanceDiagnostics.service.js";
import { getNineanceDiagnosticsController } from "../dist/controllers/nineanceDiagnostics.controller.js";
import { CallLog } from "../dist/models/CallLog.js";

test("diagnostics match CRM calls to 9ance records without exposing secrets or numbers", async (t) => {
  process.env.NINEANCE_ACCESS_TOKEN = `x.${Buffer.from('{"exp":1800000000}').toString("base64url")}.y`;
  const createdAt = new Date("2026-12-28T12:00:00Z");
  const log = { createdAt, callStatus: "requested", externalCallId: "call-1", toNumber: "9876543210", fromNumber: "07316951269" };
  t.mock.method(CallLog, "find", () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [log] }));
  t.mock.method(axios, "get", async (url) => {
    if (url.includes("config/")) return { status: 200, data: { provider_key: "indiavoice", webhook_url: "https://example.test/SECRET/" } };
    if (url.includes("agents/")) return { status: 200, data: [{ id: "agent-abcdef", sip_password: "SECRET" }] };
    if (url.includes("live/")) return { status: 401, data: { detail: "Token expired" } };
    return { status: 200, data: { count: 2, results: [
      { id: "call-1", status: "initiated", to_number: "09876543210", recording_url: "SECRET" },
      // Same call under another ID, stamped in IST but labelled UTC.
      { id: "call-2", status: "no_answer", to_number: "09876543210", started_at: "2026-12-28T17:30:05Z" },
    ] } };
  });

  const report = await getNineanceDiagnostics();
  assert.equal(report.calls[0].matchedById.history[0].status, "initiated");
  assert.equal(report.calls[0].sameNumberAndTimeButDifferentId.history[0].id, "call-2");
  assert.equal(report.feeds.live.httpStatus, 401);
  assert.equal(report.feeds.live.detail, "Token expired");
  assert.equal(report.config.hasWebhookUrl, true);
  assert.equal(report.tokenExpiresAt, "2027-01-15T08:00:00.000Z");
  const text = JSON.stringify(report);
  for (const secret of ["SECRET", "9876543210", "07316951269", process.env.NINEANCE_ACCESS_TOKEN]) assert.ok(!text.includes(secret), secret);
});

test("diagnostics are refused for non-Head users", async () => {
  let error;
  await getNineanceDiagnosticsController({ user: { role: "admin" } }, {}, (value) => { error = value; });
  assert.equal(error.statusCode, 403);
});
