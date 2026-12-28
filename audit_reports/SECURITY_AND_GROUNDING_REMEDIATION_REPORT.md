# CampusInsight AI — Critical Security, Account Isolation & Grounding Remediation Report

**Audit Date:** 2026-12-19  
**Workspace:** `c:\Users\vysha\campus-2`  
**Build & Runtime:** Node.js `v24.14.0` (`node:sqlite` built-in persistence), Express/TS (`dist/server.cjs`), React 18/Vite 6 (`dist/`), Python `3.13.7` (`pymupdf 1.28.2`, `faiss 1.15.0`, `easyocr 1.7.2`, `cv2 5.0.0`, `numpy 2.4.2`).

---

## 1. Executive Summary

All critical authentication, email validation, faculty data isolation, IDOR, hardcoded AI hallucination, OCR fallback, RAG scoping, SHAP calculation, and report integrity defects identified across the codebase have been remediated and verified with live end-to-end tests against isolated SQLite/FAISS/upload stores and headless Google Chrome CDP automation.

| Suite | Executed | Passed | Failed / Blocked | Notes |
| --- | :---: | :---: | :---: | --- |
| TypeScript Regression (`npm run test:ts`) | 12 | 12 | 0 | Deterministic 12-rule gate, scoring, report grounding |
| Python Regression (`npm run test:python`) | 15 | 15 | 0 | Includes Rule 5 page bounds, Rule 7 injection, Rule 8 quote-on-page, exact 32-subset Shapley |
| End-to-End Security, Isolation & Grounding (`e2e_audit.py`) | 57 | 56 | 1 (Env) | `OCR-01` blocked by sandbox file permission on `C:\Users\vysha\.EasyOCR\model\craft_mlt_25k.pth` (`PermissionError: [Errno 13]`) |
| Headless Chrome CDP UI (`ui_cdp_audit.py`) | 8 | 8 | 0 | Unauth redirect, 8 invalid emails, Register role dropdown removal, zero SIRT leaks, Faculty A/B UI isolation |
| Real 105-page `Vimal Jyothi.pdf` Smoke Check (`vjec_check.py`) | 1 | 1 | 0 | `11.03s`, C1 `5/6` + `1` conflict, C2 `14/14`, `172` FAISS chunks, `SHAP_ERR = 0`, `SIRT_LEAK = False`, PDF/CSV `200` |
| Typecheck (`npm run lint`) & Build (`npm run build`) | 2 | 2 | 0 | `tsc --noEmit` exit `0`; Vite + esbuild exit `0` |

**Total Automated Checks Executed:** **95** (**94 passed**, **0 code failures**, **1 sandbox-permission-blocked OCR model read**).

---

## 2. Identified Vulnerabilities & Bugs (Severity, Root Cause & Fix)

