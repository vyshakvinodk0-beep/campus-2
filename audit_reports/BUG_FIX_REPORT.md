# CampusInsight AI — Bug & Defect Analysis Report

**Audit Date:** 2026-12-12  
**Modification Policy:** Per explicit instruction (*"dont change anything just do following or check"*), **zero application source files were modified**. All findings below include exact root causes (`file:line`) and recommended minimal fixes for implementation once approved.

---

## Summary by Severity

| Severity | Count | Status |
|---|---|---|
| **Critical** | 7 | Identified (Unfixed per read-only constraint) |
| **High** | 9 | Identified (Unfixed per read-only constraint) |
| **Medium** | 8 | Identified (Unfixed per read-only constraint) |
| **Low** | 4 | Identified (Unfixed per read-only constraint) |
| **Total** | **28** | **0 Resolved (Read-Only Audit)** |

---

## 1. Critical Bugs

| Bug ID | Component & Location | Root Cause | Impact | Recommended Minimal Fix |
|---|---|---|---|---|
| **BUG-01** | `server/reports.ts:2713-2714`, `4439` | Duplicate arrow-function header declaration (`const buildGenericSubFindings = ...` appears twice consecutively without a function body on line `2713`). | Breaks `npm test`, `npm run lint` (`tsc --noEmit`), and `npx tsx server.ts` (`TransformError`). Dev server cannot start from `HEAD`. | Delete duplicate line `2713` (`EvaluatedMetric[]` signature) and verify `tsc --noEmit` exits `0`. |
| **BUG-02** | `src/pages/Dashboard.jsx:358-359` | Duplicate `: '...'}` ternary fallback branch left on line `359` after Criterion 2 copy-edit. | Breaks `tsc --noEmit` (`error TS1381`) and Vite frontend build from `HEAD` source. | Remove obsolete line `358` so ternary has single final else expression. |
| **BUG-03** | `src/pages/EvidenceMatrixPage.jsx:496-497` | Two adjacent sibling `<div>` elements placed inside `{loadingMissing ? (...) : (...)}` without a React Fragment wrapper. | Breaks `tsc --noEmit` (`error TS2657`) and frontend compilation from `HEAD` source. | Remove redundant line `496`. |
| **BUG-04** | `server/auth.ts:24-36` | `authMiddleware` catches missing/invalid JWTs and silently sets `req.user = db.users[0]` (`Administrator` fallback) instead of returning `401`. | Complete authentication bypass on protected routes (`TC-09`); invalid/forged tokens impersonate primary user. | Return `res.status(401).json({ error: 'Authentication required' })` whenever header is missing or `verifyToken` returns `null`. |
| **BUG-05** | `server.ts:228-274` | `POST /api/auth/login` never calls `bcrypt.compareSync(password, user.hashed_password)`, overwrites stored hashes (`line 268`), and auto-provisions `Administrator` if email contains `'admin'` (`line 238`). | Any attacker can log in as any user with a wrong password or mint an `Administrator` JWT via `attacker_admin@evil.test` (`TC-02`, `TC-03`). | Require existing user + valid `bcrypt.compareSync`; reject unknown accounts with `401`; remove email substring role inference. |
| **BUG-06** | `server.ts:306-354`, `367-425` | `verify-otp` accepts hardcoded `'123456'` unconditionally (`line 329`) without checking `db.otpStore` or `expiresAt`; `google-oauth` decodes unverified JSON/email and honors client `req.body.role` (`Administrator`). | Universal 2FA & OAuth privilege escalation (`TC-04`, `TC-06`). | Remove hardcoded `'123456'` shortcut; verify OTP against `db.otpStore` + TTL; verify Google ID token signature with `google-auth-library` and ignore client-supplied `role`. |
| **BUG-07** | `server.ts` (`/api/users*`, `/api/admin/*`, `/api/documents/:id/validate-*`, `/api/documents/:id`) | Endpoints lack `authMiddleware` and `requireRole(...)` middleware checks. | Unauthenticated callers can dump all users & admin config (`TC-07`); a `Faculty` token can execute Principal ratification (`TC-08`) and modify scores. | Attach `authMiddleware` to all mutating/privileged routes and enforce strict role checks (`Principal`, `HOD`, `Administrator`). |

