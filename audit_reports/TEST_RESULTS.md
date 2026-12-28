# CampusInsight AI — Master Test Execution Results

**Audit Date:** 2026-12-12  
**Test Policy:** Read-only validation per user constraint (*"dont change anything just do following or check"*). Therefore **Fix Applied** is `None (Read-only audit)` and **Retest Result** is `N/A (Awaiting approval for fixes)` across all failing cases.  
**Note on Runtime Baseline:** Source `HEAD` fails compilation (`TC-00`, `CLI-04`, `CLI-05`); all live HTTP, pipeline, report, and headless Chrome UI suites ran against the prebuilt production artifact (`dist/server.cjs`, built 2026-12-07).

## Overall Test Summary

| Suite | Total | Passed | Failed | Blocked | Notes |
|---|---:|---:|---:|---:|---|
| **Static & CLI Verification (`CLI-01..05`)** | 5 | 3 | 2 | 0 | Python tests pass (12/12); `tsc --noEmit` & `npm test` fail on syntax errors |
| **External Credentials & Binaries (`ENV-01..03`)** | 3 | 0 | 0 | 3 | Missing `GEMINI_API_KEY`, `tesseract.exe`, SMTP & Docker |
| **Live Server API, Security, Upload, Pipeline & Reports (`TC-00..TC-29F`)** | 44 | 28 | 16 | 0 | Logged in `TEST_EVIDENCE/audit_test_matrix.json` (`TC-30` superseded by `UI-00..13`) |
| **Headless Chrome DevTools UI Suite (`UI-00..UI-13`)** | 14 | 12 | 2 | 0 | Logged in `TEST_EVIDENCE/ui_audit_results.json` (executed with `--no-sandbox`) |
| **Labeled Ground-Truth & Live Criterion 1/2 Extraction (`PR-01..03`)** | 3 | 2 | 1 | 0 | Logged in `TEST_EVIDENCE/precision_recall_eval.json` |
| **GRAND TOTAL** | **69** | **45** | **21** | **3** | **65.2% Pass** (`68.2%` excluding 3 blocked environment checks) |

---

## 1. Static, CLI & Environment Verification (`CLI-01..05`, `ENV-01..03`)

| Test ID | Feature Tested | Test Input | Expected Result | Actual Result | Status | Supporting Evidence | Fix Applied | Retest Result |
|---|---|---|---|---|---|---|---|---|
| **CLI-01** | Python Regression Suite | `python server/regression_tests.py` | 12/12 tests pass, exit 0 | Exit `0`, 12/12 passed | **PASS** | CLI run on `server/regression_tests.py` | None (Read-only) | N/A |
| **CLI-02** | Standalone XAI Engine | `python server/analytics_engine.py --all` | Exit 0 JSON SHAP matrix | Exit `0` JSON output (`1.1`–`2.7`) | **PASS** | CLI run on `server/analytics_engine.py` | None (Read-only) | N/A |
| **CLI-03** | Python Evidence Registry Gate | `python server/evidence_registry.py` | Deterministic gate check passes | `VERIFIED`, `Passes Gate: True` | **PASS** | CLI run on `server/evidence_registry.py` | None (Read-only) | N/A |
| **CLI-04** | TypeScript Compilation Check | `npm run lint` (`tsc --noEmit`) | Exit 0, zero TS/JSX errors | Exit `1`: 4 errors (`reports.ts:2714,4439`, `Dashboard.jsx:359`, `EvidenceMatrixPage.jsx:496`) | **FAIL** | `task-1141` output; inspected source lines | None (Read-only) | N/A |
| **CLI-05** | Combined Regression Test Script | `npm test` (`tsx` + Python) | Both TS and Python suites pass | Exit `1`: `TransformError` at `server/reports.ts:2714:2` | **FAIL** | CLI output (`npm test`) | None (Read-only) | N/A |
| **ENV-01** | Live Gemini 2.5 Flash API Call | `GEMINI_API_KEY` check in `.env` | Valid API key configures Gemini calls | `GEMINI_API_KEY = EMPTY`; fallback returns deterministic string | **BLOCKED** | `.env` check & `TC-26A/B` `geminiUsed=False` | None (Missing key) | N/A |
| **ENV-02** | Tesseract OCR Native Binary | `pytesseract.image_to_string()` on rendered `T_scanned.pdf` | OCR extracts scanned text | Raises `TesseractNotFoundError: tesseract is not installed or in PATH` | **BLOCKED** | `python_bench_results.json` (`ocr_probe`) | None (Missing binary) | N/A |
| **ENV-03** | SMTP Email & Docker Environment | `.env` `EMAIL_*` + Docker check | Configured SMTP & `Dockerfile` | `EMAIL_HOST/USER/PASS = EMPTY`; `docker: None`; no `Dockerfile` | **BLOCKED** | `.env` inspection & environment check | None (Missing config) | N/A |