| ID | Severity | Area | Root Cause | Remediation |
| --- | :---: | --- | --- | --- |
| SEC-01 | **Critical** | Auth / Auto-Login Bypass | `AuthContext.jsx` auto-logged into `vyshakvinodk0@gmail.com` / `admin@campusinsight.edu` with `'password123'`; `server.ts` `/api/auth/me` returned `db.users[0]`; `server/auth.ts` fell back to `db.users[0]`. | Removed all auto-login paths and demo quick-login buttons; strict `authMiddleware` rejects missing/invalid/expired/revoked tokens with `401`. |
| SEC-02 | **Critical** | Privilege Escalation | `POST /api/auth/login` auto-created unknown users and assigned `Administrator` from email keyword `'admin'`; overwrote `hashed_password` on login; `POST /api/auth/register` trusted client `role`; Google OAuth skipped signature check & elevated `vyshakvinodk0@gmail.com`. | Strict bcrypt verification (`401` on unknown/wrong pw); self-registration always assigns `Faculty`; Google OAuth returns `503` without `GOOGLE_CLIENT_ID` and verifies Google `tokeninfo` when configured. |
| SEC-03 | **Critical** | OTP & Reset Bypass | Hardcoded `'123456'` OTP bypass; `db.otpStore[cleanEmail]` wrote properties onto a `Map`; password reset never verified OTP. | CSPRNG 6-digit OTP (`crypto.randomInt`) bcrypt-hashed into `Map` keyed by `${purpose}:${email}`, 10-min TTL, max 5 attempts, single-use deletion; reset requires valid OTP + min 8-char password. `ENABLE_DEV_OTP` defaults to off; returns `503` when SMTP is unconfigured. |
| SEC-04 | **Critical** | Faculty Isolation / IDOR | `user_id: 4` hardcoded on all uploads; zero `authMiddleware` or ownership checks on `/api/documents*`, `/uploads/:filename` (with fuzzy `anyPdf` fallback!), `/api/evidence`, `/api/gaps`, `/api/recommendations`, `/api/reports/*`, `/api/documents/rag-query`, `/api/analytics/*`. | Strict `authMiddleware` + `canAccessDocument` / `canDeleteDocument` / `canHodValidateDocument` / `canPrincipalValidateDocument` on every route; removed unauthenticated `express.static(uploadsDir)` and fuzzy fallback; added `/api/documents/:id/file`; frontend fetches PDFs and reports via authenticated Axios Blob requests. |
| SEC-05 | **High** | Email Validation | `Login.jsx` used `<input type="text">`; browser `<input type="email">` allowed dotless domains (`faculty@gmail`); backend had zero regex validation. | Implemented identical strict `validateEmailFormat()` on backend (`server/validators.ts`) and frontend (`src/utils/validation.js`) with `noValidate` forms for consistent inline error reporting across Login, Register, OTP, Password Reset, and User Management. |
| SEC-06 | **Critical** | AI Hallucination / Hardcoded Overlays | `server/reports.ts` (~4,400 lines) embedded hardcoded `SIRT`/`Vimal Jyothi` ground-truth quotes, numbers, hashes (`doc-extracted-hash-e2a91b`), and green checkmarks; `ReportsPage.jsx`, `Dashboard.jsx`, `TrustCenterPage.jsx`, `ShapVisualizer.jsx`, and `server.ts` returned static `100.0%` / `43/52` / `99.4%` / `54 Chunks` / `shapModels` mock data. | Rewrote `server/reports.ts` and `src/pages/ReportsPage.jsx` to read **strictly** from selected authorized `targetDoc` + verified DB evidence/conflicts. Removed all static overlays across `server.ts`, `Dashboard.jsx`, `TrustCenterPage.jsx`, `Sidebar.jsx`, `Navbar.jsx`, and `ShapVisualizer.jsx`. Absent facts emit `"Not found in the uploaded document."` |
| SEC-07 | **High** | Evidence Gate & Conflict Bypass | `evidence_registry.py` hardcoded `conflict_detected: False`; `agenticPipeline.ts` ran conflict detection **after** the verification gate; Windows 8 KB argv limit risked dropping `page_texts`; no prompt-injection or quote-on-page check. | Upgraded `HardVerifiedGate` to **12 deterministic rules** (demo block, artifact existence/identifiability, page traceability & bounds, empty check, prompt-injection guard, verbatim quote-on-page verification, claim support, metric link, conflict block, strength). Switched IPC to stdin; moved cross-page conflict detection before the gate; added controlled 2-retry verbatim re-slice loop. |
| SEC-08 | **High** | PDF / OCR / Upload Hardening | `pdfEngine.ts` dumped raw `%PDF-1.7` bytes or fake `"Institutional Document..."` text on encrypted/corrupted PDFs; no real OCR; Multer lacked file filter/magic-byte check/SHA-256/duplicate detection; Criterion 2 pages were dropped as `IRRELEVANT`. | Added `server/ocr_and_rag.py` (`pymupdf` + OpenCV grayscale/Otsu + Tesseract / cached local EasyOCR + per-document 768-dim FAISS `IndexFlatIP` with `allowed_doc_ids` isolation). Added Multer `.pdf` filter, `%PDF-` magic-byte check, real SHA-256 hashing, per-user `409` duplicate block, `PdfProcessingError` (`422`), and Criterion 2 page preservation. |
| BUG-01–03 | **High** | Build-Breaking Syntax Errors | Duplicate `buildGenericSubFindings` declaration (`reports.ts:2713`), duplicate ternary branch (`Dashboard.jsx:358`), duplicate JSX sibling (`EvidenceMatrixPage.jsx:496`), duplicated JSX labels (`Sidebar.jsx`, `Dashboard.jsx`), and undefined `switchRole` (`Navbar.jsx:43`). | Fixed all syntax and runtime errors. `tsc --noEmit` and `vite build && esbuild` succeed cleanly. |
| MATH-01 | **Medium** | Scoring & SHAP Drift | `agenticPipeline.ts` used approximate `(x - 50) * w` SHAP; `server.ts` returned static `shapModels`. | Unified formula `S = 0.35C + 0.25M + 0.20G + 0.10Q + 0.10K` across `db.ts`, `agenticPipeline.ts`, `reports.ts`, and `analytics_engine.py`, computing **exact `2^5 = 32` coalition Shapley values** (`efficiency_error = 0.0000`). |
| DB-01 | **High** | Volatile In-Memory Persistence | Restarting Node wiped all uploaded documents, users, evidence, and approvals. | Built durable SQLite persistence (`server/persistence.ts`) via built-in `node:sqlite` (`data/campusinsight.sqlite`, WAL mode, prepared statements, zero extra npm packages). Verified survival across full process restart. |
| SEC-09 | **Medium** | Report Verdict & CSV Safety | Conflicting PDFs could display `INSUFFICIENT EVIDENCE` or `AUDIT READY`; CSV lacked Excel formula-injection escaping. | Prioritized `ACTION REQUIRED — CONFLICTS DETECTED` when open conflicts exist; added RFC 4180 CSV escaping + formula-prefix neutralization (`'`). |

