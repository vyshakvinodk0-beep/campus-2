# CampusInsight AI — Complete Technical & Functional Project Audit Report

**Audit Date:** 2026-12-12  
**Workspace Audited:** `c:\Users\vysha\campus-2`  
**Audit Scope:** Full-stack technical, functional, architectural, security, AI/ML, NAAC domain, performance, and deliverable audit (Read-Only Assessment: **no source files modified**).  
**Runtime Baseline Audited:**
- **Source Build (`HEAD`):** **Broken compilation / dev runtime** — `npm run lint` (`tsc --noEmit`) exits `1` with 4 syntax errors; `npm test` and `npx tsx server.ts` fail with `TransformError` at `server/reports.ts:2714`.
- **Prebuilt Production Bundle (`dist/server.cjs`, built 2026-12-07 prior to 2026-12-09 edits):** **Starts and serves APIs + built React UI cleanly** (`TC-01` cold boot `9601.7 ms`, all 12 browser UI routes render with `0` console/HTTP errors when served from `dist/`).

---

## 1. Executive Summary

**CampusInsight AI** is an Express + TypeScript + React 18 web application assisted by two standalone Python utility scripts (`server/evidence_registry.py`, `server/analytics_engine.py`) targeting **NAAC Criterion 1 (Curricular Aspects)** and recently expanded in UI/reports to **Criteria 1 & 2 (450 Marks)**.

While the prebuilt application presents a polished multi-role academic dashboard and generates clean 3–5 page A4 PDF and CSV coordinator reports (visually verified for Vimal Jyothi Engineering College and SIRT Bhopal), a deep audit reveals **severe discrepancies** between documented/researched claims and actual implementation, **critical security vulnerabilities**, **uncommitted syntax errors breaking `HEAD` compilation**, and **hardcoded shortcuts in reporting, SHAP explainability, and missing-evidence endpoints**.

### Key Audit Takeaways
1. **Uncommitted Syntax Breakage on `HEAD`:** Duplicate copy-paste edits dated `2026-12-09` broke TypeScript compilation and `tsx` runtime in `server/reports.ts:2713-2714`, `src/pages/Dashboard.jsx:358-359`, and `src/pages/EvidenceMatrixPage.jsx:496-497`.
2. **Architecture Mismatch vs Project Report:** The 49-page Project Report claims **FastAPI + PostgreSQL 15 + Docker 24 + PyMuPDF + Tesseract OCR 5.3 + FAISS 768-dim RAG + LangGraph cyclic 5-agent workflow + 32-subset exact SHAP**. In reality, the codebase runs on **Express/Node.js + volatile in-memory arrays (`server/db.ts`) + `pdf-parse` + deterministic JavaScript regex/keyword matching (`server/agenticPipeline.ts`)**, with **no runtime FAISS, LangGraph, Tesseract OCR, or PostgreSQL database**. Meanwhile, the 5-page *Master Viva Study Guide* accurately matches the Express + `pdf-parse` + `server/db.ts` architecture (as of its earlier 24-test state).
3. **Authentication & RBAC Bypassed at Multiple Layers:** Login accepts invalid passwords (`server.ts:228-274`), auto-assigns `Administrator` for emails containing `"admin"`, accepts `'123456'` globally on `/api/auth/verify-otp` (`server.ts:329`), skips JWT signature verification on Google OAuth (`server.ts:367-425`), and `authMiddleware` silently falls back to `db.users[0]` instead of returning `401` (`server/auth.ts:24-36`). Frontend `/` auto-authenticates even with empty `localStorage` (`UI-00`).
4. **Live Criterion 2 Pipeline Gap vs Hardcoded Reports:** On `Vimal Jyothi.pdf` (105 pages), `agenticPipeline.ts` verified **10/10** Criterion 1 metrics but marked **0/14** Criterion 2 metrics (`NOT_VERIFIED`). However, `server/reports.ts` overlays hardcoded arrays (`VIMAL_CRITERION_2_METRICS`, `CRITERION_1_GROUND_TRUTH`, `CRITERION_2_GROUND_TRUTH`) for VJEC and SIRT documents, producing a polished `76.9/100` VJEC report and `98.0/100` SIRT report while generic/unrelated documents still leak SIRT page citations (`Page 28`–`42`) and print green checkmarks + `"AUDIT READY WITH GAPS"` even at `10/100` (`0/20` metrics).
5. **External Credentials Missing:** `GEMINI_API_KEY`, `EMAIL_HOST`, `EMAIL_USERNAME`, `EMAIL_PASSWORD`, `GOOGLE_CLIENT_ID`, and `tesseract` binary are absent; `/api/documents/rag-query` falls back cleanly to local deterministic responses without using Gemini.

