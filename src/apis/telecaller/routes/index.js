// Single subrouter for the telecaller module. Mirrors the finance router
// pattern from chesa_api_gateway so the file can be lifted into the main
// gateway with zero changes when the two services merge.
import express from 'express';

import telecallerAuth from '../middleware/auth.js';
import { qualificationGate, designGate } from '../middleware/gates.js';
import upload from '../../../config/upload.js';
import checkSession from '../../../middleware/CheckSession.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';

import { login } from '../controllers/auth.js';
import { createLead, updateTimeline } from '../controllers/leads.js';
import { logAttempt } from '../controllers/attempts.js';
import { rapidQualify, fullQualify } from '../controllers/qualification.js';
import { scheduleZoomMeeting, schedulePhysicalMeeting } from '../controllers/meetings.js';
import { sendRecoveryWhatsapp } from '../controllers/recovery.js';
import { enterDrip, exitDrip } from '../controllers/drip.js';
import {
  getPipelineQueue, getNoResponseQueue, getDripQueue, getIdleQueue, getDormantQueue, getQueueCounts,
} from '../controllers/queues.js';
import { getLeadDetail } from '../controllers/leadDetail.js';
import { listEmployees } from '../controllers/sapRefs.js';

const router = express.Router();

// ── Public ──────────────────────────────────────────────────────────────
router.post('/login', login);
router.get('/ping', (req, res) => res.json({ ok: true, module: 'telecaller' }));

// ── Authenticated ───────────────────────────────────────────────────────
router.use(telecallerAuth);

// Lead intake — needs SAP session because it talks to Ashva for BP + Opp.
router.post('/leads', checkSession(TELECALLER_SAP_DB), createLead);
router.get('/leads/:id', getLeadDetail);
router.put('/leads/:id/timeline', updateTimeline);

// Attempts + qualification — pure MySQL except full-qualify (SAP patch
// handled inside the controller, which already has the SAP wrapper).
router.post('/leads/:id/attempt', logAttempt);
router.post('/leads/:id/rapid-qualify', rapidQualify);
router.put('/leads/:id/full-qualify', checkSession(TELECALLER_SAP_DB), fullQualify);

// Meetings
router.post(
  '/leads/:id/zoom-meeting',
  upload.single('paymentProof'),
  designGate,
  scheduleZoomMeeting,
);
router.post(
  '/leads/:id/physical-meeting/schedule',
  qualificationGate,
  schedulePhysicalMeeting,
);

// Recovery + drip
router.post('/leads/:id/recovery-whatsapp', sendRecoveryWhatsapp);
router.post('/drip/enter/:id', enterDrip);
router.post('/drip/exit/:id', exitDrip);

// SAP reference data (active sales employees, etc.)
router.get('/sap/employees', checkSession(TELECALLER_SAP_DB), listEmployees);

// Queues
router.get('/queue/pipeline', getPipelineQueue);
router.get('/queue/no-response', getNoResponseQueue);
router.get('/queue/drip', getDripQueue);
router.get('/queue/idle', getIdleQueue);
router.get('/queue/dormant', getDormantQueue);
router.get('/queue/counts', getQueueCounts);

export default router;
