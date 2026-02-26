/**
 * contracts.upload.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Express router: POST /api/contracts/upload
 *
 * Flow:
 *   1. Receive PDF via multipart/form-data  (multer)
 *   2. Convert PDF buffer → base64
 *   3. Send to Gemini 1.5 Pro with a precise healthcare extraction prompt
 *   4. Parse and validate the JSON response
 *   5. Save the structured contract document to Firestore > 'contracts'
 *   6. Return the new document ID + extracted data to the client
 *
 * Mount in server.js:
 *   const uploadRouter = require('./contracts.upload');
 *   app.use('/api/contracts', uploadRouter);
 *
 * Required env vars:
 *   GEMINI_API_KEY          — Google AI Studio key
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_SERVICE_ACCOUNT (JSON string) or FIREBASE_SERVICE_ACCOUNT_PATH
 */

const express  = require('express');
const multer   = require('multer');
const admin    = require('firebase-admin');
const { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } = require('@google/generative-ai');

const router = express.Router();

// ── Multer: store PDF in memory (no disk write) ───────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 20 * 1024 * 1024 }, // 20 MB
  fileFilter(req, file, cb) {
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('Only PDF files are accepted'), false);
    }
    cb(null, true);
  },
});

// ── Gemini client ─────────────────────────────────────────────────────────────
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

// ── Firebase Firestore ────────────────────────────────────────────────────────
// Assumes firebase-admin is already initialized in server.js
const db = admin.firestore();

// ── Auth middleware (re-used from server.js pattern) ──────────────────────────
async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: No token provided' });
  }
  const token = authHeader.split('Bearer ')[1];
  try {
    req.user = await admin.auth().verifyIdToken(token);
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

// ── Gemini prompt ─────────────────────────────────────────────────────────────
/**
 * Carefully engineered system prompt for healthcare payer-provider contracts.
 * Instructs Gemini to return ONLY a JSON object — no markdown, no commentary.
 */
const EXTRACTION_PROMPT = `You are a specialist in healthcare contract analysis with deep expertise in payer-provider agreements, CMS reimbursement models, and HIPAA-compliant financial terms.

Your task is to carefully read the attached healthcare payer-provider contract PDF and extract the specific financial and legal terms listed below.

OUTPUT RULES — CRITICAL:
- Respond with ONLY a valid JSON object. No markdown. No code fences. No explanation.
- If a field cannot be found in the document, use null for that field.
- For dates, use ISO 8601 format: "YYYY-MM-DD". If only a year is mentioned, use "YYYY-01-01".
- For monetary values, include the currency symbol and formatting as written in the contract (e.g., "$1,240,000").
- For percentages, include the % symbol (e.g., "87.5%").
- For boolean fields, use true or false.
- The confidenceScore should be your overall confidence (0–100%) that the extracted data is accurate.

FIELDS TO EXTRACT:

{
  "payerName":                 // Full legal name of the insurance company / payer organization
  "providerName":              // Full legal name of the healthcare provider / hospital / practice
  "contractType":              // e.g. "Fee-for-Service Agreement", "Capitation Agreement", "Value-Based Care Contract", "Bundled Payment Agreement"
  "effectiveDate":             // Contract start date (ISO 8601)
  "terminationDate":           // Contract end date or expiration date (ISO 8601)
  "autoRenewal":               // Does the contract include an automatic renewal clause? (boolean)
  "renewalNoticeDays":         // Days of advance notice required to prevent auto-renewal (integer or null)
  "feeScheduleType":           // e.g. "Medicare Fee Schedule (RBRVS)", "DRG-based", "Per Diem", "Percentage of Billed Charges", "Negotiated Rate"
  "reimbursementPercentage":   // The reimbursement rate or percentage of allowable charges (e.g. "87.5% of Medicare Allowable")
  "reimbursementBaseRate":     // The base rate or benchmark used for reimbursement (e.g. "2024 Medicare Fee Schedule")
  "claimSubmissionTimeline":   // Deadline for submitting claims after date of service (e.g. "90 days from date of service", "12 months")
  "paymentTermsDays":          // Number of days payer has to process and pay a clean claim (integer)
  "interestPenaltyRate":       // Late payment interest or penalty rate if payer misses payment terms (e.g. "1.5% per month" or null)
  "contractValue":             // Total estimated or guaranteed contract value if stated
  "coveredServices":           // Comma-separated list or description of covered services/procedures
  "excludedServices":          // Any services explicitly excluded from this contract
  "priorAuthorizationRequired": // Does the contract require prior authorization for any services? (boolean)
  "disputeResolutionProcess":  // Brief description of the dispute/arbitration process
  "terminationForCause":       // Conditions under which either party may terminate for cause
  "confidenceScore":           // Your confidence in the extraction accuracy (e.g. "92%")
  "extractionNotes":           // Any important caveats, ambiguities, or notes about the extraction
}

Now extract from the attached contract document:`;

// ── Helper: parse Gemini JSON response safely ─────────────────────────────────
function parseGeminiJSON(rawText) {
  // Strip any accidental markdown fences Gemini may include despite instructions
  let cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();

  // Find the first { and last } to isolate the JSON object
  const start = cleaned.indexOf('{');
  const end   = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) {
    throw new Error('Gemini response did not contain a valid JSON object');
  }

  return JSON.parse(cleaned.slice(start, end + 1));
}

