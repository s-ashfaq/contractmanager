/**
 * contracts.amend.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Express router: POST /api/contracts/:id/amend
 *
 * Full amendment flow:
 *   1.  Receive amendment PDF + contractId via multipart/form-data
 *   2.  Fetch the existing contract document from Firestore
 *   3.  Send PDF to Gemini 1.5 Pro with an amendment-specific extraction prompt
 *   4.  Parse Gemini's JSON response → newData (only fields present in amendment)
 *   5.  Build a version snapshot from the contract's CURRENT financial values
 *   6.  Firestore transaction:
 *         a. arrayUnion the snapshot into historical_versions[]
 *         b. Overwrite all financial fields with newData values
 *         c. Bump version counter, set updatedAt
 *   7.  Write audit log entry
 *   8.  Return { contractId, newData, snapshot, changedFields, versionNumber }
 *
 * Mount in server.js:
 *   const amendRouter = require('./contracts.amend');
 *   app.use('/api/contracts', amendRouter);
 *
 * Required env vars:
 *   GEMINI_API_KEY
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_SERVICE_ACCOUNT
 */

'use strict';

const express = require('express');
const multer  = require('multer');
const admin   = require('firebase-admin');
const {
  GoogleGenerativeAI,
  HarmCategory,
  HarmBlockThreshold,
} = require('@google/generative-ai');

const router = express.Router();

// ── Multer ────────────────────────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 20 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    file.mimetype === 'application/pdf'
      ? cb(null, true)
      : cb(new Error('Only PDF files are accepted'), false);
  },
});