---

## 2. System Architecture & Data Flow Comparison

| Layer | Documented in 49p Project Report | Documented in 5p Viva Guide | Actual Implementation (`c:\Users\vysha\campus-2`) |
|---|---|---|---|
| **Backend Server** | Python + FastAPI + Celery | Express + TypeScript (Node.js) | Express + TypeScript (`server.ts`, compiled to `dist/server.cjs`) |
| **Database** | PostgreSQL 15 relational DB | In-memory TS store (`InMemoryDatabase`) | Volatile JS arrays in `DatabaseStore` (`server/db.ts:416`); `DATABASE_URL` in `.env` unused (`dotenv` not installed) |
| **Frontend** | React + TypeScript + Vite | React 18 + Vite 6 (`jsx`) | React 19 (`package.json`) + Vite 6 + Recharts + Tailwind v4 (`src/pages/*.jsx`) |
| **PDF Ingestion** | PyMuPDF (`fitz`) + Tesseract OCR 5.3 (`300 DPI`, `<50` chars) | `pdf-parse` + quality flags | `pdf-parse` only (`server/pdfEngine.ts:3`); `<15` words sets `needsOcr` flag, **no OCR execution**, corrupt PDFs fall back to synthetic string |
| **RAG & Retrieval** | FAISS `IndexFlatIP`, 768-dim embeddings, 1000-token / 150 overlap, cosine `> 0.65` | Local KB synthesis | Keyword filter over extracted chunks in `server.ts`; `/api/admin/reindex-rag` returns static `'54 document chunks'` |
| **Multi-Agent AI** | 5-node cyclic LangGraph + Gemini 2.5 Flash | Sequential 5-stage regex pipeline + Gemini narrative | Deterministic JS sequential stage runner (`server/agenticPipeline.ts`); `@google/genai` unused in upload pipeline, offline fallback in RAG |
| **Quality Gate** | 12/12 Automated AI Quality Gate | 9-rule `HardVerifiedGate` (`evidence_registry.py`) | Dual implementation: 9-rule `HardVerifiedGate` via Python IPC (`server/evidence_registry.py`) + 12-item UI Trust Center (`server/agenticPipeline.ts` / `server.ts`, partially hardcoded in `/api/analytics/trust-center`) |
| **Explainable AI** | Exact 32-subset Shapley (`f(x) = 0.35C + 0.25M + 0.20G + 0.10Q + 0.10K`) | Base + Attributions (72% baseline example) | `server/analytics_engine.py` & `server.ts:1530-1734` serve static per-subcriterion SHAP KB profiles; `agenticPipeline.ts` uses simple linear centered offsets `(x - 50) * w` |
| **Containerization** | Docker 24.0 containers | Not emphasized | No `Dockerfile`, no `docker-compose.yml`, `docker` CLI unavailable |

---

## 3. Repository Inventory & Dead/Unused Artifacts