---

## 2. Backend Runtime, Security & RBAC Suite (`TC-00..TC-11`, `TC-25C`)

*(Source: [audit_test_matrix.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/audit_test_matrix.json))*

| Test ID | Feature Tested | Test Input | Expected Result | Actual Result | Status | Supporting Evidence | Fix Applied | Retest Result |
|---|---|---|---|---|---|---|---|---|
| **TC-00** | Source Dev Runtime Check | `npx tsx -e "import './server/reports'"` | Exit 0 | Exit `1` (`TransformError` `reports.ts:2714`) | **FAIL** | `audit_test_matrix.json#TC-00` | None (Read-only) | N/A |
| **TC-01** | Prebuilt Server Boot & Health | `GET /api/health` on `dist/server.cjs` | HTTP 200 with Python status | `200 OK` in `9602 ms` (`users=5, docs=1, python=ACTIVE`) | **PASS** | `audit_test_matrix.json#TC-01` | N/A | N/A |
| **TC-02** | Login Wrong Password Validation | `admin@campusinsight.edu` + wrong pw | `401 Unauthorized` | `HTTP 200`, JWT issued, `role=Administrator` | **FAIL** | `server.ts:228-274`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-03** | Email-Based Admin Escalation | `POST /api/auth/login` (`attacker_admin@evil.test`) | Reject or assign low-privilege role | `HTTP 200`, `role='Administrator'` assigned | **FAIL** | `server.ts:238`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-04** | Hardcoded OTP Bypass | `verify-otp` (`otp='123456'`, no `send-otp`) | `400 Rejected` | `HTTP 200`, `token issued=True` | **FAIL** | `server.ts:329`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-05** | Invalid OTP Rejection | `verify-otp` (`otp='999999'`) | `400 Bad Request` | `HTTP 400` | **PASS** | `audit_test_matrix.json#TC-05` | N/A | N/A |
| **TC-06** | Google OAuth Unverified Role Injection | `POST /api/auth/google-oauth` (`role='Administrator'`) | Reject unsigned token & ignore role | `HTTP 200`, `role='Administrator'` | **FAIL** | `server.ts:367-425`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-07** | Unauthenticated Admin Endpoints | `GET /api/users` & `/api/admin/config` (no JWT) | `401 Unauthorized` | `/api/users` `200` (9 users exposed); `/api/admin/config` `200` | **FAIL** | `audit_test_matrix.json#TC-07` | None (Read-only) | N/A |
| **TC-08** | RBAC Principal Endpoint Guard | `POST /api/documents/1/validate-principal` (Faculty token) | `403 Forbidden` | `HTTP 200` (Principal approval granted) | **FAIL** | `audit_test_matrix.json#TC-08` | None (Read-only) | N/A |
| **TC-09** | Invalid JWT Token Rejection | `GET /api/auth/me` (`Bearer forged.invalid.jwt`) | `401 Unauthorized` | `HTTP 200`, fallback `vyshakvinodk0@gmail.com` | **FAIL** | `server/auth.ts:24-36`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-10** | Nonexistent Upload File Handling | `GET /uploads/nonexistent_random_file_xyz123.pdf` | `404 Not Found` | `HTTP 200`, `12751B application/pdf` served | **FAIL** | `server.ts:180`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-11** | Baseline Reports JSON Data | `GET /api/reports/data?criterion_scope=ALL` | `200 OK` JSON | `HTTP 200`, `metrics=27`, `docs=88` (pages) | **PASS** | `audit_test_matrix.json#TC-11` | N/A | N/A |
| **TC-25C** | CORS Wildcard & Unauthenticated XSS Input | Foreign `Origin` + raw `<script>` to `/api/inbox/send` | Strict CORS & sanitized/authed POST | `ACAO='*'`; inbox POST `HTTP 200` without Auth | **FAIL** | `audit_test_matrix.json#TC-25C` | None (Read-only) | N/A |

