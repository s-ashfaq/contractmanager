/**
 * MediContract Pro — Backend API Server  (v2.6.0)
 * Node.js + Express + Firebase Admin SDK + Gemini AI
 *
 * Routes:
 *   POST /api/contracts/upload          — PDF upload → Gemini → new Firestore doc
 *   POST /api/contracts/:id/amend       — Amendment PDF → Gemini → version + update  ← NEW
 *   GET  /api/contracts/:id/history     — Return historical_versions array             ← NEW
 *   GET  /api/contracts                 — List contracts
 *   GET  /api/contracts/:id             — Get single contract
 *   POST /api/contracts/:id/approve     — Admin: approve
 *   DELETE /api/contracts/:id           — Admin: delete
 *   GET  /api/users                     — Admin: list users
 *   POST /api/auth/set-role             — Admin: set RBAC role
 *   GET  /api/audit                     — Admin: audit log
 *   GET  /api/health                    — Health check
 *
 * To run:
 *   npm install
 *   node server.js
 */

'use strict';
require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const helmet  = require('helmet');
const admin   = require('firebase-admin');

// ── Firebase Admin Init ───────────────────────────────────────────────────────
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  : require('./firebase-service-account.json');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId:  process.env.FIREBASE_PROJECT_ID || 'medicontract-pro',
  });
}

const db = admin.firestore();

// ── Express App ───────────────────────────────────────────────────────────────
const app = express();

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000' }));
app.use(express.json());

// ── Auth Middleware ───────────────────────────────────────────────────────────
async function verifyToken(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer '))
    return res.status(401).json({ error: 'Unauthorized: No token provided' });
  try {
    req.user = await admin.auth().verifyIdToken(header.split('Bearer ')[1]);
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

function requireRole(...roles) {
  const allowed = roles.flat();
  return (req, res, next) => {
    const role = req.user?.role;
    if (!role || !allowed.includes(role))
      return res.status(403).json({ error: `Forbidden: requires ${allowed.join(' or ')}` });
    next();
  };
}

async function logAudit(uid, action, resource, meta = {}) {
  await db.collection('auditLog').add({
    uid, action, resource, meta,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  }).catch(console.error);
}

// ── Mount Feature Routers ─────────────────────────────────────────────────────

// ▶ Contract upload (new contracts)
const uploadRouter = require('./contracts.extract');
app.use('/api/contracts', uploadRouter);

// ▶ Contract amendment + version history  ← NEW
const amendRouter = require('./contracts.amend');
app.use('/api/contracts', amendRouter);

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    status:   'ok',
    service:  'MediContract Pro API',
    version:  '2.6.0',
    firebase: 'connected',
    gemini:   process.env.GEMINI_API_KEY ? 'configured' : '⚠ MISSING GEMINI_API_KEY',
    routes: {
      upload:  'POST /api/contracts/upload',
      amend:   'POST /api/contracts/:id/amend',     // ← NEW
      history: 'GET  /api/contracts/:id/history',   // ← NEW
    },
  });
});

// ── Contracts: List ───────────────────────────────────────────────────────────
app.get('/api/contracts', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { status, type, limit = 50 } = req.query;
    let q = db.collection('contracts').orderBy('createdAt', 'desc').limit(Number(limit));
    if (status) q = q.where('status', '==', status);
    if (type)   q = q.where('type',   '==', type);
    const snap = await q.get();
    res.json({ contracts: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Contracts: Get single ─────────────────────────────────────────────────────
app.get('/api/contracts/:id', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const doc = await db.collection('contracts').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Not found' });
    res.json({ id: doc.id, ...doc.data() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Contracts: Approve (Admin) ────────────────────────────────────────────────
app.post('/api/contracts/:id/approve', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    await db.collection('contracts').doc(req.params.id).update({
      status:     'active',
      approvedBy: req.user.uid,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt:  admin.firestore.FieldValue.serverTimestamp(),
    });
    await logAudit(req.user.uid, 'APPROVE_CONTRACT', `contracts/${req.params.id}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Contracts: Delete (Admin) ─────────────────────────────────────────────────
app.delete('/api/contracts/:id', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    await db.collection('contracts').doc(req.params.id).delete();
    await logAudit(req.user.uid, 'DELETE_CONTRACT', `contracts/${req.params.id}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Users: List (Admin) ───────────────────────────────────────────────────────
app.get('/api/users', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const snap = await db.collection('users').get();
    res.json({ users: snap.docs.map(d => ({ uid: d.id, ...d.data() })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Auth: Set Role (Admin) ────────────────────────────────────────────────────
app.post('/api/auth/set-role', verifyToken, requireRole('admin'), async (req, res) => {
  const { targetUid, role } = req.body;
  if (!['admin', 'manager'].includes(role))
    return res.status(400).json({ error: 'Invalid role. Must be admin or manager.' });
  try {
    await admin.auth().setCustomUserClaims(targetUid, { role });
    await db.collection('users').doc(targetUid).set({ role }, { merge: true });
    await logAudit(req.user.uid, 'SET_ROLE', `users/${targetUid}`, { role });
    res.json({ success: true, message: `Role '${role}' assigned` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Audit Log (Admin) ─────────────────────────────────────────────────────────
app.get('/api/audit', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const snap = await db.collection('auditLog')
      .orderBy('timestamp', 'desc').limit(100).get();
    res.json({ logs: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── 404 / Error ───────────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `${req.method} ${req.path} not found` }));
app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════════════════════════╗
  ║   MediContract Pro API  —  v2.6.0                       ║
  ║   http://localhost:${PORT}                                  ║
  ║                                                          ║
  ║   POST /api/contracts/upload                             ║
  ║        New PDF → Gemini → Firestore create               ║
  ║                                                          ║
  ║   POST /api/contracts/:id/amend         ← NEW            ║
  ║        Amendment PDF → Gemini                            ║
  ║        → archive to historical_versions[]                ║
  ║        → overwrite active financial terms                ║
  ║                                                          ║
  ║   GET  /api/contracts/:id/history       ← NEW            ║
  ║        Return full version history array                 ║
  ║                                                          ║
  ║   Gemini:   ${process.env.GEMINI_API_KEY ? '✓ API key set              ' : '✗ GEMINI_API_KEY missing    '}        ║
  ║   Firebase: ✓ Connected                                  ║
  ╚══════════════════════════════════════════════════════════╝
  `);
});

module.exports = app;
