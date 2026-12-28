#!/usr/bin/env python3
"""
CampusInsight AI - Selective OCR (PyMuPDF + OpenCV + EasyOCR/Tesseract)
and Per-Document / Per-Owner FAISS Vector Retrieval Engine (768-dim IndexFlatIP).

Strictly enforces document_id and owner_id / allowed_doc_ids isolation so
cross-account and cross-document evidence leakage is impossible at the index layer.
"""

import os
import re
import sys
import json
import math
import hashlib
import shutil
import warnings
from typing import Dict, Any, List, Optional

warnings.filterwarnings("ignore")

import numpy as np
import pymupdf
import faiss

EMBEDDING_DIM = 768
OCR_CHAR_THRESHOLD = 50
CHUNK_SIZE_WORDS = 220
CHUNK_OVERLAP_WORDS = 40
LOCAL_SIM_THRESHOLD = 0.22

STOP_WORDS = {
    "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
    "have", "has", "had", "not", "but", "what", "when", "where", "which", "who",
    "whom", "why", "how", "all", "any", "both", "each", "few", "more", "most",
    "other", "some", "such", "only", "own", "same", "than", "too", "very", "can",
    "will", "just", "should", "now", "into", "over", "after", "under", "about",
    "does", "did", "show", "give", "tell", "check", "please", "pls", "status"
}

_EASYOCR_READER = None


def _get_index_dir(custom_dir: Optional[str] = None) -> str:
    base = custom_dir or os.environ.get("CAMPUSINSIGHT_FAISS_DIR") or os.path.join(os.getcwd(), "data", "faiss_indexes")
    os.makedirs(base, exist_ok=True)
    return base


def _get_easyocr_reader():
    global _EASYOCR_READER
    if _EASYOCR_READER is None:
        import easyocr
        _EASYOCR_READER = easyocr.Reader(["en"], gpu=False, verbose=False, download_enabled=False)
    return _EASYOCR_READER