// ── Helper: build Firestore document from extracted data ──────────────────────
function buildContractDocument(extracted, metadata, uploader) {
  const now = admin.firestore.FieldValue.serverTimestamp();

  // Derive a clean status
  const today = new Date();
  let status = 'pending'; // Default — awaiting human review
  if (extracted.effectiveDate) {
    const effective = new Date(extracted.effectiveDate);
    const termination = extracted.terminationDate ? new Date(extracted.terminationDate) : null;
    if (effective > today) {
      status = 'pending';
    } else if (termination && termination < today) {
      status = 'expired';
    } else {
      status = 'review'; // Active period but needs approval
    }
  }

  return {
    // ── Core extracted financial terms ──────────────────────────────────────
    payerName:                  extracted.payerName                  ?? null,
    providerName:               extracted.providerName               ?? null,
    contractType:               extracted.contractType               ?? null,
    effectiveDate:              extracted.effectiveDate              ?? null,
    terminationDate:            extracted.terminationDate            ?? null,
    autoRenewal:                extracted.autoRenewal                ?? null,
    renewalNoticeDays:          extracted.renewalNoticeDays          ?? null,
    feeScheduleType:            extracted.feeScheduleType            ?? null,
    reimbursementPercentage:    extracted.reimbursementPercentage    ?? null,
    reimbursementBaseRate:      extracted.reimbursementBaseRate      ?? null,
    claimSubmissionTimeline:    extracted.claimSubmissionTimeline    ?? null,
    paymentTermsDays:           extracted.paymentTermsDays           ?? null,
    interestPenaltyRate:        extracted.interestPenaltyRate        ?? null,
    contractValue:              extracted.contractValue              ?? null,
    coveredServices:            extracted.coveredServices            ?? null,
    excludedServices:           extracted.excludedServices           ?? null,
    priorAuthorizationRequired: extracted.priorAuthorizationRequired ?? null,
    disputeResolutionProcess:   extracted.disputeResolutionProcess   ?? null,
    terminationForCause:        extracted.terminationForCause        ?? null,

    // ── AI extraction metadata ───────────────────────────────────────────────
    ai: {
      model:           'gemini-1.5-pro',
      confidenceScore: extracted.confidenceScore  ?? null,
      extractionNotes: extracted.extractionNotes  ?? null,
      extractedAt:     now,
    },

    // ── Document metadata ────────────────────────────────────────────────────
    status,
    vendor:     extracted.payerName ?? 'Unknown Payer',    // Alias for dashboard compat
    type:       'Clinical',                                // Default — update after review
    value:      extracted.contractValue ?? null,
    startDate:  extracted.effectiveDate ?? null,
    expiryDate: extracted.terminationDate ?? null,

    // ── Upload metadata ──────────────────────────────────────────────────────
    uploadedBy:    uploader.uid,
    uploaderEmail: uploader.email,
    department:    metadata.department  || null,
    priority:      metadata.priority    || 'normal',
    notes:         metadata.notes       || null,
    originalFileName: metadata.fileName,

    // ── Timestamps ───────────────────────────────────────────────────────────
    createdAt:  now,
    updatedAt:  now,
  };
}