---

## 2. High-Severity Bugs

| Bug ID | Component & Location | Root Cause | Impact | Recommended Minimal Fix |
|---|---|---|---|---|
| **BUG-08** | `server/pdfEngine.ts:3, 306-308, 375-386` | Uses `pdf-parse` only; sets `needsOcr` flag when `wordCount < 15` but never invokes Tesseract/PyMuPDF OCR; corrupted PDFs return synthetic institutional placeholder text. | Scanned image-only PDFs extract empty text (`ocrP=0`, `0/0` verified, `TC-13`). | Invoke a real PyMuPDF + Tesseract/EasyOCR worker when `wordCount < 15`, and return explicit error status on unreadable files instead of synthetic fallback text. |
| **BUG-09** | `server.ts` Upload Pipeline (`pdfEngine.ts` + `agenticPipeline.ts`) | AES-256 password-protected PDF (`TC-17`) hits `pdf-parse` catch fallback and extracts raw `%PDF-1.7` object header bytes, marking document `Processed` & `GENUINE_INSTITUTIONAL`. | Encrypted/unreadable PDFs appear successfully processed in dashboard/database. | Detect password/encryption exceptions explicitly and mark status `FAILED_ENCRYPTED` (or return `HTTP 422`). |
| **BUG-10** | `server.ts:49, 807` | Multer lacks `fileFilter` (accepting `.html`, etc. — `TC-22`), and `file_hash` uses `'sha256-' + Date.now()`. | Arbitrary non-PDF files enter pipeline (`TC-22`), duplicate uploads never detected (`TC-23`), creating 45+ duplicate PDFs in `uploads/`. | Add extension/magic-byte validation (`application/pdf` / `%PDF-`) and compute real `crypto.createHash('sha256').update(buffer).digest('hex')` with uniqueness lookup. |
| **BUG-11** | `server.ts:135-191` | `/uploads/:filename` falls back to `anyPdf` (`line 180`) when the requested file does not exist. | Requesting `/uploads/nonexistent_xyz.pdf` returns `200 OK` with an unrelated SSR PDF (`TC-10`). | Remove `anyPdf` fuzzy fallback; normalize path against `path.resolve(uploadsDir)` and return `404` on missing files. |
| **BUG-12** | `server/agenticPipeline.ts` & `server.ts` | Claimed FAISS (`768-dim`), LangGraph cyclic loop, and Gemini multi-agent evaluation are not invoked during document analysis; `/api/admin/reindex-rag` returns static `'54 document chunks'`. | Documented AI RAG architecture is simulated at runtime; irrelevant RAG query `'quantum pepperoni pizza crypto'` still returns `HTTP 200` with 5 fabricated Criterion 1 chunks (`TC-26C`). | Integrate genuine vector similarity threshold filtering (`<0.65` => empty result / `"No relevant institutional evidence"`) instead of static fallback. |
| **BUG-13** | `server/reports.ts:2410-2585` | Generic/unrelated reports print `"AUDIT READY WITH GAPS"` at `10/100` (`0/20`), tick green checkmarks (`☑`) on `"Not in Document"` items, mark pre-flight gates `5/5 PASS`, set `Verification Tier = VERIFIED_BY_REVIEWER`, and leak hardcoded SIRT pages `(Page 28..42)` in CSV `Uploaded Supporting Documents`. | Unrelated invoices generate misleading "Audit Ready" / "Ratified" accreditation certificates (`pdf_UNREL_ALL_p5.png`, `sample_UNREL_ALL.csv`). | Gate verdict (`NOT AUDIT READY` when `<50` or `0` verified), uncheck missing binder items, compute Pre-Flight check status dynamically, and strip foreign SSR page references for generic uploads. |
| **BUG-14** | `server/agenticPipeline.ts` | Live upload pipeline verified `10/10` Criterion 1 metrics on `Vimal Jyothi.pdf` (`PR-02`) but marked **`0/14` Criterion 2 metrics** (`PR-03`), whereas `server/reports.ts` overlays hardcoded `VIMAL_CRITERION_2_METRICS`. | Dashboard evidence counts (`22/49`, score `59.7`) contradict PDF Report counts (`27/27`, score `76.9`) for the same file. | Implement genuine Criterion 2 extraction patterns in `agenticPipeline.ts` aligned with `reports.ts` so DB state drives reports. |
| **BUG-15** | `server/agenticPipeline.ts` & `server/evidenceRegistry.ts` | Uploading `T_contradictory.pdf` (explicit `"zero courses"` / `"nil internships"` + `25` vs `48` course mismatch across pages) produced `conflicts_count = 0` (`TC-19`). | Contradictory claims and negative evidence assertions pass without triggering Rule 8 conflict detection. | Add numeric claim extraction + cross-page mismatch rules (`25` vs `48` courses for same metric/year) and negative-quantifier guards (`zero`, `nil`, `none`). |
| **BUG-16** | `server/db.ts`, `server/reports.ts`, `server/agenticPipeline.ts` | Three conflicting readiness formulas: `0.35C+0.25M+0.20G+0.10Q+0.10K` (`db.ts`), `0.30C+0.25Q+0.20G+0.15V+0.10K` + hardcoded `83.4`/`98.0` (`reports.ts`), and `[(CrGPA/4)*70 + (Verified/Total)*30]` (Viva Guide). | Scores vary significantly between Dashboard (`83.4%`), Live Pipeline (`59.7%`), and PDF Report (`76.9%`) on the same institution. | Standardize on a single authoritative scoring formula shared by `db.ts` and `reports.ts`, eliminating hardcoded score shortcuts. |