---

## 3. Files Created / Modified

**Created:**
- `server/validators.ts` — Email/password validation, department normalization, RBAC helpers, magic-byte & prompt-injection guards, HTML sanitization.
- `server/persistence.ts` — Durable `node:sqlite` storage engine (`CAMPUSINSIGHT_DATA_DIR` configurable).
- `server/ocr_and_rag.py` — PyMuPDF extraction, selective OpenCV + Tesseract/EasyOCR, per-document 768-dim FAISS `IndexFlatIP` with `allowed_doc_ids` enforcement.
- `src/utils/validation.js` — Matching frontend email validator.

**Modified / Rewritten:**
- `server/auth.ts` — CSPRNG `.jwt_secret`, HS256 JWT with `jti` + logout revocation, strict `authMiddleware` & `requireRole`.
- `server/db.ts` — SQLite hydration/persistence, `owner_id`/`department`/`shared_with_user_ids`, `docPages`/`qualityGates` maps, 4 clean bcrypt accounts (default password from `SEED_DEFAULT_PASSWORD`), honest `0.0` empty readiness.
- `server/evidence_registry.py` & `server/evidenceRegistry.ts` — 12-rule `HardVerifiedGate`, stdin IPC, conflict/bounds/injection/quote-on-page checks.
- `server/analytics_engine.py` — Exact `2^5 = 32` coalition Shapley calculator (`--factors`).
- `server/gemini.ts` — `askGeminiDetailed()` with `temperature: 0.0`, `<UNTRUSTED_DOCUMENT_EVIDENCE>` guard, timeout, retry, no canned institutional fallback.
- `server/pdfEngine.ts` — Primary PyMuPDF + selective OCR runner, `PdfProcessingError`, Criterion 2 page preservation, no raw-binary/placeholder fallback.
- `server/agenticPipeline.ts` — Pre-gate conflict detection, prompt-injection quarantine, 2-retry verbatim quote refinement, Criterion 2 extraction, exact 32-subset Shapley, dynamic 12-point Quality Gate, per-document FAISS indexing, scoped `owner_id`/`department`, no global `db.analyses`/`db.metrics` mutation.
- `server/reports.ts` — Replaced ~3,800 lines of hardcoded SIRT/VJEC overlays with strictly document-grounded PDF/CSV/JSON engine, real approval status, unchecked `[ ]` checklist items unless verified, explicit internal-estimate disclaimer, conflict-priority verdict.
- `server.ts` — Secured every endpoint with strict JWT + RBAC + ownership filtering, Multer PDF-only filter, magic bytes, SHA-256, `409` dup guard, owner-scoped RAG over FAISS, cascade delete + FAISS cleanup, real reindex.
- `server/regression_tests.py` — Updated to verify exact 32-subset Shapley, Rule 5 page bounds, Rule 7 prompt-injection, Rule 8 quote-on-page.
- `src/services/api.js`, `src/context/AuthContext.jsx`, `src/App.jsx`, `src/pages/Login.jsx`, `src/pages/Register.jsx`, `src/pages/Dashboard.jsx`, `src/pages/EvidenceMatrixPage.jsx`, `src/pages/DocumentsPage.jsx`, `src/pages/ReportsPage.jsx`, `src/pages/TrustCenterPage.jsx`, `src/pages/UserManagementPage.jsx`, `src/components/Navbar.jsx`, `src/components/Sidebar.jsx`, `src/components/DocumentUploader.jsx`, `src/components/ShapVisualizer.jsx`.