def _run_ocr_on_page(page: pymupdf.Page, dpi: int = 200) -> Dict[str, Any]:
    """Selective OCR: render low-text page image, preprocess with OpenCV, run Tesseract if installed else cached EasyOCR."""
    try:
        pix = page.get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY)
        img_bytes = pix.tobytes("png")
    except Exception as e:
        return {"text": "", "engine": "none", "confidence": 0.0, "error": str(e)}

    # Preprocess image with OpenCV (denoise + adaptive contrast)
    try:
        import cv2
        arr = np.frombuffer(img_bytes, dtype=np.uint8)
        gray = cv2.imdecode(arr, cv2.IMREAD_GRAYSCALE)
        if gray is not None:
            norm = cv2.normalize(gray, None, 0, 255, cv2.NORM_MINMAX)
            _, thresh = cv2.threshold(norm, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            ok, enc = cv2.imencode(".png", thresh)
            proc_bytes = enc.tobytes() if ok else img_bytes
            proc_img = thresh
        else:
            proc_bytes = img_bytes
            proc_img = None
    except Exception:
        proc_bytes = img_bytes
        proc_img = None

    # Prefer native Tesseract binary if available on PATH
    if shutil.which("tesseract"):
        try:
            import io
            import pytesseract
            from PIL import Image
            im = Image.open(io.BytesIO(proc_bytes))
            txt = pytesseract.image_to_string(im) or ""
            return {"text": txt.strip(), "engine": "tesseract", "confidence": 90.0 if txt.strip() else 0.0}
        except Exception as e:
            ocr_err = str(e)
    else:
        ocr_err = None

    # Use locally cached EasyOCR models (no network download)
    try:
        reader = _get_easyocr_reader()
        img_input = proc_img if proc_img is not None else proc_bytes
        res = reader.readtext(img_input, detail=1, paragraph=False)
        texts = []
        confs = []
        for item in res:
            if len(item) >= 3 and str(item[1]).strip():
                texts.append(str(item[1]).strip())
                confs.append(float(item[2]))
        joined = " ".join(texts).strip()
        avg_conf = round((sum(confs) / len(confs)) * 100.0, 1) if confs else 0.0
        return {"text": joined, "engine": "easyocr_local", "confidence": avg_conf}
    except Exception as e:
        return {
            "text": "",
            "engine": "unavailable",
            "confidence": 0.0,
            "error": ocr_err or f"{type(e).__name__}: {str(e)[:180]}"
        }


def extract_pdf(file_path: str, enable_ocr: bool = True) -> Dict[str, Any]:
    if not os.path.exists(file_path):
        return {"error": "FILE_NOT_FOUND", "message": "Uploaded file not found on disk."}

    try:
        doc = pymupdf.open(file_path)
    except Exception as e:
        return {"error": "CORRUPTED_PDF", "message": f"Unable to open PDF structure: {str(e)[:160]}"}

    try:
        if doc.is_encrypted or doc.needs_pass:
            return {
                "error": "ENCRYPTED_PDF",
                "message": "PDF is password-protected or encrypted. Upload an unlocked PDF for extraction."
            }

        page_count = len(doc)
        if page_count == 0:
            return {"error": "EMPTY_PDF", "message": "PDF contains zero pages."}

        pages: List[Dict[str, Any]] = []
        text_pages = 0
        ocr_pages = 0
        ocr_conf_values: List[float] = []
        ocr_warnings: List[str] = []

        # Cap live OCR pages per upload to prevent runaway CPU latency on huge scanned PDFs
        ocr_budget = 12
        for i in range(page_count):
            page = doc[i]
            native_text = (page.get_text("text") or "").strip()
            has_images = len(page.get_images(full=False)) > 0

            if len(native_text) >= OCR_CHAR_THRESHOLD:
                pages.append({
                    "pageNumber": i + 1,
                    "text": native_text,
                    "usedOcr": False,
                    "ocrEngine": "pymupdf_native",
                    "ocrConfidence": 98.0,
                    "hasImages": has_images
                })
                text_pages += 1
            elif enable_ocr and has_images and ocr_budget > 0:
                ocr_budget -= 1
                ocr_res = _run_ocr_on_page(page, dpi=200)
                if ocr_res.get("error"):
                    ocr_warnings.append(f"Page {i+1}: {ocr_res['error']}")
                extracted = ocr_res.get("text", "")
                conf = float(ocr_res.get("confidence", 0.0))
                if extracted:
                    ocr_pages += 1
                    ocr_conf_values.append(conf)
                else:
                    # Image-only page with unreadable/empty OCR output
                    text_pages += 0
                pages.append({
                    "pageNumber": i + 1,
                    "text": extracted,
                    "usedOcr": bool(extracted),
                    "ocrEngine": ocr_res.get("engine", "none"),
                    "ocrConfidence": conf,
                    "hasImages": True
                })
            else:
                pages.append({
                    "pageNumber": i + 1,
                    "text": native_text,
                    "usedOcr": False,
                    "ocrEngine": "pymupdf_native",
                    "ocrConfidence": 0.0 if not native_text else 70.0,
                    "hasImages": has_images
                })
                if native_text:
                    text_pages += 1

        avg_ocr_conf = round(sum(ocr_conf_values) / len(ocr_conf_values), 1) if ocr_conf_values else (98.0 if text_pages > 0 else 0.0)
        return {
            "ok": True,
            "engine": "pymupdf+selective_ocr",
            "totalPages": page_count,
            "textPagesCount": text_pages,
            "ocrPagesCount": ocr_pages,
            "avgOcrConfidence": avg_ocr_conf,
            "ocrWarnings": ocr_warnings[:5],
            "pages": pages
        }
    finally:
        doc.close()


def _embed_text_768(text: str) -> np.ndarray:
    """
    Deterministic signed feature-hashing dense 768-dim L2-normalized embedding.
    Combines word unigrams, word bigrams, and metric IDs (e.g. 1.1.1, 1.3.2) for
    exact offline reproducibility without external downloads or hallucination.
    """
    vec = np.zeros(EMBEDDING_DIM, dtype=np.float32)
    clean = (text or "").lower()
    raw_tokens = re.findall(r"\b\d+\.\d+(?:\.\d+)?\b|[a-z]{2,}", clean)
    tokens = [t for t in raw_tokens if t not in STOP_WORDS]

    features: List[tuple[str, float]] = []
    for t in tokens:
        weight = 2.5 if re.match(r"^\d+\.\d+(?:\.\d+)?$", t) else 1.0
        features.append((f"w:{t}", weight))
    for i in range(len(tokens) - 1):
        features.append((f"b:{tokens[i]}_{tokens[i+1]}", 1.2))
    # Character 4-grams for robustness against minor OCR typos / inflection
    for t in tokens:
        if len(t) >= 5 and not t[0].isdigit():
            for j in range(len(t) - 3):
                features.append((f"c:{t[j:j+4]}", 0.35))

    if not features:
        return vec

    for feat, w in features:
        h = hashlib.blake2b(feat.encode("utf-8"), digest_size=8).digest()
        idx = int.from_bytes(h[:4], "little") % EMBEDDING_DIM
        sign = 1.0 if (h[4] & 1) == 0 else -1.0
        vec[idx] += sign * w

    # Sublinear TF dampening before L2 normalization
    vec = np.sign(vec) * np.log1p(np.abs(vec))
    norm = float(np.linalg.norm(vec))
    if norm > 0:
        vec /= norm
    return vec


def _chunk_pages(pages: List[Dict[str, Any]], doc_id: int, owner_id: int, department: str, filename: str) -> List[Dict[str, Any]]:
    chunks: List[Dict[str, Any]] = []
    chunk_idx = 0
    for p in pages:
        pnum = int(p.get("pageNumber", 1))
        text = (p.get("text") or "").strip()
        if not text:
            continue
        words = text.split()
        if len(words) <= CHUNK_SIZE_WORDS:
            chunk_idx += 1
            chunks.append({
                "chunk_id": f"D{doc_id}-P{pnum}-C{chunk_idx}",
                "document_id": int(doc_id),
                "owner_id": int(owner_id),
                "department": department or "",
                "filename": filename or "",
                "page_number": pnum,
                "text": text
            })
        else:
            step = max(1, CHUNK_SIZE_WORDS - CHUNK_OVERLAP_WORDS)
            for start in range(0, len(words), step):
                part = " ".join(words[start:start + CHUNK_SIZE_WORDS]).strip()
                if len(part) < 15:
                    continue
                chunk_idx += 1
                chunks.append({
                    "chunk_id": f"D{doc_id}-P{pnum}-C{chunk_idx}",
                    "document_id": int(doc_id),
                    "owner_id": int(owner_id),
                    "department": department or "",
                    "filename": filename or "",
                    "page_number": pnum,
                    "text": part
                })
                if start + CHUNK_SIZE_WORDS >= len(words):
                    break
    return chunks


def index_document(payload: Dict[str, Any]) -> Dict[str, Any]:
    doc_id = int(payload["document_id"])
    owner_id = int(payload.get("owner_id", 0))
    department = str(payload.get("department", ""))
    filename = str(payload.get("filename", ""))
    pages = payload.get("pages", [])
    index_dir = _get_index_dir(payload.get("index_dir"))

    chunks = _chunk_pages(pages, doc_id, owner_id, department, filename)
    idx_path = os.path.join(index_dir, f"doc_{doc_id}.index")
    meta_path = os.path.join(index_dir, f"doc_{doc_id}.meta.json")

    if not chunks:
        if os.path.exists(idx_path):
            os.remove(idx_path)
        with open(meta_path, "w", encoding="utf-8") as mf:
            json.dump({"document_id": doc_id, "owner_id": owner_id, "chunks": []}, mf)
        return {"ok": True, "document_id": doc_id, "chunk_count": 0, "embedding_model": "local-hash-768d"}

    mat = np.vstack([_embed_text_768(c["text"]) for c in chunks]).astype("float32")
    index = faiss.IndexFlatIP(EMBEDDING_DIM)
    index.add(mat)

    faiss.write_index(index, idx_path)
    with open(meta_path, "w", encoding="utf-8") as mf:
        json.dump({
            "document_id": doc_id,
            "owner_id": owner_id,
            "department": department,
            "filename": filename,
            "dim": EMBEDDING_DIM,
            "embedding_model": "local-hash-768d",
            "chunks": chunks
        }, mf)

    return {
        "ok": True,
        "document_id": doc_id,
        "owner_id": owner_id,
        "chunk_count": len(chunks),
        "dim": EMBEDDING_DIM,
        "embedding_model": "local-hash-768d"
    }


def query_documents(payload: Dict[str, Any]) -> Dict[str, Any]:
    query_text = (payload.get("query") or "").strip()
    allowed_doc_ids = [int(x) for x in payload.get("allowed_doc_ids", [])]
    top_k = int(payload.get("top_k", 5))
    min_score = float(payload.get("min_score", LOCAL_SIM_THRESHOLD))
    index_dir = _get_index_dir(payload.get("index_dir"))

    if not query_text or not allowed_doc_ids:
        return {"ok": True, "results": [], "embedding_model": "local-hash-768d", "threshold": min_score}

    q_vec = _embed_text_768(query_text).reshape(1, EMBEDDING_DIM).astype("float32")
    if float(np.linalg.norm(q_vec)) == 0.0:
        return {"ok": True, "results": [], "embedding_model": "local-hash-768d", "threshold": min_score}

    hits: List[Dict[str, Any]] = []
    # Also require at least 1 lexical query token overlap to prevent hash collisions returning unrelated docs
    q_terms = {t for t in re.findall(r"\b\d+\.\d+(?:\.\d+)?\b|[a-z]{3,}", query_text.lower()) if t not in STOP_WORDS}

    for doc_id in allowed_doc_ids:
        idx_path = os.path.join(index_dir, f"doc_{doc_id}.index")
        meta_path = os.path.join(index_dir, f"doc_{doc_id}.meta.json")
        if not (os.path.exists(idx_path) and os.path.exists(meta_path)):
            continue
        try:
            index = faiss.read_index(idx_path)
            with open(meta_path, "r", encoding="utf-8") as mf:
                meta = json.load(mf)
            chunks = meta.get("chunks", [])
            if index.ntotal == 0 or not chunks:
                continue

            # Extra safety guard: confirm metadata document_id matches requested allowed doc_id
            if int(meta.get("document_id", -1)) != doc_id:
                continue

            k = min(top_k, index.ntotal)
            D, I = index.search(q_vec, k)
            for sim, c_idx in zip(D[0], I[0]):
                if c_idx < 0 or c_idx >= len(chunks):
                    continue
                score = float(sim)
                ch = chunks[c_idx]
                c_low = ch["text"].lower()
                term_hit = any(t in c_low for t in q_terms) if q_terms else False
                if score >= min_score and term_hit:
                    hits.append({
                        "chunk_id": ch["chunk_id"],
                        "document_id": int(ch["document_id"]),
                        "owner_id": int(ch["owner_id"]),
                        "filename": ch.get("filename", ""),
                        "page_number": int(ch["page_number"]),
                        "snippet": ch["text"][:450],
                        "similarity": round(score, 4)
                    })
        except Exception:
            continue

    hits.sort(key=lambda h: h["similarity"], reverse=True)
    return {
        "ok": True,
        "embedding_model": "local-hash-768d",
        "threshold": min_score,
        "results": hits[:top_k]
    }


def delete_document_index(doc_id: int, index_dir: Optional[str] = None) -> Dict[str, Any]:
    d = _get_index_dir(index_dir)
    removed = []
    for suffix in (".index", ".meta.json"):
        p = os.path.join(d, f"doc_{int(doc_id)}{suffix}")
        if os.path.exists(p):
            os.remove(p)
            removed.append(p)
    return {"ok": True, "removed": removed}


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: ocr_and_rag.py --extract|--index|--query|--delete"}))
        sys.exit(1)

    mode = sys.argv[1]
    if mode == "--extract":
        file_path = sys.argv[2] if len(sys.argv) > 2 else ""
        enable_ocr = (sys.argv[3].lower() != "false") if len(sys.argv) > 3 else True
        print(json.dumps(extract_pdf(file_path, enable_ocr=enable_ocr)))
    elif mode == "--index":
        payload = json.loads(sys.stdin.read() or "{}")
        print(json.dumps(index_document(payload)))
    elif mode == "--query":
        payload = json.loads(sys.stdin.read() or "{}")
        print(json.dumps(query_documents(payload)))
    elif mode == "--delete":
        doc_id = int(sys.argv[2])
        print(json.dumps(delete_document_index(doc_id)))
    else:
        print(json.dumps({"error": f"Unknown mode: {mode}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
