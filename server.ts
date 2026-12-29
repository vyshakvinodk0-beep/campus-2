import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import { createServer as createViteServer } from 'vite';
import {
  db,
  User,
  DocumentRecord,
  InboxMessage,
  calculateDeterministicScore,
  syncGovernanceQualityGate
} from './server/db';
import {
  authMiddleware,
  requireRole,
  createAccessToken,
  revokeToken,
  AuthenticatedRequest
} from './server/auth';
import {
  validateEmailFormat,
  validatePasswordStrength,
  normalizeDepartment,
  sanitizePlainText,
  hasPdfMagicBytes,
  canAccessDocument,
  canDeleteDocument,
  canHodValidateDocument,
  canPrincipalValidateDocument,
  neutralizePromptInjection,
  ALLOWED_ROLES,
  SECURITY_QUESTIONS,
  normalizeSecurityAnswer
} from './server/validators';
import { generateCsvReport, generatePdfReport, evaluateDocumentReport } from './server/reports';
import { askGeminiDetailed } from './server/gemini';
import { parsePdfDocument, PdfProcessingError } from './server/pdfEngine';
import {
  executeMultiAgentPipeline,
  computeExactShapley,
  detectNaacManualProfile,
  getScopedKnowledgeBase,
  NAACManualFamily,
  ALL_CRITERIA_KNOWLEDGE_BASE
} from './server/agenticPipeline';

if (typeof (process as any).loadEnvFile === 'function') {
  try {
    (process as any).loadEnvFile();
  } catch {
    // .env is optional
  }
}

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const OCR_RAG_SCRIPT = path.resolve(process.cwd(), 'server', 'ocr_and_rag.py');
const MAILER_SCRIPT = path.resolve(process.cwd(), 'server', 'mailer.py');
const ENABLE_DEV_OTP = process.env.ENABLE_DEV_OTP === 'true';
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const MAX_OTP_ATTEMPTS = 5;
const OTP_TTL_MS = 10 * 60 * 1000;
const RESET_LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 10 * 60 * 1000;
const DUMMY_ANSWER_HASH = bcrypt.hashSync('placeholder-security-answer', 10);
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('placeholder-login-password', 10);

function isSmtpConfigured(): boolean {
  const host = (process.env.EMAIL_HOST || process.env.SMTP_HOST || '').trim();
  const user = (process.env.EMAIL_USERNAME || process.env.SMTP_USER || '').trim();
  const pass = (process.env.EMAIL_PASSWORD || process.env.SMTP_PASS || '').trim();
  return Boolean(host && user && pass);
}