// ── ROUTE: POST /api/contracts/upload ─────────────────────────────────────────
router.post(
  '/upload',
  verifyToken,
  upload.single('contract'),
  async (req, res) => {

    // 1. Validate file was attached
    if (!req.file) {
      return res.status(400).json({ error: 'No PDF file provided. Use field name "contract".' });
    }

    const { department = '', priority = 'normal', notes = '' } = req.body;
    const { originalname, buffer, size } = req.file;

    console.log(`[upload] ${req.user.email} uploading "${originalname}" (${(size / 1024).toFixed(1)} KB)`);

    try {
      // 2. Convert PDF buffer to base64 for Gemini inline data
      const pdfBase64 = buffer.toString('base64');

      // 3. Call Gemini with PDF as inline document
      console.log('[gemini] Sending PDF to Gemini 1.5 Pro…');

      const geminiRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              // Inline PDF — Gemini 1.5 Pro supports up to 1000 pages
              {
                inlineData: {
                  mimeType: 'application/pdf',
                  data: pdfBase64,
                },
              },
              // Extraction prompt
              { text: EXTRACTION_PROMPT },
            ],
          },
        ],
        generationConfig: {
          temperature:     0.05,  // Very low — we want deterministic extraction
          topP:            0.95,
          topK:            40,
          maxOutputTokens: 2048,
        },
      };

      const geminiResult = await geminiModel.generateContent(geminiRequest);
      const geminiResponse = await geminiResult.response;
      const rawText = geminiResponse.text();

      if (!rawText) {
        throw new Error('Gemini returned an empty response. The document may be unreadable or too large.');
      }

      console.log('[gemini] Raw response length:', rawText.length, 'chars');

      // 4. Parse JSON from Gemini's response
      let extracted;
      try {
        extracted = parseGeminiJSON(rawText);
      } catch (parseErr) {
        console.error('[gemini] JSON parse failed. Raw response:\n', rawText);
        throw new Error(`Gemini response was not valid JSON: ${parseErr.message}`);
      }

      console.log('[gemini] Extracted fields:', Object.keys(extracted).length);

      // 5. Build Firestore document
      const contractDoc = buildContractDocument(
        extracted,
        { department, priority, notes, fileName: originalname },
        req.user,
      );

      // 6. Save to Firestore > 'contracts' collection
      const docRef = await db.collection('contracts').add(contractDoc);
      console.log(`[firestore] Saved to contracts/${docRef.id}`);

      // 7. Write audit log entry
      await db.collection('auditLog').add({
        uid:      req.user.uid,
        action:   'UPLOAD_CONTRACT',
        resource: `contracts/${docRef.id}`,
        meta: {
          fileName:        originalname,
          fileSizeKB:      Math.round(size / 1024),
          aiModel:         'gemini-1.5-pro',
          confidenceScore: extracted.confidenceScore,
          payerName:       extracted.payerName,
        },
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });

      // 8. Respond to client
      return res.status(201).json({
        success:    true,
        contractId: docRef.id,
        extracted,
        document:   { id: docRef.id, ...contractDoc },
        meta: {
          fileName:        originalname,
          fileSizeKB:      Math.round(size / 1024),
          aiModel:         'gemini-1.5-pro',
          fieldsExtracted: Object.keys(extracted).length,
          savedAt:         new Date().toISOString(),
        },
      });

    } catch (err) {
      console.error('[upload error]', err.message);

      // Distinguish Gemini API errors from server errors
      if (err.message?.includes('API_KEY') || err.message?.includes('quota')) {
        return res.status(502).json({ error: `Gemini API error: ${err.message}` });
      }

      return res.status(500).json({ error: err.message });
    }
  },
);

// ── Error handler for multer (file size / type errors) ────────────────────────
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large. Maximum size is 20 MB.' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});

module.exports = router;
