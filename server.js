/**
 * MediContract Pro — Backend API Server
 * Node.js + Express + Firebase Admin SDK
 * 
 * To run:
 *   npm install
 *   node server.js
 */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const admin = require('firebase-admin');

// ─── Firebase Admin Initialization ───────────────────────────────────────────
// Replace with your actual service account key file or environment variable
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  : require('./firebase-service-account.json'); // Download from Firebase Console

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  projectId: process.env.FIREBASE_PROJECT_ID || 'medicontract-pro',
});

const db = admin.firestore();

// ─── Express Setup ────────────────────────────────────────────────────────────
const app = express();

app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000' }));
app.use(express.json());

// ─── Auth Middleware ──────────────────────────────────────────────────────────
/**
 * verifyToken: Validates Firebase ID token from Authorization header.
 * Attaches decoded token (with custom claims) to req.user.
 */
async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: No token provided' });
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

/**
 * requireRole: RBAC middleware factory.
 * Usage: requireRole('admin') or requireRole(['admin', 'manager'])
 */
function requireRole(...allowedRoles) {
  const roles = allowedRoles.flat();
  return (req, res, next) => {
    const userRole = req.user?.role;
    if (!userRole || !roles.includes(userRole)) {
      return res.status(403).json({
        error: `Forbidden: Role '${userRole || 'none'}' cannot access this resource. Required: ${roles.join(' or ')}`,
      });
    }
    next();
  };
}

// ─── Audit Logger ─────────────────────────────────────────────────────────────
async function logAudit(uid, action, resource, meta = {}) {
  await db.collection('auditLog').add({
    uid,
    action,
    resource,
    meta,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'MediContract Pro API', version: '2.4.1' });
});

// ── Auth: Set user role (Admin only) ─────────────────────────────────────────
app.post('/api/auth/set-role', verifyToken, requireRole('admin'), async (req, res) => {
  const { targetUid, role } = req.body;

  if (!['admin', 'manager'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role. Must be admin or manager.' });
  }

  try {
    // Set custom claim on Firebase Auth token
    await admin.auth().setCustomUserClaims(targetUid, { role });

    // Mirror role in Firestore for easy querying
    await db.collection('users').doc(targetUid).set({ role }, { merge: true });

    await logAudit(req.user.uid, 'SET_ROLE', `users/${targetUid}`, { newRole: role });

    res.json({ success: true, message: `Role '${role}' assigned to user ${targetUid}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: List all ───────────────────────────────────────────────────────
app.get('/api/contracts', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { status, type, limit = 50 } = req.query;
    let query = db.collection('contracts').orderBy('createdAt', 'desc').limit(Number(limit));

    if (status) query = query.where('status', '==', status);
    if (type)   query = query.where('type', '==', type);

    const snapshot = await query.get();
    const contracts = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    res.json({ contracts, count: contracts.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: Get single ─────────────────────────────────────────────────────
app.get('/api/contracts/:id', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const doc = await db.collection('contracts').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Contract not found' });
    res.json({ id: doc.id, ...doc.data() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: Create ─────────────────────────────────────────────────────────
app.post('/api/contracts', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  const { vendor, type, value, startDate, expiryDate, description } = req.body;

  if (!vendor || !type || !value || !startDate || !expiryDate) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const contractData = {
      vendor,
      type,
      value: Number(value),
      startDate,
      expiryDate,
      description: description || '',
      status: 'draft',
      createdBy: req.user.uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const ref = await db.collection('contracts').add(contractData);
    await logAudit(req.user.uid, 'CREATE_CONTRACT', `contracts/${ref.id}`, { vendor });

    res.status(201).json({ id: ref.id, ...contractData });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: Update ─────────────────────────────────────────────────────────
app.put('/api/contracts/:id', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const ref = db.collection('contracts').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Contract not found' });

    const updates = { ...req.body, updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    await ref.update(updates);
    await logAudit(req.user.uid, 'UPDATE_CONTRACT', `contracts/${req.params.id}`, updates);

    res.json({ id: req.params.id, ...updates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: Approve (Admin only) ──────────────────────────────────────────
app.post('/api/contracts/:id/approve', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const ref = db.collection('contracts').doc(req.params.id);
    await ref.update({
      status: 'active',
      approvedBy: req.user.uid,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await logAudit(req.user.uid, 'APPROVE_CONTRACT', `contracts/${req.params.id}`);
    res.json({ success: true, message: 'Contract approved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Contracts: Delete (Admin only) ───────────────────────────────────────────
app.delete('/api/contracts/:id', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const ref = db.collection('contracts').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Contract not found' });

    await ref.delete();
    await logAudit(req.user.uid, 'DELETE_CONTRACT', `contracts/${req.params.id}`);

    res.json({ success: true, message: 'Contract deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Users: List (Admin only) ──────────────────────────────────────────────────
app.get('/api/users', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const snapshot = await db.collection('users').get();
    const users = snapshot.docs.map(doc => ({ uid: doc.id, ...doc.data() }));
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Analytics: Dashboard stats ────────────────────────────────────────────────
app.get('/api/analytics/stats', verifyToken, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const [totalSnap, activeSnap, pendingSnap, expiringSnap] = await Promise.all([
      db.collection('contracts').count().get(),
      db.collection('contracts').where('status', '==', 'active').count().get(),
      db.collection('contracts').where('status', '==', 'pending').count().get(),
      db.collection('contracts')
        .where('expiryDate', '<=', new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString())
        .where('status', '==', 'active')
        .count()
        .get(),
    ]);

    res.json({
      total: totalSnap.data().count,
      active: activeSnap.data().count,
      pending: pendingSnap.data().count,
      expiringIn30Days: expiringSnap.data().count,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Audit Log (Admin only) ────────────────────────────────────────────────────
app.get('/api/audit', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const snapshot = await db.collection('auditLog')
      .orderBy('timestamp', 'desc')
      .limit(100)
      .get();
    const logs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 404 Handler ──────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// ─── Error Handler ────────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════════╗
  ║   MediContract Pro API — v2.4.1          ║
  ║   http://localhost:${PORT}                  ║
  ║   Firebase: Connected                    ║
  ║   RBAC: admin | manager                  ║
  ╚══════════════════════════════════════════╝
  `);
});

module.exports = app;