function sendMailViaSmtp(params: { to: string; subject: string; text: string; html?: string }): { ok: boolean; code?: string; error?: string } {
  try {
    const proc = spawnSync('python', [MAILER_SCRIPT], {
      input: JSON.stringify(params),
      timeout: 20000,
      encoding: 'utf-8',
      windowsHide: true,
      env: process.env
    });
    const out = (proc.stdout || '').trim().split('\n').pop() || '';
    if (out.startsWith('{')) {
      return JSON.parse(out);
    }
    return { ok: false, code: 'SMTP_EXEC_ERROR', error: (proc.stderr || 'Failed to invoke email dispatcher.').slice(0, 200) };
  } catch (err: any) {
    return { ok: false, code: 'SMTP_EXEC_ERROR', error: err?.message || 'Failed to invoke email dispatcher.' };
  }
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function safeUser(user: User) {
  const { hashed_password: _omit, security_answer_hash: answerHash, ...rest } = user;
  return {
    ...rest,
    has_security_question: Boolean(rest.security_question && answerHash)
  };
}

const uploadsDir = path.resolve(
  process.env.CAMPUSINSIGHT_UPLOADS_DIR || path.join(process.cwd(), 'uploads')
);
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

function safeResolveUploadPath(storedFilename: string): string | null {
  const base = path.basename(storedFilename || '');
  if (!base || base === '.' || base === '..') return null;
  const resolved = path.resolve(uploadsDir, base);
  const rel = path.relative(uploadsDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

function removeFaissIndex(docId: number) {
  try {
    spawnSync('python', [OCR_RAG_SCRIPT, '--delete', String(docId)], {
      timeout: 8000,
      encoding: 'utf-8',
      windowsHide: true
    });
  } catch {
    // best-effort cleanup
  }
}

function reindexDocInFaiss(doc: DocumentRecord): number {
  const pages = db.docPages.get(doc.id) || [];
  if (pages.length === 0) return 0;
  try {
    const proc = spawnSync('python', [OCR_RAG_SCRIPT, '--index'], {
      input: JSON.stringify({
        document_id: doc.id,
        owner_id: doc.user_id || 0,
        department: doc.department || '',
        filename: doc.original_name || doc.filename,
        pages
      }),
      timeout: 30000,
      encoding: 'utf-8',
      windowsHide: true,
      maxBuffer: 25 * 1024 * 1024
    });
    if (proc.status === 0 && proc.stdout) {
      const out = JSON.parse(proc.stdout.trim().split('\n').pop() || '{}');
      return typeof out.chunk_count === 'number' ? out.chunk_count : 0;
    }
  } catch {
    // ignore
  }
  return 0;
}

function getAuthorizedDocs(user: User): DocumentRecord[] {
  return db.documents.filter(d => canAccessDocument(user, d));
}

function getScopedData(user: User, explicitDocId?: number | null) {
  const authorizedDocs = getAuthorizedDocs(user);
  let targetDocs = authorizedDocs;
  let selectedDoc: DocumentRecord | null = null;
  let forbiddenDoc = false;

  if (explicitDocId !== undefined && explicitDocId !== null && !Number.isNaN(explicitDocId)) {
    const found = db.documents.find(d => d.id === explicitDocId);
    if (found && !canAccessDocument(user, found)) {
      forbiddenDoc = true;
      targetDocs = [];
    } else if (found) {
      selectedDoc = found;
      targetDocs = [found];
    } else {
      targetDocs = [];
    }
  }

  const allowedIds = new Set(targetDocs.map(d => d.id));
  const evidence = db.evidence.filter(e => allowedIds.has(e.document_id));
  const gaps = db.gaps.filter(g => g.source_document_id !== undefined && allowedIds.has(g.source_document_id));
  const recommendations = db.recommendations.filter(r => r.source_document_id !== undefined && allowedIds.has(r.source_document_id));
  const conflicts = db.conflicts.filter(c => c.source_document_id !== undefined && allowedIds.has(c.source_document_id));

  return { authorizedDocs, targetDocs, selectedDoc, forbiddenDoc, evidence, gaps, recommendations, conflicts };
}

function isApprovalValidForVersion(doc: DocumentRecord): boolean {
  return !doc.analysis_version || !doc.approved_analysis_version || doc.approved_analysis_version === doc.analysis_version;
}

function resolveActiveManualFamily(evidence: typeof db.evidence, targetDocs?: DocumentRecord[]): NAACManualFamily {
  const activeDoc = targetDocs && targetDocs.length > 0 ? targetDocs[targetDocs.length - 1] : undefined;
  if (activeDoc?.manual_family) {
    return activeDoc.manual_family as NAACManualFamily;
  }
  if (activeDoc) {
    const pages = (db.docPages.get(activeDoc.id) || []).map(p => ({
      pageNumber: p.pageNumber,
      text: p.text,
      isDemoOrSynthetic: false,
      hasTables: false,
      rank: 'MEDIUM_RELEVANCE' as const,
      topic: '',
      isCriterion1Relevant: true,
      needsOcr: false,
      ocrConfidence: 98,
      isDvvDeviationPage: /metrics level deviations|answer before dvv/i.test(p.text),
      criterion: /metrics level deviations|6\.annexure/i.test(p.text) ? 'ANNEXURE' : undefined,
      metricHeaders: Array.from(new Set(p.text.match(/(?<![\d.])(?:1\.[1-4]\.[1-9]|2\.[1-7]\.[1-9])(?![\d.])/g) || []))
    }));
    const fullText = pages.map(p => p.text).join('\n');
    return detectNaacManualProfile(fullText, pages).manualFamily;
  }
  if (evidence.some(e => ['1.1.3', '1.2.3', '1.3.3', '2.1.3', '2.2.3', '2.3.3', '2.6.3'].includes(e.metric_id))) {
    return 'AFFILIATED_PRE2020_RAF';
  }
  return 'AFFILIATED_REVISED_RAF';
}

function computeDynamicMetrics(evidence: typeof db.evidence, subCriterion?: string, targetDocs?: DocumentRecord[]) {
  const manualFamily = resolveActiveManualFamily(evidence, targetDocs);
  const scopedKb = getScopedKnowledgeBase(manualFamily, subCriterion && subCriterion !== 'All' ? subCriterion : undefined);

  const metricsSource = (scopedKb.length > 0)
    ? scopedKb.map((k, idx) => ({
        id: idx + 1,
        metric_id: k.metric_id,
        sub_criterion: k.sub_criterion,
        name: k.title,
        description: k.requirement_description,
        required_evidence: [k.expected_evidence],
        optional_evidence: [] as string[],
        expected_doc_types: [k.evidence_type]
      }))
    : (subCriterion && subCriterion !== 'All' ? db.metrics.filter(m => m.sub_criterion === subCriterion) : [...db.metrics]);

  return metricsSource.map(m => {
    const related = evidence.filter(e => e.metric_id === m.metric_id);
    const verifiedItems = related.filter(e => e.evidence_status === 'VERIFIED');
    const partialItems = related.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED');
    const conflictingItems = related.filter(e => e.evidence_status === 'CONFLICTING');
    const compScore = related.length > 0
      ? Math.min(100, Math.round(((verifiedItems.length + partialItems.length * 0.5) / related.length) * 100))
      : 0;
    const status = related.length === 0
      ? 'Missing'
      : (related.some(e => e.semantic_mismatch)
          ? 'Partial'
          : (conflictingItems.length > 0 ? 'Partial' : (compScore >= 100 ? 'Complete' : (compScore > 0 ? 'Partial' : 'Missing'))));
    const confRows = related.filter(e =>
      (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING' || e.semantic_mismatch) &&
      e.confidence !== null
    );
    const conf = confRows.length > 0
      ? Math.round(confRows.reduce((s, e) => s + Number(e.confidence || 0), 0) / confRows.length)
      : null;
    const missingItems = related.length === 0 || compScore < 100 ? m.required_evidence : [];
    return {
      ...m,
      completeness_score: compScore,
      relevance_score: conf ?? 0,
      status,
      ai_confidence: conf,
      evidence_count: related.length,
      missing_evidence: missingItems,
      human_validation_status: verifiedItems.length > 0 ? 'Verified' : (related.length > 0 ? 'Pending Review' : 'Not Found')
    };
  });
}

function computeDynamicAnalyses(
  evidence: typeof db.evidence,
  gaps: typeof db.gaps,
  docs: DocumentRecord[],
  conflicts: typeof db.conflicts
) {
  return db.analyses.map(a => {
    const scEv = evidence.filter(e => e.sub_criterion === a.sub_criterion);
    const scGaps = gaps.filter(g => g.sub_criterion === a.sub_criterion);
    const scConflicts = conflicts.filter(c => c.sub_criterion === a.sub_criterion && c.status === 'Open');
    const verified = scEv.filter(e => e.evidence_status === 'VERIFIED').length;
    const partial = scEv.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length;
    const completeness = scEv.length > 0 ? Math.min(100, Math.round(((verified + partial * 0.5) / scEv.length) * 100)) : 0;
    const confRows = scEv.filter(e =>
      (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING') &&
      !e.semantic_mismatch &&
      e.confidence !== null
    );
    const relevance = confRows.length > 0
      ? Math.round(confRows.reduce((s, e) => s + Number(e.confidence || 0), 0) / confRows.length)
      : 0;
    const avgDocQuality = docs.length > 0
      ? Math.round(docs.reduce((s, d) => s + Number(d.text_quality_score || 0), 0) / docs.length)
      : 0;
    const humanVal = docs.length > 0
      ? Math.round(docs.reduce((s, d) => s + (isApprovalValidForVersion(d) ? ((d.hod_validated ? 50 : 0) + (d.principal_validated ? 50 : 0)) : 0), 0) / docs.length)
      : 0;
    const bd = scEv.length === 0
      ? calculateDeterministicScore({ completeness: 0, relevance: 0, human_validation_score: 0, text_quality_score: 0, conflicts_count: 0 })
      : calculateDeterministicScore({
          completeness,
          relevance,
          human_validation_score: humanVal,
          text_quality_score: avgDocQuality,
          conflicts_count: scConflicts.length,
          evidence_verified_count: verified,
          evidence_partial_count: partial,
          evidence_total_count: scEv.length
        });

    const hasCriticalIssue = scConflicts.length > 0 || scEv.some(e => e.semantic_mismatch || e.manual_confirmed === false);
    const level = scEv.length === 0
      ? 'INSUFFICIENT EVIDENCE'
      : (!hasCriticalIssue && bd.finalScore >= 80 && verified === scEv.length ? 'READY' : (bd.finalScore >= 40 && (verified > 0 || partial > 0) ? 'PARTIALLY READY' : 'NOT READY'));

    return {
      ...a,
      score: bd.finalScore,
      cgpa_equivalent: bd.cgpa,
      readiness_level: level,
      evidence_count: verified,
      verified_count: verified,
      metrics_count: scEv.length,
      gap_count: scGaps.length,
      summary: scEv.length === 0
        ? 'Not found in uploaded documents for this account.'
        : `${verified} verified and ${partial} partial checkpoint(s) out of ${scEv.length} evaluated; ${scGaps.length} open gap(s).`
    };
  });
}

function resolveDocFactors(targetDocs: DocumentRecord[], evidence: typeof db.evidence, conflicts: typeof db.conflicts) {
  if (targetDocs.length === 0) {
    return { completeness: 0, relevance: 0, humanValidation: 0, docQuality: 0, consistency: 0 };
  }
  const verified = evidence.filter(e => e.evidence_status === 'VERIFIED').length;
  const partial = evidence.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length;
  const total = evidence.length;
  const completeness = total > 0 ? Math.min(100, Math.round(((verified + partial * 0.5) / total) * 100)) : 0;
  const confRows = evidence.filter(e =>
    (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING') &&
    !e.semantic_mismatch &&
    e.confidence !== null
  );
  const relevance = confRows.length > 0
    ? Math.round(confRows.reduce((s, e) => s + Number(e.confidence || 0), 0) / confRows.length)
    : 0;
  const humanValidation = Math.round(
    targetDocs.reduce((s, d) => s + (isApprovalValidForVersion(d) ? ((d.hod_validated ? 50 : 0) + (d.principal_validated ? 50 : 0)) : 0), 0) / targetDocs.length
  );
  const docQuality = Math.round(
    targetDocs.reduce((s, d) => s + Math.max(0, Math.min(100, Number(d.text_quality_score || 0))), 0) / targetDocs.length
  );
  const openConflicts = conflicts.filter(c => c.status === 'Open').length;
  const hasEvaluable = verified > 0 || partial > 0 || relevance > 0;
  const consistency = hasEvaluable
    ? (openConflicts === 0 ? 100 : Math.max(0, 100 - openConflicts * 15))
    : 0;
  return { completeness, relevance, humanValidation, docQuality, consistency };
}

// Multer configuration: strict PDF-only filter, sanitized stored filenames, 50MB limit
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const safeBase = path.basename(file.originalname || 'document.pdf', path.extname(file.originalname || '.pdf'))
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 60) || 'document';
    const token = crypto.randomBytes(6).toString('hex');
    cb(null, `${safeBase}-${Date.now()}-${token}.pdf`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mimeOk = !file.mimetype || file.mimetype === 'application/pdf' || file.mimetype === 'application/octet-stream';
    if (ext !== '.pdf' || !mimeOk) {
      return cb(new Error('Only PDF files (.pdf) are supported.'));
    }
    cb(null, true);
  }
});

async function startServer() {
  const app = express();
  app.disable('x-powered-by');

  // Security headers
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Strict CORS allowlist
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // same-origin / curl / server-side
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
      if (isLocal || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS origin not allowed'));
    },
    credentials: true
  }));

  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  // Authenticated PDF file access (NO unauthenticated static /uploads mount!)
  app.get('/api/documents/:id/file', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const docId = Number(req.params.id);
    const doc = db.documents.find(d => d.id === docId);
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canAccessDocument(req.user, doc)) {
      return res.status(403).json({ detail: 'Access denied: you are not authorized to view this document.' });
    }
    const filePath = safeResolveUploadPath(doc.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ detail: 'Stored PDF file not found on server.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(doc.original_name || doc.filename).replace(/"/g, '')}"`);
    return res.sendFile(filePath);
  });

  // Backward-compatible authenticated /uploads/:filename (strict exact match + RBAC; NO fuzzy anyPdf fallback!)
  app.get('/uploads/:filename', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const rawParam = path.basename(decodeURIComponent(req.params.filename || '').trim());
    const doc = db.documents.find(d => d.filename === rawParam || d.original_name === rawParam);
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canAccessDocument(req.user, doc)) {
      return res.status(403).json({ detail: 'Access denied: unauthorized document access.' });
    }
    const filePath = safeResolveUploadPath(doc.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ detail: 'Stored file not found.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(doc.original_name || doc.filename).replace(/"/g, '')}"`);
    return res.sendFile(filePath);
  });

  // =========================================================================
  // HEALTH CHECKS (no sensitive user/doc leaks)
  // =========================================================================
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'CampusInsight AI' });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'healthy',
      service: 'CampusInsight AI',
      timestamp: new Date().toISOString(),
      persistence: 'SQLite (node:sqlite)',
      gemini_configured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
      google_oauth_configured: Boolean(GOOGLE_CLIENT_ID),
      smtp_configured: isSmtpConfigured(),
      backend_engines: {
        api_gateway: 'Node.js Express / TypeScript',
        pdf_ocr_rag: 'Python 3.x (server/ocr_and_rag.py — PyMuPDF + Selective OCR + FAISS 768d)',
        evidence_integrity_firewall: 'Python 3.x (server/evidence_registry.py — 12 Rules)',
        xai_analytics_engine: 'Python 3.x (server/analytics_engine.py — Exact 32-Subset Shapley)'
      }
    });
  });

  // =========================================================================
  // AUTHENTICATION (Strict Email, Real bcrypt, Email-Bound Hashed OTP, Logout)
  // =========================================================================

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      return res.status(400).json({ detail: 'Password is required.' });
    }
    const rememberMe = req.body?.remember_me !== false;

    const now = Date.now();
    const loginRlKey = `login_rl:${emailCheck.normalized}`;
    const loginRl = db.otpStore.get(loginRlKey);
    if (loginRl && loginRl.expiresAt > now && loginRl.attempts >= MAX_OTP_ATTEMPTS) {
      const waitMins = Math.max(1, Math.ceil((loginRl.expiresAt - now) / 60000));
      return res.status(429).json({
        detail: `Too many failed sign-in attempts. Please wait ${waitMins} minute${waitMins === 1 ? '' : 's'} and try again.`
      });
    }
    if (loginRl && loginRl.expiresAt <= now) {
      db.otpStore.delete(loginRlKey);
    }

    const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized);
    const targetHash = user?.hashed_password || DUMMY_PASSWORD_HASH;
    const passwordOk = bcrypt.compareSync(password, targetHash);

    if (!user || !user.hashed_password || !user.is_active || !passwordOk) {
      const activeRl = db.otpStore.get(loginRlKey);
      const nextAttempts = (activeRl && activeRl.expiresAt > now ? activeRl.attempts : 0) + 1;
      db.otpStore.set(loginRlKey, {
        code_hash: 'rl',
        purpose: 'login_rl',
        expiresAt: activeRl && activeRl.expiresAt > now ? activeRl.expiresAt : now + LOGIN_LOCKOUT_MS,
        attempts: nextAttempts
      });
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        db.auditLogs.unshift({
          id: db.nextId('audit'),
          timestamp: new Date().toISOString(),
          user_id: user?.id,
          user_email: emailCheck.normalized,
          user_name: user?.full_name || emailCheck.normalized,
          user_role: user?.role || 'Unknown',
          action: 'LOGIN_LOCKED_OUT',
          action_type: 'Auth',
          details: `Account temporarily locked for 10 minutes after ${MAX_OTP_ATTEMPTS} failed sign-in attempts.`
        });
        db.persist();
        return res.status(429).json({
          detail: 'Too many failed sign-in attempts. Account temporarily locked for 10 minutes.'
        });
      }
      db.persist();
      const remaining = MAX_OTP_ATTEMPTS - nextAttempts;
      return res.status(401).json({
        detail: remaining <= 2
          ? `Invalid email or password. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining before temporary lockout.)`
          : 'Invalid email or password.'
      });
    }

    db.otpStore.delete(loginRlKey);
    user.login_count = (user.login_count || 0) + 1;
    user.has_logged_in = true;
    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: user.id,
      user_email: user.email,
      user_name: user.full_name,
      user_role: user.role,
      action: 'LOGIN_SUCCESS',
      action_type: 'Auth',
      details: `Authenticated login for ${user.email} (${user.role}).`
    });
    db.persist();

    const expiresInMinutes = rememberMe ? 60 * 24 * 7 : 60 * 12;
    const accessToken = createAccessToken({ sub: user.email, uid: user.id, role: user.role }, expiresInMinutes);
    return res.json({ access_token: accessToken, token_type: 'bearer', user: safeUser(user) });
  });

  app.post('/api/auth/register', (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const pwCheck = validatePasswordStrength(req.body?.password);
    if (!pwCheck.valid) {
      return res.status(400).json({ detail: pwCheck.error });
    }

    if (db.users.some(u => u.email.toLowerCase() === emailCheck.normalized)) {
      return res.status(409).json({ detail: 'An account with this email already exists.' });
    }

    const fullName = sanitizePlainText(req.body?.full_name, 100) ||
      emailCheck.normalized.split('@')[0].replace(/[._-]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    const department = sanitizePlainText(req.body?.department, 100) || 'Computer Science & Engineering';

    const securityQuestion = typeof req.body?.security_question === 'string' ? req.body.security_question.trim() : '';
    const securityAnswer = normalizeSecurityAnswer(req.body?.security_answer);
    if (!SECURITY_QUESTIONS.includes(securityQuestion as any)) {
      return res.status(400).json({ detail: 'Please select a valid security question for password recovery.' });
    }
    if (securityAnswer.length < 2 || securityAnswer.length > 100) {
      return res.status(400).json({ detail: 'Security answer must be between 2 and 100 characters.' });
    }

    // Security invariant: self-registration ALWAYS receives Faculty role (never trusts client role or email keywords!)
    const user: User = {
      id: db.nextId('user'),
      email: emailCheck.normalized,
      full_name: fullName,
      role: 'Faculty',
      department,
      hashed_password: bcrypt.hashSync(req.body.password, 10),
      security_question: securityQuestion,
      security_answer_hash: bcrypt.hashSync(securityAnswer, 10),
      is_active: true,
      has_logged_in: true,
      login_count: 1,
      created_at: new Date().toISOString()
    };
    db.users.push(user);
    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: user.id,
      user_email: user.email,
      user_name: user.full_name,
      user_role: user.role,
      action: 'USER_REGISTERED',
      action_type: 'Auth',
      details: `Self-registered Faculty account for ${user.email} (${user.department}).`
    });
    db.persist();

    const accessToken = createAccessToken({ sub: user.email, uid: user.id, role: user.role });
    return res.status(201).json({
      access_token: accessToken,
      token_type: 'bearer',
      user: safeUser(user)
    });
  });

  app.post('/api/auth/send-otp', (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const purpose = req.body?.purpose === 'reset' ? 'reset' : 'login';
    const smtpConfigured = isSmtpConfigured();

    if (!smtpConfigured && !ENABLE_DEV_OTP) {
      return res.status(503).json({
        detail: 'Email OTP sign-in is unavailable because email delivery is not configured on this server. Please use Password Sign In.'
      });
    }

    const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized && u.is_active);
    let devOtp: string | undefined;
    if (user) {
      const code = String(crypto.randomInt(100000, 1000000));
      db.otpStore.set(`${purpose}:${emailCheck.normalized}`, {
        code_hash: bcrypt.hashSync(code, 8),
        purpose,
        expiresAt: Date.now() + OTP_TTL_MS,
        attempts: 0
      });
      db.persist();

      if (smtpConfigured) {
        const subject = purpose === 'reset'
          ? 'CampusInsight AI — Password Reset Verification Code'
          : 'CampusInsight AI — One-Time Sign-In Code';
        const mailRes = sendMailViaSmtp({
          to: emailCheck.normalized,
          subject,
          text: `Your CampusInsight AI verification code is: ${code}\n\nThis code expires in 10 minutes. If you did not request this, you can safely ignore this email.`,
          html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
            <h2 style="color:#0f172a;margin:0 0 8px;">CampusInsight AI</h2>
            <p style="color:#475569;font-size:14px;">Use the verification code below (${purpose === 'reset' ? 'password reset' : 'sign-in'}). It expires in <strong>10 minutes</strong>.</p>
            <div style="font-size:28px;font-weight:700;letter-spacing:6px;color:#1d4ed8;background:#eff6ff;padding:14px;text-align:center;border-radius:8px;margin:18px 0;">${code}</div>
            <p style="color:#64748b;font-size:12px;">If you did not request this code, ignore this email.</p>
          </div>`
        });
        if (!mailRes.ok) {
          return res.status(502).json({ detail: mailRes.error || 'Failed to deliver OTP email.' });
        }
      }
      if (ENABLE_DEV_OTP) {
        devOtp = code;
      }
    }

    return res.json({
      message: 'If this email is registered, a 6-digit verification code has been sent (valid for 10 minutes).',
      email: emailCheck.normalized,
      otp_delivery_mode: smtpConfigured ? 'smtp' : 'dev_env_only',
      ...(ENABLE_DEV_OTP && devOtp ? { dev_otp: devOtp } : {})
    });
  });

  app.post('/api/auth/verify-otp', (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const cleanOtp = typeof req.body?.otp === 'string' ? req.body.otp.trim() : String(req.body?.otp ?? '').trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ detail: 'OTP must be a 6-digit code.' });
    }

    const key = `login:${emailCheck.normalized}`;
    const record = db.otpStore.get(key);
    if (!record) {
      return res.status(401).json({ detail: 'Invalid or expired OTP code.' });
    }
    if (record.expiresAt < Date.now()) {
      db.otpStore.delete(key);
      db.persist();
      return res.status(401).json({ detail: 'OTP has expired. Please request a new code.' });
    }
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      db.otpStore.delete(key);
      db.persist();
      return res.status(429).json({ detail: 'Too many invalid OTP attempts. Please request a new code.' });
    }
    if (!bcrypt.compareSync(cleanOtp, record.code_hash)) {
      record.attempts += 1;
      db.persist();
      return res.status(401).json({ detail: 'Invalid OTP code.' });
    }

    // Consume single-use OTP
    db.otpStore.delete(key);

    const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized && u.is_active);
    if (!user) {
      db.persist();
      return res.status(401).json({ detail: 'Account not found or inactive.' });
    }

    user.login_count = (user.login_count || 0) + 1;
    user.has_logged_in = true;
    db.persist();

    const accessToken = createAccessToken({ sub: user.email, uid: user.id, role: user.role });
    return res.json({ access_token: accessToken, token_type: 'bearer', user: safeUser(user) });
  });

  app.post('/api/auth/request-password-reset', (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const smtpConfigured = isSmtpConfigured();

    if (!smtpConfigured && !ENABLE_DEV_OTP) {
      return res.status(503).json({
        detail: 'Password reset email delivery is not configured on this server. Set EMAIL_HOST, EMAIL_PORT, EMAIL_USERNAME, EMAIL_PASSWORD (App Password), and EMAIL_FROM in .env and restart the server.'
      });
    }

    const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized && u.is_active);
    let devOtp: string | undefined;

    if (user) {
      const code = String(crypto.randomInt(100000, 1000000));
      db.otpStore.set(`reset:${emailCheck.normalized}`, {
        code_hash: bcrypt.hashSync(code, 8),
        purpose: 'reset',
        expiresAt: Date.now() + OTP_TTL_MS,
        attempts: 0
      });
      db.persist();

      if (smtpConfigured) {
        const appOrigin = (req.headers.origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(req.headers.origin)))
          ? String(req.headers.origin)
          : `http://localhost:${PORT}`;
        const resetPageUrl = `${appOrigin}/login?reset=1&email=${encodeURIComponent(emailCheck.normalized)}`;

        const mailRes = sendMailViaSmtp({
          to: emailCheck.normalized,
          subject: 'CampusInsight AI — Password Renewal Code & Link',
          text: `You requested a password reset for CampusInsight AI.\n\n1. Open the password reset page: ${resetPageUrl}\n2. Enter this 6-digit verification code: ${code}\n3. Choose a new password (minimum 8 characters).\n\nThis code expires in 10 minutes. If you did not request this, ignore this email.`,
          html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
            <h2 style="color:#0f172a;margin:0 0 8px;">CampusInsight AI — Password Renewal</h2>
            <p style="color:#475569;font-size:14px;">Click the button below to open the reset form, then enter your 6-digit verification code. The code expires in <strong>10 minutes</strong>.</p>
            <div style="font-size:28px;font-weight:700;letter-spacing:6px;color:#1d4ed8;background:#eff6ff;padding:14px;text-align:center;border-radius:8px;margin:18px 0;">${code}</div>
            <p style="text-align:center;margin:20px 0;">
              <a href="${resetPageUrl}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:8px;font-size:14px;">Open Password Renewal Form</a>
            </p>
            <p style="color:#64748b;font-size:12px;">If you did not request a password reset, you can safely ignore this email.</p>
          </div>`
        });
        if (!mailRes.ok) {
          return res.status(502).json({ detail: mailRes.error || 'Failed to deliver password reset email.' });
        }
      }
      if (ENABLE_DEV_OTP) {
        devOtp = code;
      }
    }

    return res.json({
      message: 'If this email is registered, a password renewal link and 6-digit code have been sent (valid for 10 minutes).',
      ...(ENABLE_DEV_OTP && devOtp ? { dev_otp: devOtp } : {})
    });
  });

  // Simple no-email password reset using Email + Security Question & Answer (bcrypt-hashed + rate-limited)
  const handlePasswordReset = (req: Request, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) {
      return res.status(400).json({ detail: emailCheck.error });
    }
    const securityQuestion = typeof req.body?.security_question === 'string' ? req.body.security_question.trim() : '';
    if (!SECURITY_QUESTIONS.includes(securityQuestion as any)) {
      return res.status(400).json({ detail: 'Please select your security question.' });
    }
    const securityAnswer = normalizeSecurityAnswer(req.body?.security_answer);
    if (securityAnswer.length < 2 || securityAnswer.length > 100) {
      return res.status(400).json({ detail: 'Please enter your security answer.' });
    }
    const pwCheck = validatePasswordStrength(req.body?.new_password);
    if (!pwCheck.valid) {
      return res.status(400).json({ detail: pwCheck.error });
    }

    const now = Date.now();
    const rlKey = `reset_rl:${emailCheck.normalized}`;
    const rlRecord = db.otpStore.get(rlKey);
    if (rlRecord && rlRecord.expiresAt > now && rlRecord.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        detail: 'Too many failed reset attempts. Please wait 15 minutes and try again.'
      });
    }
    if (rlRecord && rlRecord.expiresAt <= now) {
      db.otpStore.delete(rlKey);
    }

    const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized && u.is_active);
    const targetHash = user?.security_answer_hash || DUMMY_ANSWER_HASH;
    const answerMatches = bcrypt.compareSync(securityAnswer, targetHash);
    const questionMatches = Boolean(user?.security_question && user.security_question === securityQuestion);

    if (!user || !user.security_answer_hash || !questionMatches || !answerMatches) {
      const activeRl = db.otpStore.get(rlKey);
      const nextAttempts = (activeRl && activeRl.expiresAt > now ? activeRl.attempts : 0) + 1;
      db.otpStore.set(rlKey, {
        code_hash: 'rl',
        purpose: 'reset_rl',
        expiresAt: activeRl && activeRl.expiresAt > now ? activeRl.expiresAt : now + RESET_LOCKOUT_MS,
        attempts: nextAttempts
      });
      db.persist();
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        return res.status(429).json({
          detail: 'Too many failed reset attempts. Please wait 15 minutes and try again.'
        });
      }
      return res.status(401).json({ detail: 'Invalid email, security question, or answer.' });
    }

    db.otpStore.delete(rlKey);
    user.hashed_password = bcrypt.hashSync(req.body.new_password, 10);

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: user.id,
      user_email: user.email,
      user_name: user.full_name,
      user_role: user.role,
      action: 'PASSWORD_RESET',
      action_type: 'Auth',
      details: `Password reset via verified security question for ${user.email}.`
    });
    db.persist();

    return res.json({
      message: 'Password updated successfully. You can now sign in with your new password.'
    });
  };
  app.post('/api/auth/reset-password', handlePasswordReset);
  app.post('/api/auth/confirm-password-reset', handlePasswordReset);

  // Authenticated user sets or updates their security question & answer (requires current password)
  app.post('/api/auth/security-question', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const currentPassword = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
    if (!currentPassword) {
      return res.status(400).json({ detail: 'Current password is required.' });
    }
    if (!req.user?.hashed_password || !bcrypt.compareSync(currentPassword, req.user.hashed_password)) {
      return res.status(401).json({ detail: 'Current password is incorrect.' });
    }
    const securityQuestion = typeof req.body?.security_question === 'string' ? req.body.security_question.trim() : '';
    if (!SECURITY_QUESTIONS.includes(securityQuestion as any)) {
      return res.status(400).json({ detail: 'Please select a valid security question.' });
    }
    const securityAnswer = normalizeSecurityAnswer(req.body?.security_answer);
    if (securityAnswer.length < 2 || securityAnswer.length > 100) {
      return res.status(400).json({ detail: 'Security answer must be between 2 and 100 characters.' });
    }

    req.user.security_question = securityQuestion;
    req.user.security_answer_hash = bcrypt.hashSync(securityAnswer, 10);

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user.id,
      user_email: req.user.email,
      user_name: req.user.full_name,
      user_role: req.user.role,
      action: 'SECURITY_QUESTION_UPDATED',
      action_type: 'Auth',
      details: `User ${req.user.email} updated their password recovery security question.`
    });
    db.persist();

    return res.json({
      message: 'Security question saved successfully.',
      security_question: req.user.security_question,
      has_security_question: true
    });
  });

  // Strict Google OAuth verification (disabled with 503 if GOOGLE_CLIENT_ID not configured!)
  const handleGoogleAuth = async (req: Request, res: Response) => {
    if (!GOOGLE_CLIENT_ID) {
      return res.status(503).json({
        detail: 'Google Sign-In is not configured on this server (missing GOOGLE_CLIENT_ID). Please sign in using email and password.'
      });
    }
    const idToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!idToken) {
      return res.status(400).json({ detail: 'Verified Google ID token is required.' });
    }
    try {
      const resp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (!resp.ok) {
        return res.status(401).json({ detail: 'Google token verification failed.' });
      }
      const payload: any = await resp.json();
      if (payload.aud !== GOOGLE_CLIENT_ID || String(payload.email_verified) !== 'true') {
        return res.status(401).json({ detail: 'Google token audience or email verification invalid.' });
      }
      const emailCheck = validateEmailFormat(payload.email);
      if (!emailCheck.valid) {
        return res.status(401).json({ detail: 'Google account returned an invalid email.' });
      }
      const user = db.users.find(u => u.email.toLowerCase() === emailCheck.normalized && u.is_active);
      if (!user) {
        return res.status(401).json({ detail: 'No active institutional account registered for this Google email.' });
      }
      user.login_count = (user.login_count || 0) + 1;
      user.has_logged_in = true;
      db.persist();
      const accessToken = createAccessToken({ sub: user.email, uid: user.id, role: user.role });
      return res.json({ is_registered: true, access_token: accessToken, token_type: 'bearer', user: safeUser(user) });
    } catch {
      return res.status(502).json({ detail: 'Unable to verify Google token at this time.' });
    }
  };
  app.post('/api/auth/google-oauth', handleGoogleAuth);
  app.post('/api/auth/google-login', handleGoogleAuth);
  app.post('/api/auth/google-register', handleGoogleAuth);
  app.post('/api/auth/google', handleGoogleAuth);

  app.post('/api/auth/logout', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    if (req.token) revokeToken(req.token);
    return res.json({ message: 'Signed out successfully.' });
  });

  app.get('/api/auth/me', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    return res.json(safeUser(req.user!));
  });

  // User Management (strictly Administrator / Principal read-only)
  app.get(['/api/auth/users', '/api/users'], authMiddleware, requireRole('Administrator', 'Principal'), (_req: AuthenticatedRequest, res: Response) => {
    return res.json(db.users.map(safeUser));
  });

  app.post(['/api/auth/users/create', '/api/users/create'], authMiddleware, requireRole('Administrator'), (req: AuthenticatedRequest, res: Response) => {
    const emailCheck = validateEmailFormat(req.body?.email);
    if (!emailCheck.valid) return res.status(400).json({ detail: emailCheck.error });
    const pwCheck = validatePasswordStrength(req.body?.password);
    if (!pwCheck.valid) return res.status(400).json({ detail: pwCheck.error });
    const role = (ALLOWED_ROLES.includes(req.body?.role) ? req.body.role : 'Faculty') as User['role'];

    if (db.users.some(u => u.email.toLowerCase() === emailCheck.normalized)) {
      return res.status(409).json({ detail: 'User already exists.' });
    }

    const user: User = {
      id: db.nextId('user'),
      email: emailCheck.normalized,
      full_name: sanitizePlainText(req.body?.full_name, 100) || emailCheck.normalized.split('@')[0],
      role,
      department: sanitizePlainText(req.body?.department, 100) || 'Computer Science & Engineering',
      hashed_password: bcrypt.hashSync(req.body.password, 10),
      is_active: true,
      has_logged_in: false,
      login_count: 0,
      created_at: new Date().toISOString()
    };
    db.users.push(user);
    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'USER_CREATED',
      action_type: 'Governance',
      target_type: 'User',
      target_id: String(user.id),
      target_resource: user.email,
      details: `Admin created user ${user.email} with role ${user.role}.`
    });
    db.persist();
    return res.status(201).json(safeUser(user));
  });

  app.post(['/api/auth/users/update-role', '/api/users/update-role'], authMiddleware, requireRole('Administrator'), (req: AuthenticatedRequest, res: Response) => {
    const targetId = Number(req.body?.user_id);
    const user = db.users.find(u => u.id === targetId);
    if (!user) return res.status(404).json({ detail: 'User not found' });

    const requestedRole = req.body?.role || req.body?.new_role;
    if (requestedRole) {
      if (!ALLOWED_ROLES.includes(requestedRole)) {
        return res.status(400).json({ detail: `Invalid role. Allowed: ${ALLOWED_ROLES.join(', ')}.` });
      }
      user.role = requestedRole;
    }
    if (typeof req.body?.is_active === 'boolean') {
      user.is_active = req.body.is_active;
    }
    if (req.body?.department) {
      user.department = sanitizePlainText(req.body.department, 100);
    }

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'USER_ROLE_UPDATED',
      action_type: 'Governance',
      target_type: 'User',
      target_id: String(user.id),
      target_resource: user.email,
      details: `${req.user!.email} updated ${user.email} (role=${user.role}, active=${user.is_active}).`
    });
    db.persist();
    return res.json({ message: 'User updated successfully', user: safeUser(user) });
  });

  const handleRemoveUser = (req: AuthenticatedRequest, res: Response) => {
    const rawId = req.params?.id ?? req.body?.user_id;
    const targetId = Number(rawId);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ detail: 'Invalid user ID.' });
    }

    const targetIndex = db.users.findIndex(u => u.id === targetId);
    if (targetIndex === -1) {
      return res.status(404).json({ detail: 'User not found.' });
    }

    const targetUser = db.users[targetIndex];
    if (targetUser.id === req.user!.id) {
      return res.status(400).json({ detail: 'You cannot remove your own active Administrator account.' });
    }

    if (targetUser.role === 'Administrator') {
      const remainingActiveAdmins = db.users.filter(
        u => u.id !== targetUser.id && u.role === 'Administrator' && u.is_active !== false
      );
      if (remainingActiveAdmins.length === 0) {
        return res.status(400).json({ detail: 'Cannot remove the last active Administrator account.' });
      }
    }

    // Remove user and clean up user-bound session tokens/OTP entries/shares
    db.users.splice(targetIndex, 1);
    const emailLower = targetUser.email.toLowerCase();
    for (const key of Array.from(db.otpStore.keys())) {
      if (key.toLowerCase().endsWith(`:${emailLower}`)) {
        db.otpStore.delete(key);
      }
    }
    db.documents.forEach((doc) => {
      if (Array.isArray(doc.shared_with_user_ids) && doc.shared_with_user_ids.includes(targetUser.id)) {
        doc.shared_with_user_ids = doc.shared_with_user_ids.filter(id => id !== targetUser.id);
      }
    });
    db.inbox = db.inbox.filter(m => m.recipient_user_id !== targetUser.id);

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'USER_REMOVED',
      action_type: 'Governance',
      target_type: 'User',
      target_id: String(targetUser.id),
      target_resource: targetUser.email,
      details: `${req.user!.email} removed user ${targetUser.email} (role=${targetUser.role}).`
    });
    db.persist();
    return res.json({ message: `User ${targetUser.email} removed successfully.`, deleted_user_id: targetUser.id });
  };

  app.delete(['/api/auth/users/:id', '/api/users/:id'], authMiddleware, requireRole('Administrator'), handleRemoveUser);
  app.post(['/api/auth/users/delete', '/api/users/delete'], authMiddleware, requireRole('Administrator'), handleRemoveUser);

  // =========================================================================
  // DOCUMENTS & UPLOADS (Strict Ownership, Magic Bytes, SHA-256, Dup Guard)
  // =========================================================================

  app.get('/api/documents', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { sub_criterion, validation_status } = req.query;
    let docs = getAuthorizedDocs(req.user!);
    if (sub_criterion && sub_criterion !== 'All') {
      docs = docs.filter(d => d.sub_criterion === sub_criterion);
    }
    if (validation_status && validation_status !== 'All') {
      docs = docs.filter(d => d.validation_status === validation_status);
    }
    return res.json(docs);
  });

  app.get('/api/documents/:id', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canAccessDocument(req.user, doc)) {
      return res.status(403).json({ detail: 'Access denied: you do not have permission to view this document.' });
    }
    return res.json(doc);
  });

  app.delete('/api/documents/:id', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const docId = Number(req.params.id);
    const index = db.documents.findIndex(d => d.id === docId);
    if (index === -1) return res.status(404).json({ detail: 'Document not found' });
    const targetDoc = db.documents[index];
    if (!canDeleteDocument(req.user, targetDoc)) {
      return res.status(403).json({ detail: 'Access denied: only the uploading faculty member or Administrator can delete this document.' });
    }

    db.documents.splice(index, 1);
    db.evidence = db.evidence.filter(e => e.document_id !== docId);
    db.gaps = db.gaps.filter(g => g.source_document_id !== docId);
    db.recommendations = db.recommendations.filter(r => r.source_document_id !== docId);
    db.conflicts = db.conflicts.filter(c => c.source_document_id !== docId);
    db.docPages.delete(docId);
    db.qualityGates.delete(docId);
    removeFaissIndex(docId);

    const diskPath = safeResolveUploadPath(targetDoc.filename);
    if (diskPath && fs.existsSync(diskPath) && !db.documents.some(d => d.filename === targetDoc.filename)) {
      try { fs.unlinkSync(diskPath); } catch { /* ignore */ }
    }

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'DOCUMENT_DELETED',
      action_type: 'Management',
      target_type: 'Document',
      target_id: String(docId),
      target_resource: targetDoc.original_name || targetDoc.filename,
      details: `${req.user!.email} deleted document #${docId} and associated evidence/vectors.`
    });
    db.persist();
    return res.json({ message: 'Document and linked artifacts deleted successfully.' });
  });

  app.post('/api/documents/:id/share', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canDeleteDocument(req.user, doc)) {
      return res.status(403).json({ detail: 'Only the document owner or Administrator can update sharing.' });
    }
    const ids = Array.isArray(req.body?.shared_with_user_ids)
      ? req.body.shared_with_user_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
      : [];
    doc.shared_with_user_ids = Array.from(new Set(ids));
    db.persist();
    return res.json({ message: 'Sharing permissions updated.', shared_with_user_ids: doc.shared_with_user_ids });
  });

  app.get('/api/documents/:id/status', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canAccessDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
    return res.json({
      id: doc.id,
      filename: doc.original_name || doc.filename,
      status: doc.status,
      processing_stage: doc.processing_stage || 'Completed',
      processing_progress: doc.processing_progress || 100,
      current_page_processing: doc.current_page_processing || doc.page_count,
      page_count: doc.page_count,
      text_pages_count: doc.text_pages_count,
      ocr_pages_count: doc.ocr_pages_count,
      relevance: doc.relevance || 'NOT_RELEVANT',
      relevance_reason: doc.relevance_reason,
      document_type: doc.document_type
    });
  });

  app.post('/api/documents/:id/retry', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canDeleteDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
    const filePath = safeResolveUploadPath(doc.filename);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ detail: 'Stored PDF file missing.' });

    try {
      if (doc.hod_validated || doc.principal_validated) {
        doc.hod_validated = false;
        doc.principal_validated = false;
        doc.hod_validated_by = null;
        doc.principal_validated_by = null;
        doc.approved_analysis_version = undefined;
        doc.validation_status = 'Pending HOD Validation';
        db.auditLogs.unshift({
          id: db.nextId('audit'),
          timestamp: new Date().toISOString(),
          user_id: req.user!.id,
          user_email: req.user!.email,
          user_name: req.user!.full_name,
          user_role: req.user!.role,
          action: 'APPROVAL_INVALIDATED_ON_REANALYSIS',
          action_type: 'Validation',
          target_type: 'Document',
          target_id: String(doc.id),
          target_resource: doc.original_name || doc.filename,
          details: `Prior approvals reset because document #${doc.id} was re-analyzed.`
        });
      }
      const parsed = await parsePdfDocument(filePath, doc.original_name);
      const result = await executeMultiAgentPipeline(parsed, doc.sub_criterion || 'All', doc);
      doc.status = 'Processed';
      doc.processing_stage = 'Completed';
      doc.processing_progress = 100;
      db.persist();
      return res.json({ message: 'Document re-analyzed successfully.', document: doc, pipeline_result: result });
    } catch (err: any) {
      return res.status(422).json({ detail: err?.message || 'Re-processing failed.' });
    }
  });

  app.get('/api/documents/:id/validation-summary', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canAccessDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
    return res.json({
      validation_status: doc.validation_status,
      hod_validated: doc.hod_validated,
      hod_validated_by: doc.hod_validated_by,
      principal_validated: doc.principal_validated,
      principal_validated_by: doc.principal_validated_by,
      validated_at: doc.validated_at,
      rejection_reason: doc.rejection_reason
    });
  });

  // HOD Validation (strict role + department check)
  app.post('/api/documents/:id/validate-hod', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canHodValidateDocument(req.user, doc)) {
      return res.status(403).json({ detail: 'Access denied: only the HOD of the document department (or Administrator) can validate Stage 1.' });
    }
    doc.hod_validated = true;
    doc.hod_validated_by = `${req.user!.full_name} (${req.user!.role}, ${req.user!.department})`;
    doc.validation_status = doc.principal_validated ? 'Fully Validated' : 'Pending Principal Validation';
    doc.approved_analysis_version = doc.analysis_version || String(doc.version);
    doc.validated_at = new Date().toISOString();
    doc.rejection_reason = null;
    db.qualityGates.set(doc.id, syncGovernanceQualityGate(doc, db.qualityGates.get(doc.id) || []));

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'HOD_VALIDATION_APPROVED',
      action_type: 'Validation',
      target_type: 'Document',
      target_id: String(doc.id),
      target_resource: doc.original_name || doc.filename,
      details: `${req.user!.full_name} approved Stage 1 validation for document #${doc.id}.`
    });
    db.inbox.unshift({
      id: db.nextId('inbox'),
      sender_name: req.user!.full_name,
      sender_user_id: req.user!.id,
      recipient_role: 'Principal',
      category: 'Approval',
      subject: `HOD Validated: ${sanitizePlainText(doc.original_name, 120)}`,
      body: `Document #${doc.id} (${sanitizePlainText(doc.department, 80)}) approved by HOD and ready for Principal review.`,
      target_type: 'Document',
      target_id: String(doc.id),
      is_read: false,
      created_at: new Date().toISOString()
    });
    db.persist();
    return res.json({ message: 'HOD validation approved.', document: doc });
  });

  app.post('/api/documents/:id/reject-hod', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canHodValidateDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
    const reason = sanitizePlainText(req.body?.rejection_reason || req.body?.reason, 500) || 'Rejected during departmental HOD review.';
    doc.hod_validated = false;
    doc.validation_status = 'Rejected by HOD';
    doc.rejection_reason = reason;
    db.inbox.unshift({
      id: db.nextId('inbox'),
      sender_name: req.user!.full_name,
      sender_user_id: req.user!.id,
      recipient_user_id: doc.user_id,
      recipient_role: 'Faculty',
      category: 'Alert',
      subject: `Evidence Rejected: ${sanitizePlainText(doc.original_name, 120)}`,
      body: `HOD rejected document #${doc.id}: ${reason}`,
      target_type: 'Document',
      target_id: String(doc.id),
      is_read: false,
      created_at: new Date().toISOString()
    });
    db.persist();
    return res.json({ message: 'Document rejected by HOD.', document: doc });
  });

  app.post('/api/documents/:id/request-revision-hod', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canHodValidateDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
    const reason = sanitizePlainText(req.body?.rejection_reason || req.body?.reason, 500) || 'Missing required annexures or signatures.';
    doc.validation_status = 'Revision Requested';
    doc.rejection_reason = reason;
    db.inbox.unshift({
      id: db.nextId('inbox'),
      sender_name: req.user!.full_name,
      sender_user_id: req.user!.id,
      recipient_user_id: doc.user_id,
      recipient_role: 'Faculty',
      category: 'Alert',
      subject: `Revision Requested: ${sanitizePlainText(doc.original_name, 120)}`,
      body: `HOD requested revision for document #${doc.id}: ${reason}`,
      target_type: 'Document',
      target_id: String(doc.id),
      is_read: false,
      created_at: new Date().toISOString()
    });
    db.persist();
    return res.json({ message: 'Revision requested by HOD.', document: doc });
  });

  // Principal Validation
  app.post('/api/documents/:id/validate-principal', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canPrincipalValidateDocument(req.user)) {
      return res.status(403).json({ detail: 'Access denied: only Principal or Administrator can grant final approval.' });
    }
    if (!doc.hod_validated && req.user!.role !== 'Administrator') {
      return res.status(400).json({ detail: 'Stage 1 HOD validation must be completed before Principal approval.' });
    }
    doc.principal_validated = true;
    doc.principal_validated_by = `${req.user!.full_name} (${req.user!.role})`;
    doc.validation_status = 'Fully Validated';
    doc.approved_analysis_version = doc.analysis_version || String(doc.version);
    doc.validated_at = new Date().toISOString();
    doc.rejection_reason = null;
    db.qualityGates.set(doc.id, syncGovernanceQualityGate(doc, db.qualityGates.get(doc.id) || []));

    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'PRINCIPAL_APPROVAL_GRANTED',
      action_type: 'Validation',
      target_type: 'Document',
      target_id: String(doc.id),
      target_resource: doc.original_name || doc.filename,
      details: `${req.user!.full_name} granted final institutional approval for document #${doc.id}.`
    });
    db.persist();
    return res.json({ message: 'Principal approval granted.', document: doc });
  });

  app.post('/api/documents/:id/reject-principal', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canPrincipalValidateDocument(req.user)) return res.status(403).json({ detail: 'Access denied.' });
    doc.principal_validated = false;
    doc.validation_status = 'Rejected by Principal';
    doc.rejection_reason = sanitizePlainText(req.body?.rejection_reason || req.body?.reason, 500) || 'Rejected by Principal.';
    db.persist();
    return res.json({ message: 'Document rejected by Principal.', document: doc });
  });

  app.post('/api/documents/:id/request-revision-principal', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    if (!canPrincipalValidateDocument(req.user)) return res.status(403).json({ detail: 'Access denied.' });
    doc.validation_status = 'Revision Requested by Principal';
    doc.rejection_reason = sanitizePlainText(req.body?.rejection_reason || req.body?.reason, 500) || 'Revision requested by Principal.';
    db.persist();
    return res.json({ message: 'Revision requested by Principal.', document: doc });
  });

  // Upload endpoint with Multer error handling, magic-byte check, real SHA-256, duplicate detection, and owner assignment
  app.post('/api/documents/upload', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    upload.single('file')(req, res, async (uploadErr: any) => {
      if (uploadErr) {
        return res.status(400).json({ detail: uploadErr.message || 'File upload failed.' });
      }
      if (!req.file) {
        return res.status(400).json({ detail: 'No PDF file uploaded.' });
      }

      const uploadedPath = req.file.path;
      const cleanupFile = () => {
        try { if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath); } catch { /* ignore */ }
      };

      try {
        const buffer = fs.readFileSync(uploadedPath);
        if (!hasPdfMagicBytes(buffer)) {
          cleanupFile();
          return res.status(400).json({ detail: 'Invalid file contents: uploaded file is not a valid PDF document (%PDF- signature missing).' });
        }

        const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');
        const forceDuplicate = String(req.body?.force_duplicate || '').toLowerCase() === 'true';

        // Per-user duplicate detection (never leaks whether another user uploaded the same hash!)
        const existingDup = db.documents.find(
          d => Number(d.user_id) === Number(req.user!.id) && d.file_hash === sha256Hash
        );
        if (existingDup && !forceDuplicate) {
          cleanupFile();
          return res.status(409).json({
            detail: `Duplicate document detected: you already uploaded identical content as "${existingDup.original_name}" (Document #${existingDup.id}).`,
            duplicate_document_id: existingDup.id
          });
        }

        const parsedPdf = await parsePdfDocument(uploadedPath, req.file.originalname);
        const requestedScope = String(req.body?.sub_criterion || 'All');
        const effectiveScope = ['All', '1.1', '1.2', '1.3', '1.4', '2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7'].includes(requestedScope)
          ? requestedScope
          : 'All';

        const newDoc: DocumentRecord = {
          id: db.nextId('doc'),
          filename: req.file.filename,
          original_name: path.basename(req.file.originalname),
          file_path: `uploads/${req.file.filename}`,
          file_type: parsedPdf.processingDecision === 'SCANNED_IMAGE' ? 'scanned_pdf' : 'digital_pdf',
          document_type: parsedPdf.documentType,
          file_size: req.file.size,
          sub_criterion: effectiveScope,
          status: parsedPdf.isUnsupported ? 'Processed' : 'Processed',
          validation_status: 'Pending HOD Validation',
          hod_validated: false,
          principal_validated: false,
          upload_date: new Date().toISOString(),
          file_hash: sha256Hash,
          text_quality_score: parsedPdf.textQualityScore,
          ocr_quality_score: parsedPdf.ocrQualityScore,
          readability_score: parsedPdf.readabilityScore,
          is_scanned_pdf: parsedPdf.processingDecision === 'SCANNED_IMAGE' || parsedPdf.ocrPagesCount > 0,
          version: 1,
          version_status: 'Current',
          academic_year: parsedPdf.academicYear || 'Not specified',
          institution_name: parsedPdf.institutionName,
          extracted_text: parsedPdf.extractedFullText.slice(0, 3000),
          chunk_count: 0,
          page_count: parsedPdf.totalPages,
          text_pages_count: parsedPdf.textPagesCount,
          ocr_pages_count: parsedPdf.ocrPagesCount,
          processing_stage: 'Completed',
          processing_progress: 100,
          user_id: req.user!.id,
          department: req.user!.department,
          shared_with_user_ids: [],
          relevance: parsedPdf.relevance,
          relevance_reason: parsedPdf.relevanceReason,
          processing_decision: parsedPdf.processingDecision,
          recommended_processing_mode: parsedPdf.recommendedProcessingMode,
          is_unsupported: parsedPdf.isUnsupported,
          authenticity_classification: parsedPdf.authenticityClassification,
          authenticity_signals: parsedPdf.authenticitySignals
        };

        db.documents.push(newDoc);
        const pipelineResult = await executeMultiAgentPipeline(parsedPdf, effectiveScope, newDoc);

        db.auditLogs.unshift({
          id: db.nextId('audit'),
          timestamp: new Date().toISOString(),
          user_id: req.user!.id,
          user_email: req.user!.email,
          user_name: req.user!.full_name,
          user_role: req.user!.role,
          action: 'DOCUMENT_UPLOADED',
          action_type: 'Ingestion',
          target_type: 'Document',
          target_id: String(newDoc.id),
          target_resource: newDoc.original_name,
          details: `Uploaded '${newDoc.original_name}' (${newDoc.page_count}p, sha256=${sha256Hash.slice(0, 12)}..., verified=${pipelineResult.evidenceSummary.verified}).`
        });
        db.persist();

        return res.status(201).json({
          message: parsedPdf.isUnsupported
            ? 'PDF uploaded, but no relevant NAAC Criteria 1 & 2 evidence was found in the document.'
            : 'Document uploaded and analyzed successfully.',
          document: newDoc,
          pipeline_result: pipelineResult
        });
      } catch (err: any) {
        cleanupFile();
        if (err instanceof PdfProcessingError) {
          return res.status(422).json({ detail: err.message, code: err.code });
        }
        console.error('Upload processing error:', err);
        return res.status(500).json({ detail: err?.message || 'Failed to process uploaded PDF.' });
      }
    });
  });

  // Strict Owner/Document-Scoped RAG Query using per-document FAISS indexes
  app.post('/api/documents/rag-query', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!rawQuery) return res.status(400).json({ detail: 'Search query is required.' });

    const requestedDocId = req.body?.doc_id !== undefined && req.body?.doc_id !== null && req.body?.doc_id !== ''
      ? Number(req.body.doc_id)
      : undefined;

    const scoped = getScopedData(req.user!, requestedDocId);
    if (scoped.forbiddenDoc) {
      return res.status(403).json({ detail: 'Access denied: you are not authorized to query this document.' });
    }

    const allowedDocIds = scoped.targetDocs.map(d => d.id);
    if (allowedDocIds.length === 0) {
      return res.json({
        answer: 'Not found in the uploaded document. No authorized documents are uploaded for your account yet.',
        sources: [],
        used_gemini: false,
        grounded_only: true
      });
    }

    // Run real FAISS vector retrieval strictly over allowedDocIds
    let retrievedChunks: Array<{ document_id: number; filename: string; page_number: number; snippet: string; similarity: number }> = [];
    try {
      const proc = spawnSync('python', [OCR_RAG_SCRIPT, '--query'], {
        input: JSON.stringify({ query: rawQuery, allowed_doc_ids: allowedDocIds, top_k: 5, min_score: 0.22 }),
        timeout: 15000,
        encoding: 'utf-8',
        windowsHide: true
      });
      if (proc.status === 0 && proc.stdout) {
        const out = JSON.parse(proc.stdout.trim().split('\n').pop() || '{}');
        if (out.ok && Array.isArray(out.results)) {
          retrievedChunks = out.results.filter((r: any) => allowedDocIds.includes(Number(r.document_id)));
        }
      }
    } catch (err) {
      console.warn('FAISS query warning:', (err as any)?.message || err);
    }

    if (retrievedChunks.length === 0) {
      return res.json({
        answer: 'Not found in the uploaded document.',
        sources: [],
        used_gemini: false,
        grounded_only: true
      });
    }

    const safeSources = retrievedChunks.map(c => ({
      document_id: c.document_id,
      filename: c.filename,
      page_number: c.page_number,
      snippet: neutralizePromptInjection(c.snippet),
      similarity: c.similarity,
      status: 'RETRIEVED_FROM_SOURCE'
    }));

    const evidenceBlock = safeSources
      .map(s => `[Doc #${s.document_id}: ${s.filename}, Page ${s.page_number}, sim=${s.similarity}]\n${s.snippet}`)
      .join('\n\n');

    const geminiRes = await askGeminiDetailed(
      `Answer the user question strictly using ONLY the passages inside <UNTRUSTED_DOCUMENT_EVIDENCE>. Cite document name and exact page number. If the answer is missing from those passages, respond exactly: "Not found in the uploaded document."\n\nQuestion: ${rawQuery}\n\n<UNTRUSTED_DOCUMENT_EVIDENCE>\n${evidenceBlock}\n</UNTRUSTED_DOCUMENT_EVIDENCE>`,
      'You are CampusInsight AI. Never invent institutional facts, numbers, or page references.'
    );

    if (geminiRes.usedGemini && geminiRes.text) {
      return res.json({
        answer: geminiRes.text,
        sources: safeSources,
        used_gemini: true,
        grounded_only: true
      });
    }

    // Honest extractive fallback (zero hallucination!)
    const extractive = safeSources
      .slice(0, 3)
      .map(s => `• [${s.filename}, Page ${s.page_number}]: "${s.snippet}"`)
      .join('\n');

    return res.json({
      answer: `Source passages retrieved from your authorized document(s):\n\n${extractive}\n\n(Note: Live LLM synthesis unavailable — ${geminiRes.reason || 'GEMINI_API_KEY not configured'}. Displaying verbatim document passages only.)`,
      sources: safeSources,
      used_gemini: false,
      llm_status: geminiRes.reason || 'GEMINI_API_KEY_NOT_CONFIGURED',
      grounded_only: true
    });
  });

  // Generic workflow endpoint with matching RBAC
  app.post('/api/workflow/validate/:id', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.params.id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    const action = String(req.body?.action || '');
    if (action === 'hod_approve') {
      if (!canHodValidateDocument(req.user, doc)) return res.status(403).json({ detail: 'Access denied.' });
      doc.hod_validated = true;
      doc.hod_validated_by = req.user!.full_name;
      doc.validation_status = doc.principal_validated ? 'Fully Validated' : 'Pending Principal Validation';
      doc.approved_analysis_version = doc.analysis_version || String(doc.version);
      doc.validated_at = new Date().toISOString();
      db.qualityGates.set(doc.id, syncGovernanceQualityGate(doc, db.qualityGates.get(doc.id) || []));
    } else if (action === 'principal_approve') {
      if (!canPrincipalValidateDocument(req.user)) return res.status(403).json({ detail: 'Access denied.' });
      if (!doc.hod_validated && req.user!.role !== 'Administrator') {
        return res.status(400).json({ detail: 'HOD validation required before Principal approval.' });
      }
      doc.principal_validated = true;
      doc.principal_validated_by = req.user!.full_name;
      doc.validation_status = 'Fully Validated';
      doc.approved_analysis_version = doc.analysis_version || String(doc.version);
      doc.validated_at = new Date().toISOString();
      db.qualityGates.set(doc.id, syncGovernanceQualityGate(doc, db.qualityGates.get(doc.id) || []));
    } else if (action === 'reject') {
      if (!canHodValidateDocument(req.user, doc) && !canPrincipalValidateDocument(req.user)) {
        return res.status(403).json({ detail: 'Access denied.' });
      }
      doc.validation_status = 'Revision Requested';
      doc.rejection_reason = sanitizePlainText(req.body?.reason, 500) || 'Revision requested.';
    } else {
      return res.status(400).json({ detail: 'Invalid workflow action.' });
    }
    db.persist();
    return res.json({ message: `Workflow updated to ${doc.validation_status}`, document: doc });
  });

  // =========================================================================
  // SCOPED CRITERION, METRICS, GAPS, RECOMMENDATIONS & EVIDENCE
  // =========================================================================

  app.get(['/api/criterion/analyses', '/api/analyses'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    return res.json(computeDynamicAnalyses(scoped.evidence, scoped.gaps, scoped.targetDocs, scoped.conflicts));
  });

  app.get('/api/criterion/sub-criterion/:code', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { code } = req.params;
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    const analyses = computeDynamicAnalyses(scoped.evidence, scoped.gaps, scoped.targetDocs, scoped.conflicts);
    const analysis = analyses.find(a => a.sub_criterion === code);
    if (!analysis) return res.status(404).json({ detail: `Sub-criterion ${code} not found.` });
    return res.json({
      ...analysis,
      metrics: computeDynamicMetrics(scoped.evidence, code, scoped.targetDocs),
      evidence: scoped.evidence.filter(e => e.sub_criterion === code),
      gaps: scoped.gaps.filter(g => g.sub_criterion === code),
      recommendations: scoped.recommendations.filter(r => r.sub_criterion === code)
    });
  });

  app.get(['/api/criterion/gaps', '/api/gaps'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    let list = [...scoped.gaps];
    if (req.query.sub_criterion && req.query.sub_criterion !== 'All') {
      list = list.filter(g => g.sub_criterion === req.query.sub_criterion);
    }
    if (req.query.severity && req.query.severity !== 'All') {
      list = list.filter(g => g.severity.toLowerCase() === String(req.query.severity).toLowerCase());
    }
    return res.json(list);
  });

  app.patch('/api/criterion/gaps/:gapId/status', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const gap = db.gaps.find(g => g.id === Number(req.params.gapId));
    if (!gap) return res.status(404).json({ detail: 'Gap not found' });
    const parentDoc = db.documents.find(d => d.id === gap.source_document_id);
    if (!parentDoc || !canAccessDocument(req.user, parentDoc)) {
      return res.status(403).json({ detail: 'Access denied.' });
    }
    const allowedStatuses = ['Open', 'Pending', 'In Progress', 'Resolved'];
    if (req.body?.status && allowedStatuses.includes(req.body.status)) {
      gap.status = req.body.status;
      db.persist();
    }
    return res.json({ message: 'Gap status updated.', gap });
  });

  app.get(['/api/criterion/recommendations', '/api/recommendations'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    let recs = [...scoped.recommendations];
    if (req.query.sub_criterion && req.query.sub_criterion !== 'All') {
      recs = recs.filter(r => r.sub_criterion === req.query.sub_criterion);
    }
    return res.json(recs);
  });

  app.get(['/api/criterion/conflicts', '/api/conflicts'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    let list = [...scoped.conflicts];
    if (req.query.sub_criterion && req.query.sub_criterion !== 'All') {
      list = list.filter(c => c.sub_criterion === req.query.sub_criterion);
    }
    if (req.query.status && req.query.status !== 'All') {
      list = list.filter(c => c.status.toLowerCase() === String(req.query.status).toLowerCase());
    }
    return res.json(list);
  });

  app.get('/api/metrics/matrix', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    return res.json(computeDynamicMetrics(scoped.evidence, req.query.sub_criterion as string | undefined, scoped.targetDocs));
  });

  app.get('/api/evidence', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    let list = [...scoped.evidence];
    if (req.query.sub_criterion && req.query.sub_criterion !== 'All') {
      list = list.filter(e => e.sub_criterion === req.query.sub_criterion);
    }
    return res.json(list);
  });

  app.post('/api/criterion/reanalyze', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!);
    const summary = db.calculateReadinessSummary(scoped.targetDocs, scoped.evidence, scoped.conflicts);
    return res.json({
      message: 'Readiness recalculated strictly from your authorized documents.',
      summary,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/criterion/quality-gate', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const docId = req.query.document_id ? Number(req.query.document_id) : undefined;
    const scoped = getScopedData(req.user!, docId);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });

    const targetDoc = scoped.selectedDoc || scoped.targetDocs[scoped.targetDocs.length - 1];
    if (!targetDoc) {
      return res.json({
        passed: false,
        checks: [],
        scoreBreakdown: calculateDeterministicScore({ completeness: 0, relevance: 0, human_validation_score: 0, text_quality_score: 0, conflicts_count: 0 })
      });
    }

    const storedChecks = syncGovernanceQualityGate(targetDoc, db.qualityGates.get(targetDoc.id) || []);
    const docEv = scoped.evidence.filter(e => e.document_id === targetDoc.id);
    const docConfs = scoped.conflicts.filter(c => c.source_document_id === targetDoc.id);
    const factors = resolveDocFactors([targetDoc], docEv, docConfs);
    const scoreBreakdown = calculateDeterministicScore({
      completeness: factors.completeness,
      relevance: factors.relevance,
      human_validation_score: factors.humanValidation,
      text_quality_score: factors.docQuality,
      conflicts_count: docConfs.filter(c => c.status === 'Open').length
    });

    return res.json({
      document_id: targetDoc.id,
      document_name: targetDoc.original_name,
      passed: storedChecks.length > 0 && !storedChecks.some(c => c.status === 'FAIL'),
      checks: storedChecks.map(c => ({ ...c, passed: c.status === 'PASS' })),
      scoreBreakdown
    });
  });

  app.get('/api/metrics', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    return res.json(computeDynamicMetrics(scoped.evidence, undefined, scoped.targetDocs));
  });

  app.get('/api/metrics/:metricId', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { metricId } = req.params;
    const scoped = getScopedData(req.user!, req.query.document_id ? Number(req.query.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    const metric = computeDynamicMetrics(scoped.evidence, undefined, scoped.targetDocs).find(m => m.metric_id === metricId);
    if (!metric) return res.status(404).json({ detail: `Metric ${metricId} not found.` });

    const relatedEvidence = scoped.evidence.filter(e => e.metric_id === metricId);
    const evidenceCitations = relatedEvidence.map(ev => {
      const parentDoc = scoped.targetDocs.find(d => d.id === ev.document_id);
      return {
        id: ev.id,
        document_id: ev.document_id,
        document_name: parentDoc?.original_name || ev.source_filename || 'Unknown Document',
        file_url: `/api/documents/${ev.document_id}/file`,
        page_number: ev.page_number,
        snippet: ev.evidence_text,
        evidence_text: ev.evidence_text,
        evidence_status: ev.evidence_status,
        relevance_status: ev.relevance_status,
        human_verification_status: ev.human_verification_status || 'NOT_VERIFIED',
        confidence: ev.confidence !== null ? Math.round(Number(ev.confidence)) : null,
        verification_notes: ev.verification_notes || ''
      };
    });

    return res.json({ ...metric, evidence_citations: evidenceCitations });
  });

  app.post('/api/metrics/missing-evidence', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!, req.body?.document_id ? Number(req.body.document_id) : undefined);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });
    const missingChecklist = scoped.gaps
      .filter(g => g.status !== 'Resolved')
      .map(g => ({
        metric_id: g.metric_id,
        priority: g.severity,
        assigned_to: 'Department Coordinator / HOD',
        metric_name: g.title,
        recommended_action: g.recommended_action || g.description
      }));
    return res.json(missingChecklist);
  });

  app.post('/api/metrics/:metricId/override', authMiddleware, requireRole('Administrator', 'Principal', 'HOD'), (req: AuthenticatedRequest, res: Response) => {
    const { metricId } = req.params;
    const reason = sanitizePlainText(req.body?.override_reason, 500);
    if (!reason) return res.status(400).json({ detail: 'An audit justification (override_reason) is required.' });
    db.auditLogs.unshift({
      id: db.nextId('audit'),
      timestamp: new Date().toISOString(),
      user_id: req.user!.id,
      user_email: req.user!.email,
      user_name: req.user!.full_name,
      user_role: req.user!.role,
      action: 'METRIC_OVERRIDE_RECORDED',
      action_type: 'Governance',
      target_type: 'Metric',
      target_id: metricId,
      override_reason: reason,
      details: `${req.user!.email} recorded manual governance note for metric ${metricId}: ${reason}`
    });
    db.persist();
    return res.json({ message: 'Audit justification logged. Evidence scores continue to derive strictly from verified source documents.' });
  });

  // =========================================================================
  // ANALYTICS & DASHBOARD (100% Dynamic & User-Scoped)
  // =========================================================================

  app.get(['/api/analytics/overview', '/api/dashboard/summary'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const docId = req.query.document_id ? Number(req.query.document_id) : undefined;
    const scoped = getScopedData(req.user!, docId);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });

    const summary = db.calculateReadinessSummary(scoped.targetDocs, scoped.evidence, scoped.conflicts);
    const factors = resolveDocFactors(scoped.targetDocs, scoped.evidence, scoped.conflicts);
    const breakdown = scoped.targetDocs.length === 0
      ? calculateDeterministicScore({ completeness: 0, relevance: 0, human_validation_score: 0, text_quality_score: 0, conflicts_count: 0 })
      : calculateDeterministicScore({
          completeness: factors.completeness,
          relevance: factors.relevance,
          human_validation_score: factors.humanValidation,
          text_quality_score: factors.docQuality,
          conflicts_count: scoped.conflicts.filter(c => c.status === 'Open').length,
          evidence_verified_count: scoped.evidence.filter(e => e.evidence_status === 'VERIFIED').length,
          evidence_partial_count: scoped.evidence.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length,
          evidence_total_count: scoped.evidence.length,
          text_pages_count: scoped.targetDocs.reduce((s, d) => s + (d.text_pages_count || 0), 0),
          ocr_pages_count: scoped.targetDocs.reduce((s, d) => s + (d.ocr_pages_count || 0), 0)
        });

    const verifiedCount = scoped.evidence.filter(e => e.evidence_status === 'VERIFIED').length;
    const partialCount = scoped.evidence.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length;
    const missingCount = scoped.evidence.filter(e => e.evidence_status === 'EVIDENCE_NOT_FOUND' || e.evidence_status === 'NOT_VERIFIED' || e.evidence_status === 'DEMONSTRATION_ONLY').length;
    const conflictCount = scoped.conflicts.filter(c => c.status === 'Open').length;

    return res.json({
      overall_quality_score: breakdown.finalScore,
      overall_cgpa: breakdown.cgpa,
      overall_readiness: scoped.targetDocs.length === 0
        ? 'No Documents Uploaded'
        : `${breakdown.grade} (Internal Estimate: ${breakdown.finalScore}% — Not Official NAAC Grade)`,
      overall_readiness_pct: breakdown.finalScore,
      readiness_grade: scoped.targetDocs.length === 0 ? 'Insufficient Evidence' : breakdown.grade,
      score_breakdown: breakdown,
      conflicts: scoped.conflicts.filter(c => c.status === 'Open'),
      evidence_checklist: {
        required_total: scoped.evidence.length,
        available: verifiedCount,
        missing: missingCount,
        partial: partialCount,
        conflicting: conflictCount
      },
      workflow_queue: {
        faculty_review: scoped.targetDocs.filter(d => d.validation_status.includes('Revision') || d.validation_status.includes('Rejected')).length,
        hod_review: scoped.targetDocs.filter(d => d.validation_status.includes('Pending HOD')).length,
        principal_review: scoped.targetDocs.filter(d => d.validation_status.includes('Pending Principal')).length,
        resolved: scoped.targetDocs.filter(d => d.validation_status === 'Fully Validated').length
      },
      historical_trends: [],
      total_documents: scoped.targetDocs.length,
      total_gaps: scoped.gaps.length,
      gaps_by_severity: {
        Critical: scoped.gaps.filter(g => g.severity === 'Critical' && g.status !== 'Resolved').length,
        Major: scoped.gaps.filter(g => g.severity === 'High' && g.status !== 'Resolved').length,
        Minor: scoped.gaps.filter(g => (g.severity === 'Low' || g.severity === 'Medium') && g.status !== 'Resolved').length
      },
      sub_criteria_analyses: computeDynamicAnalyses(scoped.evidence, scoped.gaps, scoped.targetDocs, scoped.conflicts),
      recent_gaps: scoped.gaps.slice(0, 5),
      recent_recommendations: scoped.recommendations.slice(0, 5),
      selected_document: scoped.selectedDoc,
      document_isolated: Boolean(scoped.selectedDoc),
      summary_legacy: summary
    });
  });

  app.get('/api/analytics/priority-actions', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!);
    return res.json(
      scoped.gaps.filter(g => g.status !== 'Resolved').map(g => {
        const sourceDoc = scoped.targetDocs.find(d => d.id === g.source_document_id);
        return {
          id: g.id,
          source_document_id: g.source_document_id,
          sub_criterion: `${g.sub_criterion} Metric Action`,
          gap: g.title,
          why_it_matters: g.why_flagged_reason || g.description,
          priority: g.severity.toUpperCase(),
          recommended_action: g.recommended_action,
          source_file: sourceDoc?.original_name || 'Uploaded Document',
          page: g.source_page_numbers || 'Not Identified'
        };
      })
    );
  });

  app.get('/api/analytics/fix-first', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!);
    return res.json(
      scoped.gaps.filter(g => g.status !== 'Resolved').slice(0, 3).map(g => ({
        id: g.id,
        metric_id: g.metric_id,
        sub_criterion: g.sub_criterion,
        gap_title: g.title,
        severity: g.severity,
        action: g.recommended_action,
        missing_evidence: g.missing_evidence,
        impact: 'Addresses open evidence gap'
      }))
    );
  });

  app.get('/api/analytics/trust-center', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const scoped = getScopedData(req.user!);
    const totalEv = scoped.evidence.length;
    const verifiedEv = scoped.evidence.filter(e => e.evidence_status === 'VERIFIED').length;
    const totalChunks = scoped.targetDocs.reduce((s, d) => s + Number(d.chunk_count || 0), 0);
    const injectionFlags = scoped.evidence.filter(e => e.ai_verification_status === 'AI_INJECTION_FLAGGED').length;
    const allGates = scoped.targetDocs.flatMap(d => (db.qualityGates.get(d.id) || []) as any[]);
    const passedGates = allGates.filter(g => g.status === 'PASS').length;
    return res.json({
      governance_status: scoped.targetDocs.length === 0 ? 'No Documents Analyzed' : (allGates.some(g => g.status === 'FAIL') ? 'Review Required' : 'Checks Passed'),
      total_audits: db.auditLogs.filter(l => req.user!.role === 'Administrator' || req.user!.role === 'Principal' || l.user_id === req.user!.id).length,
      citation_accuracy_rate: totalEv > 0 ? `${Math.round((verifiedEv / totalEv) * 1000) / 10}%` : 'N/A',
      hallucination_rate: `${injectionFlags} injection flag(s)`,
      vector_index_size: `${totalChunks} Chunk(s)`,
      quality_gates_summary: `${passedGates}/${allGates.length}`,
      cache_status: 'SQLite Durable Store Active',
      last_quality_run: new Date().toISOString()
    });
  });

  app.get('/api/analytics/data-lineage/:metricId', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { metricId } = req.params;
    const scoped = getScopedData(req.user!);
    const metric = computeDynamicMetrics(scoped.evidence).find(m => m.metric_id === metricId);
    if (!metric) return res.status(404).json({ detail: 'Metric not found.' });
    const related = scoped.evidence.filter(e => e.metric_id === metricId);
    return res.json({
      metric_id: metricId,
      metric_name: metric.name,
      sub_criterion: metric.sub_criterion,
      sources: related.map(ev => {
        const parentDoc = scoped.targetDocs.find(d => d.id === ev.document_id);
        return {
          document_id: ev.document_id,
          document: parentDoc?.original_name || 'Unknown',
          page: ev.page_number,
          snippet: ev.evidence_text,
          hash: parentDoc?.file_hash || 'Unavailable',
          verified_by: parentDoc?.hod_validated_by || 'Pending HOD Validation'
        };
      }),
      verification_status: metric.status,
      audit_trail: related.map(ev => ({
        action: `Evidence ${ev.evidence_status}`,
        timestamp: new Date().toISOString(),
        status: ev.verification_notes || 'Pending review'
      }))
    });
  });

  app.get('/api/analytics/shap-explanation/:subCriterion', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { subCriterion } = req.params;
    const docId = req.query.document_id ? Number(req.query.document_id) : undefined;
    const scoped = getScopedData(req.user!, docId);
    if (scoped.forbiddenDoc) return res.status(403).json({ detail: 'Access denied.' });

    const scFilter = subCriterion && subCriterion.toLowerCase() !== 'all' && subCriterion.toLowerCase() !== 'summary'
      ? subCriterion
      : null;

    const SHAP_BENCHMARK_BASELINE = 50.0;
    if (!scFilter) {
      const subs = ['1.1', '1.2', '1.3', '1.4', '2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7'];
      const out: Record<string, any> = {};
      for (const sc of subs) {
        const ev = scoped.evidence.filter(e => e.sub_criterion === sc);
        const cf = scoped.conflicts.filter(c => c.sub_criterion === sc);
        const f = resolveDocFactors(ev.length > 0 ? scoped.targetDocs : [], ev, cf);
        out[sc] = computeExactShapley(f, SHAP_BENCHMARK_BASELINE, sc);
      }
      return res.json(out);
    }

    const ev = scoped.evidence.filter(e => e.sub_criterion === scFilter);
    const cf = scoped.conflicts.filter(c => c.sub_criterion === scFilter);
    const f = resolveDocFactors(ev.length > 0 ? scoped.targetDocs : [], ev, cf);
    return res.json(computeExactShapley(f, SHAP_BENCHMARK_BASELINE, scFilter));
  });

  app.get(['/api/analytics/audit-trail', '/api/audit-logs'], authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    if (req.user!.role === 'Administrator' || req.user!.role === 'Principal') {
      return res.json(db.auditLogs);
    }
    return res.json(db.auditLogs.filter(l => Number(l.user_id) === Number(req.user!.id)));
  });

  // =========================================================================
  // INBOX, NOTIFICATIONS, ADMIN & SEARCH (Strictly Authenticated & Scoped)
  // =========================================================================

  app.get('/api/inbox', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const msgs = db.inbox.filter(m =>
      req.user!.role === 'Administrator' ||
      m.recipient_user_id === req.user!.id ||
      m.recipient_email === req.user!.email ||
      m.recipient_role === req.user!.role ||
      m.recipient_role === 'All' ||
      m.sender_user_id === req.user!.id
    );
    return res.json(msgs);
  });

  app.patch('/api/inbox/:id/read', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const msg = db.inbox.find(m => m.id === Number(req.params.id));
    if (!msg) return res.status(404).json({ detail: 'Message not found' });
    msg.is_read = true;
    db.persist();
    return res.json({ message: 'Message marked as read', item: msg });
  });

  app.post('/api/inbox/send', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const newMsg: InboxMessage = {
      id: db.nextId('inbox'),
      sender_name: req.user!.full_name,
      sender_user_id: req.user!.id,
      recipient_role: sanitizePlainText(req.body?.recipient_role, 40) || 'HOD',
      category: 'Direct',
      subject: sanitizePlainText(req.body?.subject, 160) || 'Curricular Evidence Note',
      body: sanitizePlainText(req.body?.body, 2000),
      is_read: false,
      created_at: new Date().toISOString()
    };
    db.inbox.unshift(newMsg);
    db.persist();
    return res.status(201).json({ message: 'Message sent.', item: newMsg });
  });

  app.get('/api/notifications', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const userRole = req.user!.role;
    const authorizedDocs = getAuthorizedDocs(req.user!);
    const unreadInbox = db.inbox.filter(m =>
      !m.is_read &&
      (m.recipient_user_id === req.user!.id || m.recipient_role === userRole || m.recipient_role === 'All')
    );

    const actionItems: any[] = [];
    if (userRole === 'HOD' || userRole === 'Administrator') {
      for (const d of authorizedDocs.filter(doc => doc.validation_status.includes('Pending HOD'))) {
        actionItems.push({
          id: `hod-val-${d.id}`,
          doc_id: d.id,
          priority: 'URGENT',
          sub_criterion: d.sub_criterion,
          title: `HOD Review Pending: ${d.original_name}`,
          message: `Department: ${d.department || 'Unassigned'}`,
          action_url: '/documents',
          is_read: false
        });
      }
    }
    if (userRole === 'Principal' || userRole === 'Administrator') {
      for (const d of authorizedDocs.filter(doc => doc.validation_status.includes('Pending Principal'))) {
        actionItems.push({
          id: `prin-val-${d.id}`,
          doc_id: d.id,
          priority: 'HIGH',
          sub_criterion: d.sub_criterion,
          title: `Principal Approval Pending: ${d.original_name}`,
          message: `Stage 1 HOD complete.`,
          action_url: '/documents',
          is_read: false
        });
      }
    }

    return res.json({
      unread_count: unreadInbox.length + actionItems.length,
      action_required: actionItems,
      recent_activity: db.auditLogs
        .filter(l => userRole === 'Administrator' || userRole === 'Principal' || l.user_id === req.user!.id)
        .slice(0, 5)
        .map(l => ({ id: `act-${l.id}`, title: l.action, description: l.details, timestamp: l.timestamp })),
      system_alerts: [],
      login_popup: null
    });
  });

  app.post('/api/notifications/mark-read', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    for (const m of db.inbox) {
      if (m.recipient_user_id === req.user!.id || m.recipient_role === req.user!.role || m.recipient_role === 'All') {
        m.is_read = true;
      }
    }
    db.persist();
    return res.json({ message: 'Notifications marked as read.' });
  });

  app.get('/api/admin/pending-validations', authMiddleware, requireRole('Administrator', 'Principal'), (_req: AuthenticatedRequest, res: Response) => {
    return res.json(
      db.documents.filter(d => d.validation_status.includes('Pending')).map(d => ({
        id: d.id,
        filename: d.filename,
        original_name: d.original_name,
        sub_criterion: d.sub_criterion,
        validation_status: d.validation_status,
        department: d.department || 'Unassigned',
        target_role: d.validation_status.includes('Principal') ? 'Principal' : 'HOD',
        target_label: d.validation_status.includes('Principal') ? 'Principal' : `HOD (${d.department || 'Dept'})`,
        page_count: d.page_count,
        ocr_quality_score: d.ocr_quality_score,
        upload_date: d.upload_date
      }))
    );
  });

  app.post('/api/admin/remind-validation', authMiddleware, requireRole('Administrator'), (req: AuthenticatedRequest, res: Response) => {
    const doc = db.documents.find(d => d.id === Number(req.body?.document_id));
    if (!doc) return res.status(404).json({ detail: 'Document not found' });
    const actualRole = doc.validation_status.includes('Principal') ? 'Principal' : 'HOD';
    const note = sanitizePlainText(req.body?.note, 500) || `Document "${doc.original_name}" awaits ${actualRole} validation.`;
    const reminderMsg: InboxMessage = {
      id: db.nextId('inbox'),
      sender_name: req.user!.full_name,
      sender_user_id: req.user!.id,
      recipient_role: actualRole,
      category: 'Alert',
      subject: `Validation Reminder: ${doc.original_name}`,
      body: note,
      target_type: 'Document',
      target_id: String(doc.id),
      is_read: false,
      created_at: new Date().toISOString()
    };
    db.inbox.unshift(reminderMsg);
    db.persist();
    return res.json({ success: true, message: `Reminder dispatched to ${actualRole}.`, reminder: reminderMsg });
  });

  app.get('/api/search/global', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const q = String(req.query.q || '').toLowerCase().trim();
    if (!q) return res.json({ results: { documents: [], metrics: [], gaps: [] } });
    const scoped = getScopedData(req.user!);
    return res.json({
      query: q,
      results: {
        documents: scoped.targetDocs
          .filter(d => (d.original_name || d.filename).toLowerCase().includes(q) || d.sub_criterion.includes(q))
          .map(d => ({ id: d.id, title: d.original_name, sub_criterion: d.sub_criterion, status: d.validation_status })),
        metrics: computeDynamicMetrics(scoped.evidence)
          .filter(m => m.name.toLowerCase().includes(q) || m.metric_id.toLowerCase().includes(q))
          .map(m => ({ id: m.id, metric_id: m.metric_id, name: m.name, status: m.status })),
        gaps: scoped.gaps
          .filter(g => g.title.toLowerCase().includes(q) || (g.metric_id || '').toLowerCase().includes(q))
          .map(g => ({ id: g.id, title: g.title, sub_criterion: g.sub_criterion, severity: g.severity }))
      }
    });
  });

  app.get('/api/admin/config', authMiddleware, requireRole('Administrator'), (_req: AuthenticatedRequest, res: Response) => {
    return res.json(db.systemConfig);
  });

  app.patch('/api/admin/config', authMiddleware, requireRole('Administrator'), (req: AuthenticatedRequest, res: Response) => {
    if (req.body?.ocr) db.systemConfig.ocr = { ...db.systemConfig.ocr, ...req.body.ocr };
    if (req.body?.scoring) db.systemConfig.scoring = { ...db.systemConfig.scoring, ...req.body.scoring };
    if (req.body?.auth) db.systemConfig.auth = { ...db.systemConfig.auth, ...req.body.auth };
    db.persist();
    return res.json({ message: 'System configuration updated.', config: db.systemConfig });
  });

  app.post('/api/admin/reindex-rag', authMiddleware, requireRole('Administrator'), (_req: AuthenticatedRequest, res: Response) => {
    let totalChunks = 0;
    for (const d of db.documents) {
      const c = reindexDocInFaiss(d);
      if (c > 0) d.chunk_count = c;
      totalChunks += c;
    }
    db.persist();
    return res.json({ message: `FAISS vector indexes rebuilt across ${db.documents.length} document(s) (${totalChunks} chunks).`, total_chunks: totalChunks });
  });

  app.post('/api/admin/clear-cache', authMiddleware, requireRole('Administrator'), (_req: AuthenticatedRequest, res: Response) => {
    return res.json({ message: 'No volatile response cache active; SQLite persistence synchronized.' });
  });

  app.post(['/api/admin/certify-100-percent', '/api/compliance/certify-100', '/api/admin/reverify-grounding'], authMiddleware, requireRole('Administrator'), (_req: AuthenticatedRequest, res: Response) => {
    const summary = db.calculateReadinessSummary();
    db.persist();
    return res.json({
      success: true,
      message: 'Portfolio readiness recalculated strictly from verified source evidence.',
      summary,
      evidence_verified: db.evidence.filter(e => e.evidence_status === 'VERIFIED').length,
      gaps_detected: db.gaps.length,
      documents_evaluated: db.documents.length
    });
  });

  // =========================================================================
  // REPORTS (Strictly Authorized & Document-Specific PDF / CSV / JSON)
  // =========================================================================

  const resolveAuthorizedReportDoc = (req: AuthenticatedRequest): { doc?: DocumentRecord; forbidden?: boolean } => {
    const rawId = req.params.id || req.query.document_id;
    const subCrit = req.query.sub_criterion as string | undefined;
    const authorized = getAuthorizedDocs(req.user!);

    if (rawId !== undefined && rawId !== '') {
      const docId = Number(rawId);
      const found = db.documents.find(d => d.id === docId);
      if (!found) return { doc: undefined };
      if (!canAccessDocument(req.user, found)) return { forbidden: true };
      return { doc: found };
    }
    if (subCrit && subCrit !== 'All') {
      return { doc: authorized.find(d => d.sub_criterion === subCrit) || authorized[authorized.length - 1] };
    }
    return { doc: authorized[authorized.length - 1] };
  };

  const handleGetReportData = (req: AuthenticatedRequest, res: Response) => {
    try {
      const { doc, forbidden } = resolveAuthorizedReportDoc(req);
      if (forbidden) return res.status(403).json({ detail: 'Access denied: cannot view report for another user\'s document.' });
      const criterionScope = ((req.query.criterion_scope || req.query.scope) as '1' | '2' | 'ALL') || 'ALL';
      const institution = doc?.institution_name || 'Not found in the uploaded document.';
      const reportData = evaluateDocumentReport(institution, doc, undefined, criterionScope);
      return res.json(reportData);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || 'Failed to generate report data.' });
    }
  };

  const handleDownloadCsv = (req: AuthenticatedRequest, res: Response) => {
    try {
      const { doc, forbidden } = resolveAuthorizedReportDoc(req);
      if (forbidden) return res.status(403).json({ detail: 'Access denied: cannot export another user\'s report.' });
      if (!doc) return res.status(404).json({ detail: 'No authorized document found to export.' });
      const criterionScope = ((req.query.criterion_scope || req.query.scope) as '1' | '2' | 'ALL') || 'ALL';
      const csvContent = generateCsvReport(doc.institution_name || 'Not found in the uploaded document.', doc.id, criterionScope);
      const scopeTag = criterionScope === 'ALL' ? 'Criteria_1_and_2' : `Criterion_${criterionScope}`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="CampusInsight_Doc${doc.id}_${scopeTag}.csv"`);
      return res.send(csvContent);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || 'Failed to generate CSV report.' });
    }
  };

  const handleDownloadPdf = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { doc, forbidden } = resolveAuthorizedReportDoc(req);
      if (forbidden) return res.status(403).json({ detail: 'Access denied: cannot export another user\'s report.' });
      if (!doc) return res.status(404).json({ detail: 'No authorized document found to export.' });
      const criterionScope = ((req.query.criterion_scope || req.query.scope) as '1' | '2' | 'ALL') || 'ALL';
      const pdfBuffer = await generatePdfReport(doc.institution_name || 'Not found in the uploaded document.', doc, criterionScope);
      const scopeTag = criterionScope === 'ALL' ? 'Criteria_1_and_2' : `Criterion_${criterionScope}`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="CampusInsight_Doc${doc.id}_${scopeTag}.pdf"`);
      return res.send(pdfBuffer);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || 'Failed to generate PDF report.' });
    }
  };

  app.get(['/api/reports/data', '/api/reports/data/:id'], authMiddleware, handleGetReportData);
  app.get(['/api/reports/download-csv', '/api/reports/csv', '/api/reports/download-csv/:id'], authMiddleware, handleDownloadCsv);
  app.get(['/api/reports/download-pdf', '/api/reports/pdf', '/api/reports/download-pdf/:id'], authMiddleware, handleDownloadPdf);

  // =========================================================================
  // AI COPILOT (Strictly Authenticated, Transparent When API Key Missing)
  // =========================================================================
  app.post('/api/ai/ask', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return res.status(400).json({ detail: 'Prompt is required.' });
    const scoped = getScopedData(req.user!);
    const context = scoped.targetDocs.length > 0
      ? `Authorized documents for this user: ${scoped.targetDocs.map(d => `${d.original_name} (#${d.id})`).join(', ')}. Answer strictly about NAAC framework criteria or ask the user to query via RAG for document-specific facts.`
      : 'No documents uploaded yet for this user. Do not invent institutional facts.';
    const result = await askGeminiDetailed(prompt, context);
    if (!result.usedGemini || !result.text) {
      // Honest offline FAISS RAG fallback when Gemini API key is not configured
      const allowedDocIds = scoped.targetDocs.map(d => d.id);
      let safeSources: Array<{ document_id: number; filename: string; page_number: number; snippet: string; similarity: number }> = [];
      if (allowedDocIds.length > 0) {
        try {
          const proc = spawnSync('python', [OCR_RAG_SCRIPT, '--query'], {
            input: JSON.stringify({ query: prompt, allowed_doc_ids: allowedDocIds, top_k: 4, min_score: 0.15 }),
            timeout: 15000,
            encoding: 'utf-8',
            windowsHide: true
          });
          if (proc.status === 0 && proc.stdout) {
            const out = JSON.parse(proc.stdout.trim().split('\n').pop() || '{}');
            if (out.ok && Array.isArray(out.results)) {
              safeSources = out.results
                .filter((r: any) => allowedDocIds.includes(Number(r.document_id)))
                .map((c: any) => ({
                  document_id: c.document_id,
                  filename: c.filename,
                  page_number: c.page_number,
                  snippet: neutralizePromptInjection(c.snippet),
                  similarity: c.similarity
                }));
            }
          }
        } catch {
          // ignore local FAISS fallback error
        }
      }

      if (safeSources.length > 0) {
        const extractive = safeSources
          .slice(0, 3)
          .map(s => `• [${s.filename}, Page ${s.page_number}]: "${s.snippet}"`)
          .join('\n');
        return res.json({
          answer: `Grounded passages retrieved offline via FAISS:\n\n${extractive}\n\n(Note: Live Gemini LLM synthesis unavailable — ${result.reason || 'GEMINI_API_KEY_NOT_CONFIGURED'}. Showing exact verified passages only.)`,
          sources: safeSources,
          used_gemini: false,
          grounded_only: true,
          llm_status: result.reason || 'GEMINI_API_KEY_NOT_CONFIGURED'
        });
      }

      return res.json({
        answer: scoped.targetDocs.length === 0
          ? 'Not found in the uploaded document. Please upload an institutional PDF first to query evidence.'
          : `No matching passages found in your authorized document(s) for "${prompt}". (Offline FAISS mode; live Gemini unavailable: ${result.reason || 'GEMINI_API_KEY_NOT_CONFIGURED'}).`,
        sources: [],
        used_gemini: false,
        grounded_only: true,
        llm_status: result.reason || 'GEMINI_API_KEY_NOT_CONFIGURED'
      });
    }
    return res.json({ answer: result.text, used_gemini: true });
  });

  // =========================================================================
  // VITE MIDDLEWARE (DEV) & STATIC SERVING (PROD)
  // =========================================================================
  const isBundledServer = typeof __filename === 'string' && path.basename(__filename).endsWith('.cjs');
  const serveStaticDist = process.env.NODE_ENV === 'production' || (isBundledServer && fs.existsSync(path.join(process.cwd(), 'dist', 'index.html')));

  if (!serveStaticDist) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
    app.use('*', async (req, res, next) => {
      try {
        const url = req.originalUrl;
        let template = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e: any) {
        if (vite && (vite as any).ssrFixStacktrace) (vite as any).ssrFixStacktrace(e);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(` CampusInsight AI — Hardened Server Active             `);
    console.log(` Web & API Server running at http://localhost:${PORT}  `);
    console.log(` Persistence: SQLite (data/campusinsight.sqlite)       `);
    console.log(` Security: Strict JWT + RBAC + Email + Grounded RAG    `);
    console.log(`=======================================================`);
  });
}

startServer();