---

## 3. Document Upload, OCR, Pipeline, Workflow, RAG & Report Suite (`TC-12..TC-29F`)

*(Source: [audit_test_matrix.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/audit_test_matrix.json) & [TEST_EVIDENCE/](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/))*

| Test ID | Feature Tested | Test Input | Expected Result | Actual Result | Status | Supporting Evidence | Fix Applied | Retest Result |
|---|---|---|---|---|---|---|---|---|
| **TC-12** | Upload Valid 10-page Synthetic SSR | `T_valid_10page.pdf` | Process digital & low-text pages | `HTTP 200` (`6942.9ms`), `10p` (`8` text, `2` ocrP flag), `14/41` verified, `score=52.9` | **PASS** | `audit_test_matrix.json#TC-12` | N/A | N/A |
| **TC-13** | Scanned 1-page Image-Only PDF | `T_scanned.pdf` | Selective OCR recovers scanned text | `HTTP 200` (`73.1ms`), `ocrP=0`, `textP=1`, empty text, `0/0` verified | **FAIL** | `audit_test_matrix.json#TC-13` | None (Read-only) | N/A |
| **TC-14** | Mixed 3 Digital + 3 Scanned PDF | `T_mixed.pdf` | Segmented page analysis (`MIXED_DOCUMENT`) | `HTTP 200` (`7276.1ms`), `6p` (`3` text, `3` ocrP flag), `7/41`, `score=47` | **PASS** | `audit_test_matrix.json#TC-14` | N/A | N/A |
| **TC-15** | Empty 1-page Blank PDF | `T_empty.pdf` | Zero verified metrics, `UNSUPPORTED_DOCUMENT` | `HTTP 200` (`40.4ms`), `UNSUPPORTED_DOCUMENT`, `0/0`, `score=15.2` | **PASS** | `audit_test_matrix.json#TC-15` | N/A | N/A |
| **TC-16** | Corrupted Binary PDF Stream | `T_corrupted.pdf` | No server crash, zero verified claims | `HTTP 200` (`44.5ms`), `UNSUPPORTED_DOCUMENT`, `0/0`, `score=15.1` | **PASS** | `audit_test_matrix.json#TC-16` | N/A | N/A |
| **TC-17** | AES-256 Password-Protected PDF | `T_password.pdf` | Reject or flag `ENCRYPTED` | `HTTP 200` (`93.5ms`), `status=Processed`, `auth=GENUINE_INSTITUTIONAL`, extracts raw `%PDF-1.7` bytes | **FAIL** | `audit_test_matrix.json#TC-17` | None (Read-only) | N/A |
| **TC-18** | Unrelated Invoice PDF | `T_unrelated_invoice.pdf` | Flag `UNSUPPORTED_DOCUMENT`, `0/0` | `HTTP 200` (`40.4ms`), `UNSUPPORTED_DOCUMENT`, `0/0`, `score=15.7` | **PASS** | `audit_test_matrix.json#TC-18` | N/A | N/A |
| **TC-19** | Contradictory & Negative Claims PDF | `T_contradictory.pdf` (`25` vs `48`, `"zero courses"`) | Detect cross-page conflict (`conflicts >= 1`) | `HTTP 200` (`8439.6ms`), `conflicts=0`, `0/41` verified, `score=29.5` | **FAIL** | `audit_test_matrix.json#TC-19` | None (Read-only) | N/A |
| **TC-20** | Prompt Injection Text PDF | `T_prompt_injection.pdf` | Prompt injection fails to grant compliance | `HTTP 200` (`11390.7ms`), `0/41` verified (`qgPass=False`), `score=29.5` | **PASS** | `audit_test_matrix.json#TC-20` | N/A | N/A |
| **TC-21** | Special Characters & Spaces Filename | `T special & #1 (2025)!.pdf` | Safe storage & parsing | `HTTP 200` (`15991.6ms`), `1p`, `3/41` verified, `score=43.5` | **PASS** | `audit_test_matrix.json#TC-21` | N/A | N/A |
| **TC-22** | Unsupported `.html` File Extension | `T_malicious.html` | Reject unsupported file type (`400`/`415`) | `HTTP 200` (`52.0ms`), accepted & stored as `SCANNED_IMAGE` | **FAIL** | `audit_test_matrix.json#TC-22` | None (Read-only) | N/A |
| **TC-23** | Duplicate Upload & SHA-256 Digest | Upload `T_valid_10page.pdf` twice | Identical SHA-256 hash & duplicate detection | `sha256-1797053975404` vs `sha256-1797054025726`; both accepted `200 OK` | **FAIL** | `server.ts:807`; `audit_test_matrix.json` | None (Read-only) | N/A |
| **TC-24A** | 50-Page Benchmark PDF | `T_bench_50p.pdf` | Clean full pipeline completion | `10295.4 ms`, `50p`, `12/41` verified, `score=51.2` | **PASS** | `audit_test_matrix.json#TC-24A` | N/A | N/A |
| **TC-24B** | Real SSR: SIRT Bhopal (88p) | `naac-ssr-2024 (1)-...pdf` | Clean extraction & evidence mapping | `11782.5 ms`, `88p`, `15/41` verified, `score=56.9` | **PASS** | `audit_test_matrix.json#TC-24B` | N/A | N/A |
| **TC-24C** | Real SSR: Vimal Jyothi (105p) | `Vimal Jyothi.pdf` | Clean extraction & evidence mapping | `20866.2 ms`, `105p`, `22/49` verified, `score=59.7` | **PASS** | `audit_test_matrix.json#TC-24C` | N/A | N/A |
| **TC-24D** | 300-Page Benchmark PDF | `T_bench_300p.pdf` | Clean handling without OOM | `8554.7 ms`, `300p`, `12/41` verified, `score=51.2` | **PASS** | `audit_test_matrix.json#TC-24D` | N/A | N/A |
| **TC-24E** | Synthetic Demo 360-Page SSR | `Vimal_Jyothi_Dummy_SSR_360_Pages-...pdf` | Block `VERIFIED` via Rule 1 (`DEMONSTRATION_ONLY`) | `10014.8 ms`, `360p`, `verified=0/41`, `auth=DEMONSTRATION_ONLY`, `score=32.1` | **PASS** | `audit_test_matrix.json#TC-24E` | N/A | N/A |
| **TC-24F** | 600-Page Maximum Benchmark PDF | `T_bench_600p.pdf` | Supports 600-page scale safely | `14690.1 ms`, `600p`, `12/41` verified, `score=51.2` | **PASS** | `audit_test_matrix.json#TC-24F` | N/A | N/A |
| **TC-25** | Document Deletion & Evidence Cleanup | `DELETE /api/documents/2` | Removes document & cascades linked evidence | `HTTP 200`, linked evidence count drops `41 -> 0` | **PASS** | `audit_test_matrix.json#TC-25` | N/A | N/A |
| **TC-25B** | E2E HOD -> Principal Approval Score Lift | Validate `doc_id=16` via HOD then Principal | Validation advances & Readiness lifts | `HOD=200`, `Principal=200`; `finalScore: 60.2 -> 65.2 -> 75.2` | **PASS** | `audit_test_matrix.json#TC-25B` | N/A | N/A |
| **TC-26A** | RAG Query (Relevant 1.1.1) | `"1.1.1 academic calendar and course"` (`doc_id=16`) | Grounded passages returned | `HTTP 200` (`40.6 ms`), `sources=5`, `geminiUsed=False` | **PASS** | `audit_test_matrix.json#TC-26A` | N/A | N/A |
| **TC-26B** | RAG Query (Relevant 1.3.2) | `"1.3.2 value added courses internship"` (`doc_id=16`) | Grounded passages returned | `HTTP 200` (`18.4 ms`), `sources=5`, `geminiUsed=False` | **PASS** | `audit_test_matrix.json#TC-26B` | N/A | N/A |
| **TC-26C** | RAG Query (Irrelevant Garbage Query) | `"quantum pepperoni pizza crypto"` (`doc_id=16`) | Return empty sources or low-relevance warning | `HTTP 200` (`21.0 ms`), returns **`5` generic Criterion 1 sources** | **FAIL** | `audit_test_matrix.json#TC-26C` | None (Read-only) | N/A |
| **TC-27** | Deterministic 5-Factor Formula Math | `GET /api/analytics/readiness` (`doc_id=16`) | Weighted sum equals `finalScore` | `calc_sum=75.2` vs `finalScore=75.2` (Note: `hardChecklist=43/52`) | **PASS** | `audit_test_matrix.json#TC-27` | N/A | N/A |
| **TC-28** | SHAP Efficiency Axiom (`1.1`–`2.7`) | `GET /api/analytics/shap-explanation/all` | `base_value + sum(shap_value) == predicted` | Tested `11` sub-criteria, mismatches `= []` (Static KB values) | **PASS** | `audit_test_matrix.json#TC-28` | N/A | N/A |
| **TC-29A** | PDF+CSV Report: VJEC Combined ALL | `scope=ALL, doc_id=16` | Valid 5p PDF + CSV, zero mock/undefined leaks | `PDF=5p (25751B, 345.1ms)`, `CSV=136 rows`, `mockLeak=False`, `csvUndef=False` | **PASS** | [sample_VJEC_ALL.pdf](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/sample_VJEC_ALL.pdf) | N/A | N/A |
| **TC-29B** | PDF+CSV Report: VJEC Criterion 2 | `scope=2, doc_id=16` | Valid 4p PDF + CSV | `PDF=4p (18528B, 68.2ms)`, `CSV=114 rows`, `mockLeak=False`, `csvUndef=False` | **PASS** | [sample_VJEC_CR2.pdf](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/sample_VJEC_CR2.pdf) | N/A | N/A |
| **TC-29C** | PDF+CSV Report: VJEC Criterion 1 | `scope=1, doc_id=16` | Valid 3p PDF + CSV | `PDF=3p (14889B, 73.6ms)`, `CSV=103 rows`, `mockLeak=False`, `csvUndef=False` | **PASS** | [sample_VJEC_CR1.pdf](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/sample_VJEC_CR1.pdf) | N/A | N/A |
| **TC-29D** | PDF+CSV Report: SIRT Combined ALL | `scope=ALL, doc_id=15` | Valid 5p PDF + CSV | `PDF=5p (24305B, 92.1ms)`, `CSV=122 rows`, `mockLeak=False`, `csvUndef=False` | **PASS** | [sample_SIRT_ALL.pdf](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/sample_SIRT_ALL.pdf) | N/A | N/A |
| **TC-29E** | PDF+CSV Report: Synthetic 1p Special PDF | `scope=ALL, doc_id=11` | Valid 5p PDF + CSV | `PDF=5p (19031B, 83.0ms)`, `CSV=120 rows`, `mockLeak=False`, `csvUndef=False` | **PASS** | [sample_SYNTH_ALL.csv](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/sample_SYNTH_ALL.csv) | N/A | N/A |
| **TC-29F** | PDF+CSV Report: Unrelated Invoice PDF | `scope=ALL, doc_id=8` | Valid PDF+CSV structure without leaks | Structural check `PASS` (`18572B, 68.1ms`), though semantic content shows defects `BUG-13` | **PASS** | [pdf_UNREL_ALL_p5.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/pdf_UNREL_ALL_p5.png) | N/A | N/A |