- **Active Application Files:**
  - Backend: [server.ts](file:///c:/Users/vysha/campus-2/server.ts), [server/auth.ts](file:///c:/Users/vysha/campus-2/server/auth.ts), [server/db.ts](file:///c:/Users/vysha/campus-2/server/db.ts), [server/pdfEngine.ts](file:///c:/Users/vysha/campus-2/server/pdfEngine.ts), [server/agenticPipeline.ts](file:///c:/Users/vysha/campus-2/server/agenticPipeline.ts), [server/evidenceRegistry.ts](file:///c:/Users/vysha/campus-2/server/evidenceRegistry.ts), [server/gemini.ts](file:///c:/Users/vysha/campus-2/server/gemini.ts), [server/reports.ts](file:///c:/Users/vysha/campus-2/server/reports.ts), [server/evidence_registry.py](file:///c:/Users/vysha/campus-2/server/evidence_registry.py), [server/analytics_engine.py](file:///c:/Users/vysha/campus-2/server/analytics_engine.py).
  - Tests: [server/regressionTests.ts](file:///c:/Users/vysha/campus-2/server/regressionTests.ts), [server/regression_tests.py](file:///c:/Users/vysha/campus-2/server/regression_tests.py), [test_audit.ts](file:///c:/Users/vysha/campus-2/test_audit.ts) (one-off debug script left in project root).
  - Frontend: [src/App.jsx](file:///c:/Users/vysha/campus-2/src/App.jsx), [src/context/AuthContext.jsx](file:///c:/Users/vysha/campus-2/src/context/AuthContext.jsx), [src/services/api.js](file:///c:/Users/vysha/campus-2/src/services/api.js), [src/components/Sidebar.jsx](file:///c:/Users/vysha/campus-2/src/components/Sidebar.jsx), plus pages in `src/pages/`.
- **Workspace Bloat & Unused Dependencies:**
  - `uploads/` contains extensive duplicate copies from prior manual uploads (e.g., 20 identical `591,733`-byte copies of `Vimal Jyothi.pdf`, 19 identical `447,930`-byte copies of `naac-ssr-2024 (1).pdf`, and 8 `706,023`-byte copies of `Vimal_Jyothi_Dummy_SSR_360_Pages.pdf`) due to missing content-hash deduplication.
  - `.env` contains `DATABASE_URL` and `EMAIL_*` keys, but neither `dotenv` nor `pg`/`prisma` is imported at runtime (`server.ts` relies on Node `--env-file` or OS env vars).
  - Installed Python packages (`faiss-cpu 1.15.0`, `langchain 1.3.14`, `langgraph 1.2.10`, `shap 0.52.0`, `pymupdf 1.28.2`, `easyocr 1.7.2`, `fastapi`) are present in Python 3.13 environment, **yet zero `import faiss`, `import langgraph`, `import langchain`, `import shap`, or `import fitz` statements exist in `server/*.py`**.

---

## 4. Detailed Component Audit

### 4.1 Compilation, Environment & Startup
- `node -v`: `v24.14.0`, `python --version`: `3.13.7`.
- `npm run lint` (`tsc --noEmit`) **fails** with 4 errors:
  1. `server/reports.ts:2714:3`: `error TS1005: '{' expected.` (duplicate declaration line at `2713-2714`)
  2. `server/reports.ts:4439:1`: `error TS1005: '}' expected.` (cascading brace error)
  3. `src/pages/Dashboard.jsx:359:128`: `error TS1381: Unexpected token. Did you mean {'}'} or &rbrace;?` (duplicate closing ternary branch at lines `358-359`)
  4. `src/pages/EvidenceMatrixPage.jsx:496:15`: `error TS2657: JSX expressions must have one parent element.` (duplicate `<div>` inside ternary at lines `496-497`)
- `npm test` **fails** (`TransformError` at `server/reports.ts:2714:2`), even though `python server/regression_tests.py` passes **12/12**.
- `dist/server.cjs` (`667,739` bytes, timestamp `2026-12-07`) boots and serves `/api/health` in `9601.7 ms` (`.env` `GEMINI_API_KEY` empty).

### 4.2 Document Upload, File Validation & Selective OCR
- **Allowed MIME/Extensions:** Multer (`server.ts:49`) enforces `fileSize: 50 * 1024 * 1024` (50 MB) but defines **no `fileFilter`**. Uploading `T_malicious.html` (`TC-22`) succeeded with `HTTP 200`, parsed as a 1-page `SCANNED_IMAGE` document.
- **File Hash & Duplicates:** `server.ts:807` assigns `file_hash: 'sha256-' + Date.now()`. Uploading the identical `T_valid_10page.pdf` twice (`TC-23`) produced two distinct hashes (`sha256-1797053975404` vs `sha256-1797054025726`) with no duplicate rejection.
- **Encrypted / Corrupted Handling:** Uploading an AES-256 encrypted PDF (`T_password.pdf`, `TC-17`) returned `HTTP 200` with `status=Processed` and `authenticity_status='GENUINE_INSTITUTIONAL'`, extracting raw `%PDF-1.7` header bytes via `pdf-parse` string-buffer fallback (`server/pdfEngine.ts`).
- **Selective OCR:** Uploading a genuine 1-page image-only PDF (`T_scanned.pdf`, `TC-13`) yielded `ocr_pages_count = 0`, `text_pages_count = 1`, `extracted = "\n\n-- 1 of 1 --\n\n"`, `verified = 0/0`. Standalone Python probe confirmed `pytesseract` throws `TesseractNotFoundError` because `tesseract.exe` is not installed.

### 4.3 Multi-Agent Pipeline, NAAC Mapping, Quality Gates & Evidence Integrity
- **Sequential Regex Engine vs LangGraph:** `executeMultiAgentPipeline` (`server/agenticPipeline.ts`) executes deterministic regex/keyword checkpoint scans sequentially in Node.js and passes items to `HardVerifiedGate` (`server/evidence_registry.py` via `spawnSync('python', ...)`).
- **Controlled Ground-Truth Evaluation (`T_labeled_4of6_cr1.pdf`):** When evaluating a synthetic PDF containing explicit `Metric 1.1.1`, `1.2.1`, `1.3.2`, `1.4.1` evidence and omitting `1.2.2`, `1.3.1`, the pipeline achieved **100.0% precision**, **100.0% recall**, and **100.0% gap detection recall** (`PR-01`).
- **Real Institutional SSRs:**
  - `SIRT Bhopal (naac-ssr-2024, 88p)`: `verified=15/41` checkpoints, `score=56.9` (`TC-24B`).
  - `Vimal Jyothi.pdf (105p)`: `verified=22/49` checkpoints, `score=59.7` (`TC-24C`). Criterion 1 achieved `10/10` verified metrics (`PR-02`), while **0/14 Criterion 2 metrics** were verified dynamically (`PR-03`).
  - `Vimal_Jyothi_Dummy_SSR_360_Pages.pdf (360p)`: Correctly flagged `DEMONSTRATION_ONLY` by Rule 1 of `HardVerifiedGate`, yielding **`verified=0/41`**, `score=32.1` (`TC-24E`).
- **Contradiction Detection Failure (`TC-19`):** Uploading `T_contradictory.pdf` (explicit `"zero courses"`, `"nil internships"`, alongside contradictory `25` vs `48` value-added courses across Pages 1–2) yielded `conflicts_count = 0`, failing to flag the numerical mismatch.
- **Hardcoded Checklist / Quality Gate Statuses:** `/api/metrics/missing-evidence` (`server.ts:1403-1420`) returns a static array (`1.2.2 High`, `1.4.2 Critical`, `1.3.3 Medium`). `/api/analytics/trust-center` (`server.ts:1490-1527`) displays `'99.4%'` grounding and `12/12 PASSED` regardless of uploaded documents (`UI-08`).

### 4.4 Scoring Formulas & SHAP Explainability
Three inconsistent readiness formulas exist across the repository and docs:
1. **`server/db.ts` & `server/agenticPipeline.ts`:** `S = 0.35*Completeness + 0.25*Relevance + 0.20*HumanValidation + 0.10*DocQuality + 0.10*Consistency` (Verified mathematically exact on VJEC after HOD+Principal approval: `60.2 -> 65.2 -> 75.2` in `TC-25B` and `TC-27`).
2. **`server/reports.ts:1734-1740, 2522-2534`:** `0.30*Completeness + 0.25*QuantitativeAttainment + 0.20*Grounding + 0.15*DVVReadiness + 0.10*Consistency`, plus hardcoded overrides (`SIRT = 98.0`, `VJEC Cr1 = 83.4`).
3. **`CampusInsight_AI_Master_Viva_Study_Guide.pdf`:** `ERI = [(CrGPA / 4.0) * 70] + [(Verified Checkpoints / Total Checkpoints) * 30]`.

For SHAP (`TC-28`), `GET /api/analytics/shap-explanation/all` satisfies the Shapley Efficiency Axiom (`base_value + sum(contributions) == predicted_score` across all 11 sub-criteria `1.1`–`2.7`), but values come from static `SHAP_KNOWLEDGE_BASE` entries in `server/analytics_engine.py` / `server.ts` rather than 32-subset coalition evaluation of uploaded document vectors.

### 4.5 Report Generation (PDF & CSV) & Visual Inspection
Six report pairs (`VJEC_ALL`, `VJEC_CR2`, `VJEC_CR1`, `SIRT_ALL`, `SYNTH_ALL`, `UNREL_ALL`) generated without server crashes in `68.1 ms`–`345.1 ms` (`TC-29A..F`):
- **Positive:** VJEC 5-page Criteria 1 & 2 report (`pdf_VJEC_ALL_p1..p5.png`) is cleanly formatted, legible, zero major text collisions, and faithfully presents VJEC's SSR + DVV revisions (`76.9/100`, `CrGPA 3.19 / 4.00 Grade A`).
- **Defects Observed in Generated Reports:**
  1. `sample_UNREL_ALL.pdf` (`T_unrelated_invoice.pdf`, `0/20` metrics, `10/100`): Prints **`VERDICT: AUDIT READY WITH GAPS`**, displays **4 green checked boxes (`☑`)** in Section 8 next to `"Not in Document"`, and prints **`Internal Review: Completed` / `Department Endorsement: Granted` / `Institutional Sign-off: Ratified`** (`pdf_UNREL_ALL_p5.png`).
  2. Generic/Unrelated CSVs (`sample_UNREL_ALL.csv`, `sample_SYNTH_ALL.csv`) share identical static hash `"doc-extracted-hash-e2a91b"`, mark `1B. Pre-Flight Validation Certificate` **`5/5 PASS`** despite `0/20` verified metrics, mark missing rows as `Verification Tier = VERIFIED_BY_REVIEWER` / `MENTIONED_IN_SSR`, and leak SIRT SSR page numbers `(Page 28)`–`(Page 42)` inside `Uploaded Supporting Documents` on 1-page PDFs.
  3. Minor sub-criterion mark label variance on VJEC PDF Page 4 (`Sub-criterion 2.1: 35 Marks` and `Sub-criterion 2.4: 75 Marks`) vs Page 1 KPI summary (`2.1: 40 Marks`, `2.4: 80 Marks`).

### 4.6 Frontend UI & Navigation
On `dist/`, all 12 tested browser routes (`UI-01`..`UI-12`) rendered non-empty content with `0` horizontal overflow, `0` JS console errors, and `0` HTTP `>=400` responses. However:
- `UI-00`: Unauthenticated visit to `/` immediately obtains a session (`hasToken=True`) without redirecting to `/login`.
- `UI-01`: Fresh seed Dashboard shows **`83.4% High Institutional Readiness`** and **`1.1–1.4 Completed`** cards despite `FULLY VALIDATED = 0`.
- `UI-02`: Upload banner advertises unimplemented features (`DOCX`, `PNG/JPG`, `Selective OCR`, `FAISS Index`, `6-Agent AI`).
- `UI-13`: Production sidebar exposes instant persona switching (`AuthContext.switchRole()`) across `Administrator`, `Principal`, `HOD`, and `Faculty`.
