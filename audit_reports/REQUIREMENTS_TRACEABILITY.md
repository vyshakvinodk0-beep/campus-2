# CampusInsight AI — Requirements Traceability Matrix

**Audit Date:** 2026-12-12  
**Baseline Documents:**
- `CampusInsight_AI_Project_Report (5)-1791785634639-367664413.pdf` (49-page Project Report)
- `CampusInsight_AI_Master_Viva_Study_Guide.pdf` (5-page Viva Study Guide)
- `CampusInsight_AI_Architecture_and_Agent_Pipeline_Guide.pdf` (3-page Pipeline Guide)
- Project Evaluation Specification (Sections 1–20)

| Req ID | Requirement Domain | Documented Requirement | Actual Code Location | Implementation Status | Verified Evidence / Test ID |
|---|---|---|---|---|---|
| **REQ-01** | Build & Startup | Error-free TS/React build & unit test suite | `server.ts`, `package.json` | **BROKEN ON `HEAD` / WORKS ON `dist/`** | `CLI-04`, `CLI-05` fail (`BUG-01..03`); `TC-01` passes on `dist/` |
| **REQ-02** | Database Persistence | Persistent PostgreSQL relational storage | `server/db.ts` | **NOT IMPLEMENTED** | `.env` `DATABASE_URL` unused; `DatabaseStore` is volatile memory |
| **REQ-03** | Auth & Password Hashing | Bcrypt-validated email/password login | `server.ts:228-274` | **BROKEN** | `TC-02` accepts wrong passwords & overwrites hash |
| **REQ-04** | Multi-Factor OTP | Cryptographic 6-digit OTP with expiry | `server.ts:306-354` | **PARTIAL / BYPASSED** | `TC-04` (`123456` bypasses OTP store); `TC-05` (`999999` rejects) |
| **REQ-05** | OAuth & JWT Session | Signature-verified Google OAuth & strict JWT | `server/auth.ts`, `server.ts:367-425` | **BROKEN** | `TC-06`, `TC-09` fallback to `db.users[0]`; `UI-00` skips `/login` |
| **REQ-06** | Role-Based Access Control | Strict Faculty / HOD / Principal / Admin guards | `server.ts` routes, `Sidebar.jsx` | **BROKEN** | `TC-07`, `TC-08` (Faculty executes Principal approval); `TC-25B` workflow updates scores |
| **REQ-07** | Upload Hygiene & Dedup | Type filtering, magic-bytes, real SHA-256, duplicate check | `server.ts:49, 807`, `135-191` | **BROKEN** | `TC-22` accepts `.html`, `TC-23` timestamp hash, `TC-10` returns arbitrary PDF on missing path |
| **REQ-08** | PDF Extraction & Selective OCR | PyMuPDF + 300 DPI Tesseract OCR when `<50` chars | `server/pdfEngine.ts` | **PARTIAL / STUBBED** | Uses `pdf-parse` only; `TC-12/14` set OCR flag, `TC-13` extracts `""`, `ENV-02` no `tesseract` |
| **REQ-09** | RAG & FAISS Vector Index | FAISS 768-dim, 1000-token chunks, >0.65 cosine | `server.ts:1005-1058, 2015-2019` | **SIMULATED** | No FAISS call at runtime; `TC-26C` returns `5` chunks for nonsense query |
| **REQ-10** | Multi-Agent AI Pipeline | 5-node cyclic LangGraph + Gemini 2.5 Flash | `server/agenticPipeline.ts`, `server/gemini.ts` | **DETERMINISTIC SEQUENTIAL ONLY** | `PR-01` (100% Crit 1 synthetic), `PR-02` (10/10 VJEC Crit 1), `PR-03` (0/14 VJEC Crit 2), `ENV-01` (`GEMINI_API_KEY` empty) |
| **REQ-11** | Evidence Registry & Integrity | Citation tracking, demo rejection, no fabrication | `server/evidence_registry.py`, `evidenceRegistry.ts` | **IMPLEMENTED (9-Rule Gate)** | `CLI-03` pass, `TC-24E` blocks `360p` Demo SSR (`0/41` verified), `TC-25` deletes cleanly |
| **REQ-12** | Quality Gate Verification | 12-check automated verification gate | `server/agenticPipeline.ts`, `server.ts:1490` | **PARTIAL / HARDCODED IN UI** | Pipeline computes internal gate; `/api/analytics/trust-center` (`UI-08`) hardcodes `12/12 PASSED` |
| **REQ-13** | Contradiction Detection | Cross-page & negative claim conflict flagging | `server/agenticPipeline.ts`, `evidenceRegistry.ts` | **BROKEN ON TEST CASE** | `TC-19` (`25` vs `48`, `"zero"`, `"nil"`) returned `conflicts=0` |
| **REQ-14** | Readiness Scoring | Deterministic `0.35C+0.25M+0.20G+0.10Q+0.10K` | `server/db.ts`, `agenticPipeline.ts`, `reports.ts` | **IMPLEMENTED WITH FORMULA DRIFT** | `TC-27` verifies `db.ts` formula (`75.2`), but `reports.ts` uses `30/25/20/15/10` + hardcoded `83.4`/`98.0` |
| **REQ-15** | SHAP Explainability | Game-theoretic attribution obeying Efficiency Axiom | `server/analytics_engine.py`, `server.ts:1530-1734` | **STATIC KB ONLY** | `TC-28` Efficiency Axiom holds mathematically, but values do not adapt to uploaded PDFs |
| **REQ-16** | Dashboard & Analytics UI | Real backend state rendered without crash | `src/pages/*.jsx` | **PARTIAL (`dist/` WORKS)** | `UI-01..12` pass (`0` errors), but `UI-01` hardcodes initial `83.4%` & `1.1–1.4 Completed` |
| **REQ-17** | PDF & CSV Report Generation | Clean A4 multi-page PDF + structured CSV | `server/reports.ts` | **IMPLEMENTED WITH DEFECTS** | `TC-29A..F` generate fast cleanly (`VJEC_ALL` crisp), but `UNREL_ALL` outputs misleading green ticks & `"AUDIT READY WITH GAPS"` (`BUG-13`) |
| **REQ-18** | Performance & Large Scale | Up to 600-page PDFs within safe latency/memory | `server/pdfEngine.ts`, `agenticPipeline.ts` | **VERIFIED** | `TC-24D` (`300p` `8.55s`), `TC-24E` (`360p` `10.01s`), `TC-24F` (`600p` `14.69s`) all complete |
| **REQ-19** | Automated Testing | Comprehensive unit/integration/E2E suite | `server/regressionTests.ts`, `regression_tests.py` | **PARTIAL / FAILING ON TS** | Python `12/12` pass (`CLI-01`); `npm test` fails (`CLI-05`); no Playwright suite in repo |
| **REQ-20** | Documentation Alignment | Consistency across Report, Viva Guide, Code | `uploads/*Project_Report*`, `*Viva_Study_Guide*` | **MAJOR DISCREPANCIES** | See `RESEARCH_CLAIMS_VALIDATION.md` |