---

## 3. Medium-Severity Bugs

| Bug ID | Component & Location | Root Cause | Impact | Recommended Minimal Fix |
|---|---|---|---|---|
| **BUG-17** | `server/db.ts:416` | Purely in-memory `DatabaseStore` arrays (`documents`, `evidence`, `gaps`, `users`, `auditLogs`) with no DB driver; `.env` `DATABASE_URL` ignored. | Restarting the Node process wipes all uploaded documents, approvals, and audit trails. | Wire PostgreSQL (`pg` or Prisma) behind existing repository methods for persistence. |
| **BUG-18** | `src/context/AuthContext.jsx` & `Sidebar.jsx` | Auto-authenticates default `Prof. Vyshak Vinod (Faculty)` on initial `/` visit (`UI-00`) and exposes `switchRole()` in production UI (`UI-13`). | Allows unauthenticated access to internal views and one-click persona switching without credentials. | Gate `/` behind explicit login when `access_token` is absent; hide `switchRole()` unless `NODE_ENV === 'development'`. |
| **BUG-19** | `src/pages/Dashboard.jsx` & `server.ts` | Fresh startup Dashboard (`ui_UI-01.png`) renders `83.4%` and `1.1–1.4 Completed` badges even when `FULLY VALIDATED = 0`, and Seed Doc #1 labels `Vimal Jyothi.pdf` as `88 pages` (`ui_UI-07.png`) though `uploads/Vimal Jyothi.pdf` is `105 pages`. | Misleads coordinators before uploading or validating documents. | Derive card completion counts strictly from current DB validated status (`0/4` when unvalidated) and match seed page count to physical file (`105`). |
| **BUG-20** | `server.ts:1403-1420, 1490-1527` | Hardcoded responses returned for `/api/metrics/missing-evidence` (`1.2.2`, `1.4.2`, `1.3.3`) and `/api/analytics/trust-center` (`99.4%`, `12/12 PASSED`). | Missing evidence scanner (`ui_UI-03.png`) and Trust Center (`ui_UI-08.png`) stay static regardless of uploads or deleted files. | Compute both responses dynamically from `db.gaps` and `QualityGate` outcomes of active documents. |
| **BUG-21** | `server/analytics_engine.py` & `server.ts:1530-1734` | SHAP values come from static `SHAP_KNOWLEDGE_BASE` profiles rather than 32-subset exact Shapley calculation over live evidence factors `C, M, G, Q, K`. | Explanations in Gap Analysis & SHAP (`ui_UI-06.png`: `86.0%`) never update when new documents are uploaded or approved. | Compute exact Shapley attribution over the 5 live readiness factors per document or portfolio. |
| **BUG-22** | `server.ts` CORS & XSS headers (`TC-25C`) | `app.use(cors())` allows wildcard `Access-Control-Allow-Origin: *`, and `/api/inbox/send` stores unsanitized HTML (`<script>`) without Auth. | Enables cross-origin data exposure and potential stored HTML/script payloads if rendered unsafely. | Restrict CORS `origin` to configured frontend host and sanitize/authenticate `/api/inbox/send`. |
| **BUG-23** | `server/gemini.ts:704-742` | Returns a hardcoded canned string when `GEMINI_API_KEY` is missing or throws, with no HTTP status differentiation, timeout (`AbortController`), or 429 retry logic. | Masks AI unavailability as `"CampusInsight AI Engine analysis complete..."`. | Surface `gemini_used: false` cleanly with explicit status reason and configure timeout + bounded exponential backoff. |
| **BUG-24** | `server.ts` / `server/evidenceRegistry.ts` | Synchronous `spawnSync('python', ...)` per pipeline evaluation & per SHAP fetch adds ~`288 ms` (`api_avg_latency_ms`) to `6–20 s` overhead on Windows process startup. | Slows `/api/analytics/shap-explanation/all` (`288.63 ms`) and document uploads (`6.9–20.9 s` even for 1–10 page digital PDFs). | Batch IPC calls cleanly (already supported in `--build-pipeline`) or run Python checks in-process / persistent worker. |

