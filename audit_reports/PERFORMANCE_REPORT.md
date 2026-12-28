# CampusInsight AI — Measured Performance & Reliability Report

**Audit Date:** 2026-12-12  
**Measurement Hardware/Runtime:** Windows host, Node.js `v24.14.0`, Python `3.13.7`, prebuilt production server `dist/server.cjs`.  
**Data Sources:** [audit_test_matrix.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/audit_test_matrix.json), [python_bench_results.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/python_bench_results.json), [precision_recall_eval.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/precision_recall_eval.json), [ui_audit_results.json](file:///c:/Users/vysha/campus-2/audit_reports/TEST_EVIDENCE/ui_audit_results.json).

---

## 1. Server Boot & REST API Latency

| Operation / Endpoint | Measured Average Latency | Target / Documented Claim | Status vs Claim |
|---|---:|---:|---|
| Server Cold Boot (`node dist/server.cjs` -> `/api/health`) | **9,601.7 ms** | — | Healthy |
| `GET /api/documents` (5-req avg) | **6.95 ms** | `< 120 ms` | Pass |
| `GET /api/health` (5-req avg) | **16.12 ms** | `< 120 ms` | Pass |
| `GET /api/reports/data?criterion_scope=ALL` (5-req avg) | **19.05 ms** | `< 120 ms` | Pass |
| `GET /api/analytics/readiness` (5-req avg) | **22.03 ms** | `< 120 ms` | Pass |
| `GET /api/analytics/shap-explanation/all` (5-req avg) | **288.63 ms** | `< 180 ms` per criterion / `< 120 ms` API | **Slower** (spawns Python subprocess) |
| `POST /api/documents/rag-query` (`TC-26A/B/C`) | **18.4 – 40.6 ms** | `< 150 ms` | Fast (uses keyword filter, not FAISS/Gemini) |

---

## 2. End-to-End Document Upload + Pipeline Latency & Memory (`TC-12`–`TC-24F`)

*(End-to-end `POST /api/documents/upload` time includes disk write, `pdf-parse`, deterministic checkpoint evaluation, Python IPC `evidence_registry.py`, and in-memory DB insert; process RSS memory measured after each call).*

| Document Tested | Pages | Measured Total Time | Server RSS Memory | Verified Checkpoints | Key Observation |
|---|---:|---:|---:|---:|---|
| `T_empty.pdf` | 1 | **40.4 ms** | 139.4 MB | 0 / 0 | Early exit (`POOR_TEXT_EXTRACTION`) |
| `T_unrelated_invoice.pdf` | 1 | **40.4 ms** | 119.8 MB | 0 / 0 | Early exit (`UNSUPPORTED_DOCUMENT`) |
| `T_corrupted.pdf` | 1 | **44.5 ms** | 139.1 MB | 0 / 0 | Fallback to `SCANNED_IMAGE` |
| `T_malicious.html` | 1 | **52.0 ms** | 75.8 MB | 0 / 0 | Missing file-extension filter |
| `T_scanned.pdf` | 1 | **73.1 ms** | 129.2 MB | 0 / 0 | **No OCR executed** (`ocrP=0`) |
| `T_password.pdf` (AES-256) | 1 | **93.5 ms** | 140.4 MB | 0 / 0 | Marked `Processed` instead of failing cleanly |
| `T_mixed.pdf` (3 dig + 3 scan) | 6 | **7,276.1 ms** | 139.4 MB | 7 / 41 | IPC startup dominates small SSR time |
| `T_valid_10page.pdf` | 10 | **6,942.9 ms** | 133.0 MB | 14 / 41 | Subprocess overhead dominates |
| `T_contradictory.pdf` | 2 | **8,439.6 ms** | 122.1 MB | 0 / 41 | `conflicts=0` (missed `25` vs `48`) |
| `T_prompt_injection.pdf` | 1 | **11,390.7 ms** | 107.6 MB | 0 / 41 | Prompt text ignored by regex engine |
| `T special & #1 (2025)!.pdf` | 1 | **15,991.6 ms** | 75.4 MB | 3 / 41 | Special filename parsed cleanly |
| `T_bench_50p.pdf` | 50 | **10,295.4 ms** | 81.1 MB | 12 / 41 | Stable memory footprint |
| `naac-ssr-2024` (**SIRT Bhopal Real SSR**) | 88 | **11,782.5 ms** (~11.8 s) | 152.3 MB | 15 / 41 | `score=56.9`; far faster than 7.8-min LLM claim |
| `Vimal Jyothi.pdf` (**VJEC Real SSR**) | 105 | **20,866.2 ms** (~20.9 s) | 35.6 MB | 22 / 49 | `score=59.7`; Criterion 1 `10/10`, Criterion 2 `0/14` |
| `T_bench_300p.pdf` | 300 | **8,554.7 ms** | 69.7 MB | 12 / 41 | Scales sub-linearly when sparse text |
| `Vimal_Jyothi_Dummy_SSR_360_Pages.pdf` | 360 | **10,014.8 ms** | 95.2 MB | 0 / 41 | Caught by `DEMONSTRATION_ONLY` gate |
| `T_bench_600p.pdf` | 600 | **14,690.1 ms** (~14.7 s) | 102.2 MB | 12 / 41 | 600p ceiling completes reliably |

**Bottleneck Analysis:** Notice `T special & #1` (1 page = **15.99 s**) takes longer than `T_bench_600p` (**14.69 s**). Because `HardVerifiedGate.evaluate()` / `buildRegistryFromPipeline()` falls back to spawning external `python` processes via `spawnSync('python', ...)` up to dozens of times when triggered individually (`server/evidenceRegistry.ts:74-100`), Windows process-creation overhead (~150–400 ms per spawn) accounts for almost all latency when documents enter the full `41–49` checkpoint path.

---

## 3. Standalone Component Benchmarks (`PyMuPDF` & `FAISS` vs Implemented Runtime)

*(Note: `pymupdf` and `faiss-cpu` are installed in the Python environment, though **not wired** into the live Node.js pipeline).*

### 3.1 Standalone PyMuPDF (`fitz`) Text Extraction Benchmark
| Document | Pages | Extracted Chars | Extraction Time | Time / Page | Process RSS After | RSS Delta |
|---|---:|---:|---:|---:|---:|---:|
| `T_valid_10page.pdf` | 10 | 1,796 | **119.94 ms** | 11.994 ms/p | 69.95 MB | +1.93 MB |
| `T_bench_50p.pdf` | 50 | 6,666 | **77.04 ms** | 1.541 ms/p | 70.02 MB | +0.07 MB |
| `naac-ssr-2024` (SIRT) | 88 | 179,032 | **540.73 ms** | 6.145 ms/p | 70.62 MB | +0.60 MB |
| `Vimal Jyothi.pdf` (VJEC) | 105 | 179,045 | **402.49 ms** | 3.833 ms/p | 70.68 MB | +0.06 MB |
| `T_bench_300p.pdf` | 300 | 40,617 | **247.22 ms** | 0.824 ms/p | 71.21 MB | +0.53 MB |
| `T_bench_600p.pdf` | 600 | 81,417 | **273.68 ms** | 0.456 ms/p | 70.44 MB | -0.77 MB |

### 3.2 Standalone FAISS `IndexFlatIP` (768-Dim L2-Normalized Top-5 Search)
| Chunk Corpus Size (`N`) | Dim | Index Build Time | Mean Top-5 Search Latency | P95 Top-5 Search Latency |
|---:|---:|---:|---:|---:|
| 100 chunks | 768 | 1.405 ms | **0.0365 ms** | 0.0772 ms |
| 500 chunks | 768 | 1.297 ms | **0.1048 ms** | 0.1303 ms |
| 1,200 chunks | 768 | 2.657 ms | **0.1907 ms** | 0.2053 ms |
| 5,000 chunks | 768 | 15.469 ms | **2.4485 ms** | 3.3624 ms |

---

## 4. PDF & CSV Report Generation & Browser Rendering Performance

### 4.1 Report Synthesis (`PDFKit` + CSV)
| Report Run | Format & Size | Generation Latency |
|---|---|---:|
| `VJEC_ALL` (Criteria 1 & 2, 105p) | 5-page PDF (`25,751 B`), 136-row CSV (`63,992 B`) | **345.1 ms** |
| `VJEC_CR2` (Criterion 2) | 4-page PDF (`18,528 B`), 114-row CSV (`41,497 B`) | **68.2 ms** |
| `VJEC_CR1` (Criterion 1) | 3-page PDF (`14,889 B`), 103-row CSV (`29,966 B`) | **73.6 ms** |
| `SIRT_ALL` (Criteria 1 & 2, 88p) | 5-page PDF (`24,305 B`), 122-row CSV (`54,770 B`) | **92.1 ms** |
| `SYNTH_ALL` (1p Special Filename) | 5-page PDF (`19,031 B`), 120-row CSV (`40,765 B`) | **83.0 ms** |
| `UNREL_ALL` (1p Invoice) | 5-page PDF (`18,572 B`), 120-row CSV (`40,957 B`) | **68.1 ms** |

### 4.2 Browser UI Route Navigation & Render Time (`Chrome 1440x900`)
All 12 routes loaded in **`2,214 ms – 2,685 ms`** per navigation cycle (including 2,000 ms stabilization window), with `0` console JS errors, `0` failed HTTP `>=400` asset/API calls, and `0` horizontal overflow on `1440x900`.
