import { Router } from "express";
import { authenticate } from "../middleware/auth.middleware.js";
import { authorize } from "../middleware/authorize.middleware.js";
import { trackActivity } from "../middleware/auditLogger.middleware.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { getLeadCallHistoryController, getCallLogs, getCallLogById } from "../controllers/dialerController.js";
import { getSession, getSettings, getAgents, clickToCall } from "../controllers/nineance.controller.js";
import { getCurrentLiveCall } from "../controllers/liveCall.controller.js";
import { getBrowserPhoneController } from "../controllers/browserPhone.controller.js";

const router = Router();
router.use(authenticate);
router.get("/session", authorize(PERMISSIONS.CALL_INITIATE), getSession);
router.get("/browser-phone", authorize(PERMISSIONS.CALL_INITIATE), getBrowserPhoneController);
router.get("/live-call", authorize(PERMISSIONS.CALL_INITIATE), getCurrentLiveCall);
router.post("/click-to-call", authorize(PERMISSIONS.CALL_INITIATE),
  trackActivity("CALL_LOG", "NINEANCE_CALL_REQUESTED", () => "Requested an outbound call through 9ance"), clickToCall);
router.get("/settings", authorize(PERMISSIONS.INTEGRATION_VIEW), getSettings);
router.get("/agents", authorize(PERMISSIONS.DIALER_AGENT_VIEW), getAgents);
router.get("/lead/:leadId", authorize(PERMISSIONS.CALL_LOG_VIEW), getLeadCallHistoryController);
router.get("/logs", authorize(PERMISSIONS.CALL_LOG_VIEW), getCallLogs);
router.get("/logs/:id", authorize(PERMISSIONS.CALL_LOG_VIEW), getCallLogById);
export default router;
