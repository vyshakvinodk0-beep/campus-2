# CampusInsight AI — Academic Project Demonstration Guide

**Important Pre-Demo Notice:** As of this audit (`2026-12-12`), the raw TypeScript/JSX source tree (`HEAD`) contains 3 copy-paste syntax errors (`BUG-01..03`) that prevent `npm run dev` / `npm test` from compiling. You have two clean ways to run a reliable live demonstration:

- **Option A (No Code Changes — Recommended Today): Run the prebuilt production server (`dist/server.cjs`)** which already compiles and serves both backend APIs and React UI cleanly (`57.1%` demo readiness verified across 12 UI routes and PDF/CSV exports).
- **Option B (After Approving 3-Line Syntax Fixes): Fix `BUG-01..03`, rebuild `npm run build`, and run `npm run dev`.**

---

## Step-by-Step Live Demo Script (Option A: `dist/server.cjs`)

### 1. Pre-Flight Terminal Startup (Before Entering Viva/Evaluation Room)
Open PowerShell in `c:\Users\vysha\campus-2` and verify Python standalone modules + start production bundle:
```powershell
python server/regression_tests.py
node dist/server.cjs
```
Wait for confirmation:
- `CampusInsight AI — Platform Server Active`
- `Integrated Python Engines: server/evidence_registry.py, server/analytics_engine.py`
- Open **`http://localhost:3000`** (or the port printed in terminal) in Google Chrome (`1440x900`).

### 2. Recommended Demo Flow (5–7 Minutes)

1. **Overview Dashboard (`/`)**
   - Show the **Criteria 1 & 2 (450 Marks)** coordinator command center and note the explicit **Disclaimer**: the Evidence Readiness Index is an internal diagnostic readiness indicator, not an official NAAC score.
   - *(Tip: To demonstrate real dynamic pipeline movement cleanly, proceed immediately to uploading `Vimal Jyothi.pdf` so numbers reflect freshly uploaded analysis rather than seed fallback alone).*

2. **Documents & OCR Management (`/documents`)**
   - Upload **`uploads/Vimal Jyothi.pdf`** (105 pages, real Institutional SSR with DVV Annexures Pages 93–95) -> observe extraction completion (`~20.9s`), digital page segmentation, and Criterion 1 (`10/10`) evidence generation.
   - Upload **`uploads/Vimal_Jyothi_Dummy_SSR_360_Pages-...pdf`** (or explain how the Python `Evidence Integrity Firewall` catches synthetic/demo documents) -> show **`DEMONSTRATION_ONLY`** enforcement blocking fabricated `VERIFIED` status (`0/41` verified, Rule 1).

3. **Evidence Matrix (`/evidence-matrix`)**
   - Show page-grounded verbatim excerpts tied to 1-indexed source pages (`Page 18`–`Page 24`) and click `"Check Missing Evidence"` to preview statutory action reminders.

4. **Gap Analysis & SHAP Explainability (`/gaps-recommendations`)**
   - Demonstrate transparent additive attribution (**Baseline + Positive Verified Drivers - Evidence Penalties = Net Calibrated Readiness**) satisfying the Shapley Efficiency Axiom across sub-criteria `1.1`–`2.7`.

5. **Two-Stage Governance Approval (`HOD` -> `Principal`)**
   - Switch persona role via the Sidebar evaluator switcher (or log in cleanly via Faculty / HOD / Principal accounts) and execute HOD Stage-1 Review followed by Principal Final Ratification (`Readiness` lifts deterministically from `60.2 -> 65.2 -> 75.2`).
   - *Candidly disclose to examiners that the Sidebar role switcher is an evaluation aid for single-user live demos and would be removed behind strict server RBAC in institutional production.*

6. **RAG Copilot (`Ctrl+K`)**
   - Open the search modal and query `"1.1.1 academic calendar"` or `"1.3.2 value added courses internship"` -> show instant cited chunks with source page references and deterministic synthesis fallback (note `.env` `GEMINI_API_KEY` is intentionally empty unless configured before demo).

7. **Coordinator PDF & CSV Report Export (`/reports`)**
   - Select **`Vimal Jyothi.pdf`** and scope **`All Audited Criteria (Criteria 1 & 2 — 450 Marks)`**.
   - Click **"Download Official PDF"** and open the generated **5-page A4 Master Report**:
     - **Page 1:** Coordinator At-a-Glance Summary + Score Formula Breakdown (`76.9/100`, `CrGPA 3.19 / 4.00 Grade A`) + 11 Key Indicator Table.
     - **Page 2:** All 27 Metrics (`1.1.1`–`2.7.1`) with SSR readings, DVV cuts (`Pages 93–95`), and Grade Points.
     - **Pages 3–4:** Clean **[SOURCE EVIDENCE] -> [AI ANALYSIS] -> [RECOMMENDATION]** cards written in plain coordinator language.
     - **Page 5:** 15–60 Day Priority Action Plan + Binder Checklist + Institutional Sign-off.
   - *(Demo Safety Tip: Avoid clicking Report Export on non-NAAC invoices/unrelated files until `BUG-13` is patched, as generic unrelated PDFs still display `"AUDIT READY WITH GAPS"` on Page 5).*

---

## Pre-Viva Examiner Q&A Guardrails (Be 100% Honest & Defensible)

- **If asked about `Pdf-parse` vs `PyMuPDF`/`Tesseract` or `FAISS`/`LangGraph`:** Clearly state that the current running Node.js/TypeScript MVP implements **deterministic page-level extraction (`pdf-parse`) + Python `HardVerifiedGate` (`evidence_registry.py`) + Python SHAP profiles (`analytics_engine.py`)** (as described in `CampusInsight_AI_Master_Viva_Study_Guide.pdf`), whereas the full FAISS 768-dim / selective Tesseract OCR / cyclic LangGraph pipeline represents the target production architecture documented in the project thesis report and benchmarked via standalone Python harnesses.
- **If asked why `HEAD` `npm test` fails right now:** Explain openly that uncommitted `2026-12-09` copy-edits introduced 3 minor syntax lines (`reports.ts:2713`, `Dashboard.jsx:358`, `EvidenceMatrixPage.jsx:496`), while the Python unit suite (`12/12`) passes and the prebuilt `dist/server.cjs` runs cleanly pending patch approval.
- **If asked about Database Persistence & Auth Security:** Acknowledge transparently that `server/db.ts` uses an in-memory store for zero-dependency demo portability and evaluator persona switching/OTP `123456` are demo conveniences slated for strict PostgreSQL + cryptographic auth hardening before production rollout.