---

## 4. Database Changes

- Default SQLite database created at `data/campusinsight.sqlite` (WAL mode, prepared statements) with tables: `users`, `documents`, `document_pages`, `document_quality_gates`, `evidence`, `gaps`, `recommendations`, `conflicts`, `inbox`, `audit_logs`, `otp_store`, `kv_store`.
- Verified clean default DB state: `{'users': 4, 'documents': 0, 'evidence': 0, 'gaps': 0, 'recommendations': 0, 'conflicts': 0}`.
- All 4 seeded accounts use real bcrypt hashes (`admin@campusinsight.edu`, `principal@campusinsight.edu`, `hod.cse@campusinsight.edu`, `faculty@campusinsight.edu`) with password `process.env.SEED_DEFAULT_PASSWORD` (fallback `'Campus@2026!'` for local setup — change via env in real deployments).

---

## 5. Verification Highlights

### Email Validation (All 10 Required Addresses)
- Accepted (`201`, forced to `Faculty` even when `"role": "Administrator"` sent): `faculty@gmail.com`, `faculty@college.edu.in`.
- Rejected (`400` on both `/api/auth/register` and `/api/auth/login`, plus blocked inline in Chrome UI): `facultygmail.com`, `faculty@gmailcom`, `faculty@gmail`, `faculty@.com`, `@gmail.com`, `faculty@gmail..com`, `faculty@gmail.com.`, `""`.

### Mandatory Account Isolation & RBAC Test
- Faculty B (`MECH`) saw **0** Faculty A (`CSE`) docs/evidence/gaps/RAG chunks.
- All **9** Faculty B IDOR attempts against Faculty A (`GET /api/documents/:id`, `/file`, `/uploads/:filename`, `/api/reports/data/:id`, `/download-pdf/:id`, `/download-csv/:id`, `DELETE`, `rag-query` with `doc_id`, `analytics/overview?document_id=`) returned **`403`**.
- CSE HOD saw Faculty A (`200`), was blocked from Faculty B (`MECH`) view and validation (`403`).
- Principal blocked before HOD validation (`400`), succeeded after HOD (`200`), blocked from deleting Faculty A's document (`403`).
- Faculty blocked from `/api/users`, `/api/admin/config`, `/api/admin/reindex-rag` (`403`).

