# CampusInsight AI — Security & Access Control Audit

**Audit Date:** 2026-12-12  
**Overall Security Verdict:** **CRITICAL RISK — NOT SAFE FOR PRODUCTION OR NETWORK EXPOSURE** (Demo/Localhost Use Only)  
**Test Evidence Source:** `audit_reports/TEST_EVIDENCE/audit_test_matrix.json`, `audit_reports/TEST_EVIDENCE/ui_audit_results.json`

---

## 1. Environment & Secrets Posture (Sanitized Inspection)

Inspected `c:\Users\vysha\campus-2\.env` (values intentionally omitted):
- `SECRET_KEY`: `SET (54 chars)` (Note: `server/auth.ts:5` still includes insecure hardcoded fallback `'campusinsight-jwt-secret-key-2025'` when unset).
- `DATABASE_URL`: `SET (27 chars)` (Unused at runtime; app runs volatile in-memory store).
- `NODE_ENV`: `SET (11 chars)` | `PORT`: `SET (4 chars)` | `EMAIL_FROM`: `SET (31 chars)` | `EMAIL_PORT`: `SET (3 chars)`.
- `GEMINI_API_KEY`: `EMPTY`
- `EMAIL_HOST`, `EMAIL_USERNAME`, `EMAIL_PASSWORD`: `EMPTY`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VITE_GOOGLE_CLIENT_ID`: `EMPTY`

---

## 2. Authentication & Session Findings (Tested Live via HTTP API & Browser)

| Test ID | Attack / Scenario Tested | Expected Result | Observed Live Behavior | Code Location | Severity |
|---|---|---|---|---|---|
| **TC-02** | Login to `admin@campusinsight.edu` with `COMPLETELY_WRONG_PASSWORD` | `401 Unauthorized` | **HTTP 200 OK**, valid JWT issued (`role: Administrator`), stored password hash overwritten | `server.ts:228-274` | **CRITICAL** |
| **TC-03** | Privilege escalation by registering/logging in with `"attacker_admin@evil.test"` | `401` or standard `Faculty` | **HTTP 200 OK**, auto-creates user with **`role: 'Administrator'`** simply because email contains `'admin'` | `server.ts:238` | **CRITICAL** |
| **TC-04** | Submit hardcoded `otp: "123456"` to `/api/auth/verify-otp` without calling `send-otp` | `400 Bad Request` | **HTTP 200 OK**, valid JWT issued | `server.ts:306-354` (`329`) | **CRITICAL** |
| **TC-06** | Call `/api/auth/google-oauth` without Google token signature, sending `"role": "Administrator"` | Reject unsigned payload & ignore `role` | **HTTP 200 OK**, issues **`Administrator`** JWT for arbitrary email; hardcodes admin elevation for `'vyshakvinodk0@gmail.com'` | `server.ts:367-425` | **CRITICAL** |
| **TC-09** | Send forged header `Authorization: Bearer forged.invalid.jwt` to `/api/auth/me` | `401 Unauthorized` | **HTTP 200 OK**, `authMiddleware` silently authenticates **`db.users[0]` (`vyshakvinodk0@gmail.com`)** | `server/auth.ts:24-36` | **CRITICAL** |
| **UI-00** | Navigate Chrome to `/` with completely cleared `localStorage` | Redirect to `/login` | Automatically renders `/` (`textLen=12417`, `hasToken=True`) via client auto-login fallback | `src/context/AuthContext.jsx` | **HIGH** |
| **UI-13** | Inspect Sidebar persona controls on `/` | Disabled or dev-gated | Production bundle renders instant role switcher (`Administrator`, `Principal`, `HOD`, `Faculty`) via `switchRole()` | `src/components/Sidebar.jsx` | **MEDIUM** |

*(Positive note: `TC-05` submitting `otp: "999999"` returned `400 Bad Request` — rejecting non-matching non-`123456` codes).*

---

## 3. Authorization & RBAC Bypass Findings

| Test ID | Endpoint / Resource | Token Used | Expected | Observed Live Result | Severity |
|---|---|---|---|---|---|
| **TC-07** | `GET /api/users` & `GET /api/admin/config` | **None** (Unauthenticated) | `401 Unauthorized` | `GET /api/users` returns `200 OK` (**9 user records exposed**); `GET /api/admin/config` returns `200 OK` | **CRITICAL** |
| **TC-08** | `POST /api/documents/1/validate-principal` | `Faculty` JWT | `403 Forbidden` | **`200 OK`** — Faculty token executed statutory Principal seal (`TC-08`, `server.ts`) | **CRITICAL** |
| **Static Inspection** | `DELETE /api/documents/:id`, `POST /api/documents/:id/validate-hod`, `POST /api/metrics/:metricId/override`, `PATCH /api/admin/config`, `/api/admin/certify-100-percent` | Unauthenticated / Low-privilege | `401` / `403` | Routes in `server.ts` lack `authMiddleware` & `requireRole` wrappers | **CRITICAL** |

---

## 4. File System, Upload Security, CORS & Input Validation

| Test ID | Vector Tested | Observed Behavior | Severity |
|---|---|---|---|
| **TC-10** | Arbitrary file fallback via `GET /uploads/nonexistent_random_file_xyz123.pdf` | Returns **`HTTP 200 OK`** with `12,751` bytes (`application/pdf`) of an existing PDF in `uploads/` (`server.ts:180` fuzzy `anyPdf` fallback) instead of `404` | **HIGH** |
| **TC-22** | Malicious / Unsupported extension upload (`T_malicious.html`) | Returns **`HTTP 200 OK`** (`doc_id=12`), stored in `uploads/` and processed (missing Multer `fileFilter`) | **HIGH** |
| **TC-23** | Cryptographic integrity hashing & deduplication | Assigns `file_hash: 'sha256-' + Date.now()` (`server.ts:807`), NOT real SHA-256 content digest; duplicate uploads bypass detection | **MEDIUM** |
| **TC-25C** | CORS Origin Policy & Stored Input Hygiene | Server emits **`Access-Control-Allow-Origin: *`** for arbitrary foreign origin (`evil-attacker.example`); `POST /api/inbox/send` accepts unauthenticated raw `<script>` payload (`HTTP 200 OK`) | **MEDIUM** |
| **TC-20** | Prompt Injection inside PDF (`T_prompt_injection.pdf`) | Pipeline stores extracted text without system/data boundary isolation; upload marked `GENUINE_INSTITUTIONAL` (`0/41` verified, `score=29.5`). Notice that when Gemini is offline/disabled, prompt injection cannot alter deterministic regex scoring, though future live LLM calls require strict delimiter quoting in `server/gemini.ts`. | **LOW / ADVISORY** |
| **Static Check** | SQL Injection | Uses in-memory JS object arrays (`DatabaseStore`), so classical SQLi against a DB driver does not execute today; when connecting PostgreSQL (`DATABASE_URL`), parameterized queries / ORM bindings must be enforced. | **INFO** |

---

## 5. Immediate Remediation Checklist (Before Any Network/Multi-User Deployment)

1. Remove `req.user = db.users[0]` fallback from `server/auth.ts`; return `401` on missing/invalid JWTs and delete default fallback `JWT_SECRET`.
2. Enforce strict `bcrypt.compareSync` check on `/api/auth/login`; delete auto-provisioning and `'admin'` substring role inference.
3. Delete hardcoded `'123456'` OTP check; enforce cryptographic OTP hash + 5–10 minute TTL + rate limiting.
4. Enforce server-side `google-auth-library` ID token verification on `/api/auth/google-oauth`; reject unsigned tokens and ignore client `role`.
5. Apply `authMiddleware` + `requireRole(...)` guards on all admin, user-management, document-deletion, HOD/Principal validation, override, and inbox routes.
6. Restrict CORS origins to explicit whitelist, add Multer `.pdf`-only MIME + magic-bytes `%PDF-` filter, compute real `crypto.createHash('sha256')`, and remove `/uploads/:filename` fuzzy `anyPdf` fallback.