---

## 4. Low-Severity Bugs & UI/Copy Polishing

| Bug ID | Component & Location | Root Cause | Impact | Recommended Minimal Fix |
|---|---|---|---|---|
| **BUG-25** | `server/reports.ts` (`pdf_VJEC_ALL_p4.png`) | VJEC Page 4 Sub-criterion card titles state `2.1 (35 Marks)` and `2.4 (75 Marks)` while Page 1 KPI breakdown and metric sums equal `40 Marks` and `80 Marks`. | Minor internal arithmetic label mismatch inside the 5-page VJEC PDF (`p1` vs `p4`). | Update sub-criterion header mark totals (`35 -> 40`, `75 -> 80`) to match summed metric weights. |
| **BUG-26** | `src/components/Sidebar.jsx` & `TrustCenterPage.jsx` | Navbar subtitle says `Criterion 1 — NAAC Curricular Aspects Intelligence` and Trust Center Check #3 says `Criteria 2-7 pages isolated`, contradicting the Criteria 1 & 2 (`450 Marks`) hero & sidebar sections (`ui_UI-01.png`, `ui_UI-08.png`). | Stale copy from pre-Criterion 2 UI expansion. | Update navbar badge/Check #3 wording to reflect active `Criteria 1 & 2 (450 Marks)` scope. |
| **BUG-27** | `src/pages/DocumentsPage.jsx` (`ui_UI-02.png`) | Upload box advertises `.docx`, `.png/.jpg`, `Selective OCR`, `FAISS Index`, and `6-Agent AI`. | Overstates supported file formats and pipeline features relative to implemented code. | Align supported formats strictly to implemented extractors (`PDF`) or implement missing handlers. |
| **BUG-28** | `server/reports.ts:2713` + `server/pdfEngine.ts` (`T_prompt_injection.pdf`) | No strict prompt-injection delimiter wrapper around extracted text snippets, and `test_audit.ts` debug script sits in project root (`TC-20` upload still marked `GENUINE_INSTITUTIONAL`). | Prompt-injection strings in PDFs are stored verbatim without sanitization; clutter in root directory. | Escape/wrap untrusted document snippets before passing to LLMs (`gemini.ts`), and move/remove `test_audit.ts` from root. |