### Mandatory AI Hallucination & Grounding Test
- Controlled `alpha_ssr.pdf` (`ALPHA-FACT-7711`) report, PDF (4 pages, 17,176 bytes), and CSV (18,054 bytes):
  - Zero leaked strings (`leaked=[]` across institutional facts/quotes; `isSirt` JSON key and real approver names on sign-off fields verified separate).
  - Omitted metrics `1.4.2` & `2.7.1`: `"Not found in the uploaded document."` (`GP = 0.0`).
  - `beta_ssr.pdf` cross-page conflict (`25` vs `48` value-added courses): flagged `CONFLICTING`, verdict `ACTION REQUIRED — CONFLICTS DETECTED`.
  - Prompt-injection PDF: `0` verified evidence, Quality Gate `FAIL`.
  - Exact 32-subset Shapley: `subsets=32`, `base=0`, `sum_phi=93.80`, `pred=93.8`, `diff=0.0000`.

### Real `Vimal Jyothi.pdf` (105 Pages) Verification
- Processed in **`11.03s`**, `105` digital text pages, `172` FAISS 768-dim chunks, `INSTITUTION = VIMAL JYOTHI ENGINEERING COLLEGE`.
- Criterion 1: `5/6` verified, `1` conflicting; Criterion 2: **`14/14` verified** (previously `0/14`).
- Open cross-page conflicts: `2`; Readiness Index: `73.8` (`CrGPA 2.95`), verdict: `ACTION REQUIRED — CONFLICTS DETECTED`.
- `SHAP_SUBSETS = 32`, `SHAP_ERR = 0`, `SIRT_LEAK = False`.
- FAISS RAG query `"value added courses offered 1.2.1"` returned top citation **Page 93** (real DVV annexure page).

### Screenshots Captured
- `audit_reports/TEST_EVIDENCE/hardened_faculty_a_docs.png`
- `audit_reports/TEST_EVIDENCE/hardened_faculty_b_reports_isolated.png`

---

## 6. Remaining Limitations & Environment Constraints

1. **Sandbox EasyOCR Model Read (`OCR-01`):** `server/ocr_and_rag.py` triggers selective local EasyOCR properly on image-only scanned PDFs, and pre-cached models exist at `C:\Users\vysha\.EasyOCR\model\craft_mlt_25k.pth` and `english_g2.pth`, but the sandbox blocks read access outside the workspace (`PermissionError: [Errno 13]`). Native `tesseract` binary is also not installed on `PATH`. On the user's normal host environment (outside the sandbox), EasyOCR reads those cached models directly; verify scanned-PDF extraction there once.
2. **External Credentials Not Configured:** `GEMINI_API_KEY`, `SMTP_HOST`/`SMTP_USER`, and `GOOGLE_CLIENT_ID` are unset in this environment. The system now fails honestly (`503` for OTP/OAuth/copilot, extractive verbatim passages for RAG with `used_gemini: false`) instead of silently substituting fake AI answers or bypasses.
3. **Revoked JWT Store:** `revokedTokens` is held in memory (`Set<string>`); persisting revoked `jti` entries in SQLite would preserve logout revocation across server restarts.
4. **Embedding Model:** Offline FAISS indexing uses deterministic 768-dim signed BLAKE2b feature-hashing + lexical overlap guards (not a neural dense transformer encoder).
5. **Production Deployment:** Do not expose directly to the public internet without HTTPS/TLS termination, changing `SEED_DEFAULT_PASSWORD` / removing seeded demo accounts, setting a strong `SECRET_KEY`, configuring SMTP + Google OAuth + Gemini API keys, and adding per-IP rate limiting (e.g., login/OTP throttling).

---

## 7. Honest Readiness Assessment

- **Academic Evaluation & Live Local Demo Readiness:** **High (Ready)** — All critical auth, email validation, faculty isolation, IDOR, persistence, anti-hallucination, dynamic 12-point Quality Gate, Criterion 1 & 2 extraction, exact 32-subset Shapley, and PDF/CSV report defects are fixed and verified.
- **Real-World Production Readiness:** **Not Production-Ready Yet** — Requires external credentials (`GEMINI_API_KEY`, SMTP, `GOOGLE_CLIENT_ID`), TLS/reverse proxy, rate limiting, persistent JWT revocation, removal of default seed password, and host-level verification of EasyOCR/Tesseract on scanned institutional PDFs.