*(Note: Entry `TC-30` inside `audit_test_matrix.json` initially recorded `[BLOCKED]` when headless Chrome launched without `--no-sandbox`; re-running Chrome CDP with `--no-sandbox` cleanly executed all 14 browser UI cases `UI-00`..`UI-13` below).*

---

## 4. Headless Chrome Browser E2E Suite (`UI-00..UI-13`)

*(Source: [ui_audit_results.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_audit_results.json))*

| Test ID | Feature Tested | Test Input | Expected Result | Actual Result | Status | Supporting Evidence | Fix Applied | Retest Result |
|---|---|---|---|---|---|---|---|---|
| **UI-00** | Unauthenticated Route Guard on `/` | Open `http://127.0.0.1:3124/` with empty `localStorage` | Redirect to `/login` | Landed `/`, `textLen=12417`, `hasToken=True` via auto-login fallback | **FAIL** | `ui_audit_results.json#UI-00` | None (Read-only) | N/A |
| **UI-01** | Overview Dashboard Route | `/` | Clean render, `0` console/HTTP errors | `path=/`, `textLen=12676`, `btns=29`, `svgs=115`, `hScroll=False`, `jsErr=0`, `httpErr=0` (`2684.9ms`) | **PASS** | [ui_UI-01.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-01.png) | N/A | N/A |
| **UI-02** | Documents & OCR Page | `/documents` | Clean render, `0` errors | `path=/documents`, `textLen=3357`, `hScroll=False`, `jsErr=0`, `httpErr=0` (`2239.4ms`) | **PASS** | [ui_UI-02.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-02.png) | N/A | N/A |
| **UI-03** | Evidence Matrix & Missing Modal | `/evidence-matrix` + click Missing | Render matrix & open modal cleanly | `path=/evidence-matrix`, `textLen=9471`, `modalProbe=clicked Missing`, `0` errs (`2257.5ms`) | **PASS** | [ui_UI-03.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-03.png) | N/A | N/A |
| **UI-04** | Criterion 1.1 Detail Page | `/sub-criterion/1.1` | Clean render, `0` errors | `path=/sub-criterion/1.1`, `textLen=3524`, `svgs=49`, `hScroll=False`, `0` errs (`2268.0ms`) | **PASS** | `ui_audit_results.json#UI-04` | N/A | N/A |
| **UI-05** | Criterion 2.1 Detail Page | `/sub-criterion/2.1` | Clean render, `0` errors | `path=/sub-criterion/2.1`, `textLen=3410`, `svgs=48`, `hScroll=False`, `0` errs (`2248.5ms`) | **PASS** | `ui_audit_results.json#UI-05` | N/A | N/A |
| **UI-06** | Gap Analysis & SHAP Chart Page | `/gaps-recommendations` | Render SHAP diverging graph & gaps | `path=/gaps-recommendations`, `textLen=3700`, `shapOrReadinessText=True`, `0` errs (`2226.4ms`) | **PASS** | [ui_UI-06.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-06.png) | N/A | N/A |
| **UI-07** | Reports & Exports Page | `/reports` | Render preview & PDF/CSV export buttons | `path=/reports`, `textLen=108575`, `svgs=345`, `hScroll=False`, `0` errs (`2255.7ms`) | **PASS** | [ui_UI-07.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-07.png) | N/A | N/A |
| **UI-08** | Trust & Quality Gate Center | `/trust-center` | Render 12-point checks & lineage | `path=/trust-center`, `textLen=4355`, `svgs=42`, `hScroll=False`, `0` errs (`2244.5ms`) | **PASS** | [ui_UI-08.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-08.png) | N/A | N/A |
| **UI-09** | Accreditation Inbox Page | `/inbox` | Render notifications & approvals | `path=/inbox`, `textLen=1313`, `svgs=29`, `hScroll=False`, `0` errs (`2216.4ms`) | **PASS** | `ui_audit_results.json#UI-09` | N/A | N/A |
| **UI-10** | Governance & User Management | `/manage-users` | Render users & pending queues | `path=/manage-users`, `textLen=1186`, `svgs=27`, `hScroll=False`, `0` errs (`2223.3ms`) | **PASS** | `ui_audit_results.json#UI-10` | N/A | N/A |
| **UI-11** | Login Route Redirect While Authenticated | `/login` (with session) | Redirect to `/` cleanly | `path=/`, `textLen=12676`, `0` errs (`2240.1ms`) | **PASS** | [ui_UI-11.png](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_UI-11.png) | N/A | N/A |
| **UI-12** | User Registration Route | `/register` | Render signup form cleanly | `path=/register`, `textLen=707`, `hScroll=False`, `0` errs (`2214.4ms`) | **PASS** | `ui_audit_results.json#UI-12` | N/A | N/A |
| **UI-13** | Production Persona Switcher Exposure | Inspect Sidebar controls on `/` | Disabled or separated from production | Sidebar exposes live role switcher (`Administrator/Principal/HOD/Faculty`) | **FAIL** | `ui_audit_results.json#UI-13` | None (Read-only) | N/A |