// ── Gemini ────────────────────────────────────────────────────────────────────
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const geminiModel = genAI.getGenerativeModel({
  model: 'gemini-1.5-pro',
  safetySettings: [
    { category: HarmCategory.HARM_CATEGORY_HARASSMENT,        threshold: HarmBlockThreshold.BLOCK_NONE },
    { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,       threshold: HarmBlockThreshold.BLOCK_NONE },
    { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
    { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  ],
});

// ── Firestore ─────────────────────────────────────────────────────────────────
const db = () => admin.firestore(); // lazy ref — admin initialized in server.js

// ── Auth middleware ───────────────────────────────────────────────────────────
async function verifyToken(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer '))
    return res.status(401).json({ error: 'Unauthorized: No token' });
  try {
    req.user = await admin.auth().verifyIdToken(header.split('Bearer ')[1]);
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}

// ── All financial fields we track ─────────────────────────────────────────────
const FINANCIAL_FIELD_KEYS = [
  'payerName',
  'providerName',
  'contractType',
  'effectiveDate',
  'terminationDate',
  'autoRenewal',
  'renewalNoticeDays',
  'feeScheduleType',
  'reimbursementPercentage',
  'reimbursementBaseRate',
  'claimSubmissionTimeline',
  'paymentTermsDays',
  'interestPenaltyRate',
  'contractValue',
  'coveredServices',
  'excludedServices',
  'priorAuthorizationRequired',
  'disputeResolutionProcess',
  'terminationForCause',
];

// ── Gemini amendment-specific prompt ─────────────────────────────────────────
/**
 * This prompt differs from the original upload prompt in two key ways:
 *   1. It is scoped to "amendment / addendum" language
 *   2. It instructs Gemini to return ONLY the fields that are MODIFIED by the
 *      amendment — leaving unchanged fields null so we can safely merge.
 */
const AMENDMENT_PROMPT = `You are a specialist in healthcare contract analysis with deep expertise in payer-provider agreements, amendment documents, CMS reimbursement models, and HIPAA-compliant financial terms.

The attached PDF is a CONTRACT AMENDMENT or ADDENDUM to an existing payer-provider healthcare agreement.

Your task is to extract ONLY the financial and legal terms that are MODIFIED or ADDED by this amendment. Do NOT include terms that are not changed.

OUTPUT RULES — CRITICAL:
- Respond with ONLY a valid JSON object. No markdown. No code fences. No explanation.
- For fields NOT modified by this amendment, output null.
- For dates, use ISO 8601 format: "YYYY-MM-DD".
- For monetary values, include currency symbol as written (e.g. "$1,380,000").
- For percentages, include the % symbol (e.g. "91.0%").
- For boolean fields, use true or false.
- confidenceScore should reflect how confident you are in the accuracy of extraction (e.g. "91%").
- extractionNotes should describe which sections of the amendment were used and any ambiguities.

FIELDS TO EXTRACT (null if not changed by this amendment):

{
  "payerName":                  // null if unchanged
  "providerName":               // null if unchanged
  "contractType":               // null if unchanged
  "effectiveDate":              // The NEW effective date if the amendment changes it; null otherwise
  "terminationDate":            // The NEW termination/expiry date if changed; null otherwise
  "autoRenewal":                // null if unchanged
  "renewalNoticeDays":          // null if unchanged
  "feeScheduleType":            // The updated fee schedule type if changed
  "reimbursementPercentage":    // The NEW reimbursement rate (e.g. "91.0% of Medicare Allowable")
  "reimbursementBaseRate":      // The NEW base rate benchmark if updated
  "claimSubmissionTimeline":    // The NEW claims filing deadline if changed
  "paymentTermsDays":           // The NEW payment processing timeline in days if changed
  "interestPenaltyRate":        // The NEW late payment penalty rate if changed
  "contractValue":              // The NEW total contract value if stated in amendment
  "coveredServices":            // The FULL updated list of covered services if changed
  "excludedServices":           // Updated excluded services if changed
  "priorAuthorizationRequired": // null if unchanged
  "disputeResolutionProcess":   // Updated dispute process if changed
  "terminationForCause":        // Updated termination clauses if changed
  "confidenceScore":            // e.g. "91%"
  "extractionNotes":            // Which sections were modified and any caveats
}

Now extract from the attached amendment document:`;

// ── JSON parser (same robust logic as contracts.extract.js) ───────────────────
function parseGeminiJSON(raw) {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  const start = cleaned.indexOf('{');
  const end   = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object in Gemini response');
  return JSON.parse(cleaned.slice(start, end + 1));
}

// ── Build the version snapshot from current contract data ─────────────────────
function buildVersionSnapshot(existingDoc, meta) {
  const financialSnapshot = {};
  for (const key of FINANCIAL_FIELD_KEYS) {
    financialSnapshot[key] = existingDoc[key] ?? null;
  }

  return {
    // Version number = current length of historical_versions + 1
    version:       (existingDoc.historical_versions?.length ?? 0) + 1,
    archivedAt:    new Date().toISOString(),           // ISO string for portability
    archivedBy:    meta.uploaderEmail,
    amendmentFile: meta.fileName,
    amendmentType: meta.amendmentType,
    reason:        meta.reason || 'Amendment applied',
    aiModel:       'gemini-1.5-pro',
    aiConfidence:  meta.aiConfidence,

    // The financial data snapshot — this is the "before" state
    data: financialSnapshot,
  };
}

// ── Build the Firestore update payload ────────────────────────────────────────
/**
 * Merges newData (from Gemini) onto the existing contract.
 * Only fields with non-null values in newData are overwritten.
 * Null values from Gemini mean "not changed" → keep existing value.
 */
function buildUpdatePayload(existingDoc, newData, snapshot) {
  const updates = {};
  const changedFields = [];

  for (const key of FINANCIAL_FIELD_KEYS) {
    if (newData[key] !== null && newData[key] !== undefined) {
      const oldVal = String(existingDoc[key] ?? '');
      const newVal = String(newData[key]);
      if (oldVal !== newVal) {
        updates[key] = newData[key];
        changedFields.push({ field: key, from: existingDoc[key] ?? null, to: newData[key] });
      }
    }
  }

  return { updates, changedFields };
}

// ── ROUTE: POST /api/contracts/:contractId/amend ──────────────────────────────
router.post(
  '/:contractId/amend',
  verifyToken,
  upload.single('amendment'),
  async (req, res) => {

    const { contractId } = req.params;

    if (!req.file) {
      return res.status(400).json({ error: 'No amendment PDF provided. Use field name "amendment".' });
    }

    const {
      amendmentType = 'financial',
      reason        = '',
    } = req.body;

    const { originalname, buffer, size } = req.file;
    const firestore = db();

    console.log(`[amend] ${req.user.email} amending "${contractId}" with "${originalname}" (${(size/1024).toFixed(1)} KB)`);

    try {
      // ── 1. Fetch existing contract ─────────────────────────────────────────
      const contractRef = firestore.collection('contracts').doc(contractId);
      const contractSnap = await contractRef.get();

      if (!contractSnap.exists) {
        return res.status(404).json({ error: `Contract ${contractId} not found in Firestore` });
      }

      const existingDoc = { id: contractSnap.id, ...contractSnap.data() };
      console.log(`[amend] Loaded contract: ${existingDoc.payerName ?? contractId}`);

      // ── 2. Send amendment PDF to Gemini ────────────────────────────────────
      console.log('[gemini] Sending amendment PDF to Gemini 1.5 Pro…');

      const pdfBase64 = buffer.toString('base64');

      const geminiResult = await geminiModel.generateContent({
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'application/pdf', data: pdfBase64 } },
            { text: AMENDMENT_PROMPT },
          ],
        }],
        generationConfig: {
          temperature:     0.05,
          topP:            0.95,
          topK:            40,
          maxOutputTokens: 2048,
        },
      });

      const rawText = geminiResult.response.text();
      if (!rawText) {
        throw new Error('Gemini returned an empty response');
      }

      console.log(`[gemini] Response: ${rawText.length} chars`);

      // ── 3. Parse Gemini response ───────────────────────────────────────────
      let newData;
      try {
        newData = parseGeminiJSON(rawText);
      } catch (parseErr) {
        console.error('[gemini] Raw response:\n', rawText);
        throw new Error(`Gemini response was not valid JSON: ${parseErr.message}`);
      }

      const fieldsExtracted = Object.values(newData).filter(v => v !== null).length;
      console.log(`[gemini] ${fieldsExtracted} fields modified in amendment`);

      // ── 4. Build version snapshot (current → historical) ──────────────────
      const snapshot = buildVersionSnapshot(existingDoc, {
        uploaderEmail: req.user.email,
        fileName:      originalname,
        amendmentType,
        reason,
        aiConfidence:  newData.confidenceScore ?? null,
      });

      // ── 5. Build update payload (new financial values) ────────────────────
      const { updates, changedFields } = buildUpdatePayload(existingDoc, newData, snapshot);

      if (changedFields.length === 0) {
        return res.status(200).json({
          success: true,
          message: 'No financial terms were changed by this amendment. No update applied.',
          contractId,
          newData,
          changedFields: [],
        });
      }

      console.log(`[amend] ${changedFields.length} fields will be updated:`,
        changedFields.map(f => f.field).join(', '));

      // ── 6. Firestore transaction: archive + update atomically ─────────────
      const now = admin.firestore.FieldValue.serverTimestamp();
      const versionNumber = snapshot.version + 1; // The new "current" version number

      await firestore.runTransaction(async (tx) => {
        // Re-read inside transaction for consistency
        const freshSnap = await tx.get(contractRef);
        if (!freshSnap.exists) throw new Error('Contract deleted during transaction');

        tx.update(contractRef, {
          // ── a. Push current values into historical_versions ──────────────
          historical_versions: admin.firestore.FieldValue.arrayUnion(snapshot),

          // ── b. Apply new financial values from amendment ─────────────────
          ...updates,

          // ── c. Update dashboard aliases for backward compatibility ────────
          ...(updates.payerName      ? { vendor:     updates.payerName }      : {}),
          ...(updates.contractValue  ? { value:      updates.contractValue }  : {}),
          ...(updates.effectiveDate  ? { startDate:  updates.effectiveDate }  : {}),
          ...(updates.terminationDate ? { expiryDate: updates.terminationDate } : {}),

          // ── d. Metadata ───────────────────────────────────────────────────
          version:          versionNumber,
          lastAmendedBy:    req.user.uid,
          lastAmendedEmail: req.user.email,
          lastAmendedAt:    now,
          updatedAt:        now,
          'ai.lastAmendment': {
            model:           'gemini-1.5-pro',
            confidenceScore: newData.confidenceScore ?? null,
            extractionNotes: newData.extractionNotes ?? null,
            amendmentFile:   originalname,
            amendedAt:       now,
          },
        });
      });

      console.log(`[firestore] contracts/${contractId} updated to v${versionNumber}`);

      // ── 7. Audit log ───────────────────────────────────────────────────────
      await firestore.collection('auditLog').add({
        uid:          req.user.uid,
        action:       'AMEND_CONTRACT',
        resource:     `contracts/${contractId}`,
        meta: {
          amendmentFile:  originalname,
          fileSizeKB:     Math.round(size / 1024),
          amendmentType,
          reason,
          changedFields:  changedFields.map(f => f.field),
          changedCount:   changedFields.length,
          newVersion:     versionNumber,
          aiModel:        'gemini-1.5-pro',
          aiConfidence:   newData.confidenceScore,
        },
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });

      // ── 8. Response ────────────────────────────────────────────────────────
      return res.status(200).json({
        success:       true,
        contractId,
        versionNumber,
        changedFields,
        changedCount:  changedFields.length,
        snapshot,       // The archived "before" state
        newData,        // Full Gemini extraction (includes nulls for unchanged)
        meta: {
          fileName:        originalname,
          fileSizeKB:      Math.round(size / 1024),
          amendmentType,
          reason,
          aiModel:         'gemini-1.5-pro',
          aiConfidence:    newData.confidenceScore,
          fieldsExtracted,
          amendedAt:       new Date().toISOString(),
        },
      });

    } catch (err) {
      console.error('[amend error]', err.message);
      if (err.message?.includes('API_KEY') || err.message?.includes('quota')) {
        return res.status(502).json({ error: `Gemini API error: ${err.message}` });
      }
      return res.status(500).json({ error: err.message });
    }
  }
);

// ── GET /api/contracts/:id/history ────────────────────────────────────────────
/**
 * Returns the full historical_versions array for a contract.
 * Used by the frontend version history timeline viewer.
 */
router.get('/:contractId/history', verifyToken, async (req, res) => {
  try {
    const snap = await db()
      .collection('contracts')
      .doc(req.params.contractId)
      .get();

    if (!snap.exists) {
      return res.status(404).json({ error: 'Contract not found' });
    }

    const data = snap.data();

    return res.json({
      contractId:          snap.id,
      currentVersion:      data.version ?? 1,
      payerName:           data.payerName,
      providerName:        data.providerName,
      historical_versions: data.historical_versions ?? [],
      // Current financial snapshot for the "head" version card
      current: Object.fromEntries(
        FINANCIAL_FIELD_KEYS.map(k => [k, data[k] ?? null])
      ),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Multer error handler ──────────────────────────────────────────────────────
router.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File too large. Maximum is 20 MB.' });
  }
  if (err) return res.status(400).json({ error: err.message });
  next();
});

module.exports = router;