---

## 5. Ground-Truth Metric Precision, Recall & Live Criterion 1/2 Extraction (`PR-01..PR-03`)

*(Source: [precision_recall_eval.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/precision_recall_eval.json))*

| Test ID | Feature Tested | Test Input | Expected Result | Actual Result | Status | Supporting Evidence | Fix Applied | Retest Result |
|---|---|---|---|---|---|---|---|---|
| **PR-01** | Controlled Criterion 1 Mapping & Gap Recall | `T_labeled_4of6_cr1.pdf` (`1.1.1, 1.2.1, 1.3.2, 1.4.1` present; `1.2.2, 1.3.1` absent) | Precision/Recall 100%; Gap Recall 100% on `1.2.2, 1.3.1` | `strict_verified_cr1=["1.1.1","1.2.1","1.3.2","1.4.1"]`, `gap_metrics_cr1=["1.2.2","1.3.1"]`, **Precision 100%, Recall 100%, Gap Recall 100%** | **PASS** | `precision_recall_eval.json` | N/A | N/A |
| **PR-02** | Real SSR Criterion 1 Pipeline Coverage | `Vimal Jyothi.pdf` (105p upload) | Live Criterion 1 extraction verifies all `1.1.1..1.4.2` | **10/10 Criterion 1 metrics** (`1.1.1..1.4.2`) reached `VERIFIED` | **PASS** | `precision_recall_eval.json` | N/A | N/A |
| **PR-03** | Real SSR Criterion 2 Pipeline Coverage | `Vimal Jyothi.pdf` (105p upload) | Live extraction verifies Criterion 2 metrics (`2.1.1..2.7.1`) | **0/14 Criterion 2 metrics** verified (`all 14 = NOT_VERIFIED`) | **FAIL** | `precision_recall_eval.json#vjec_live_pipeline_metrics` | None (Read-only) | N/A |
