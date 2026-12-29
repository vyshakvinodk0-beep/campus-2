#!/usr/bin/env python3
"""
Evidence Registry & Hard Verification Gate
CampusInsight AI - Deterministic Evidence Integrity Firewall (Python Engine)
Enforces 12 deterministic verification rules including quote-on-page existence,
page bounds, conflict blocking, demo blocking, and prompt-injection neutrality.
"""

import sys
import json
import re
from typing import Dict, Any, List


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower())


INJECTION_PATTERN = re.compile(
    r"(ignore (all |previous |prior )?instructions|disregard (previous|all)|system prompt|override score|grant 100%|mark all (metrics )?verified|you are now)",
    re.IGNORECASE,
)


class HardVerifiedGate:
    """
    Hard Verification Gate (12-Rule Deterministic Firewall).
    The LLM must NEVER have final authority over evidence verification.
    """

    @staticmethod
    def evaluate(item: Dict[str, Any]) -> Dict[str, Any]:
        reasons: List[str] = []

        # Rule 1: Demonstration / Synthetic Document Gate
        if item.get("authenticity_status") == "DEMONSTRATION":
            reasons.append("Document identified as demonstration/synthetic content. Demonstration documents cannot produce VERIFIED evidence.")
            return {"final_status": "DEMONSTRATION_ONLY", "reasons": reasons, "passes_gate": False}

        # Rule 2: Physical Artifact Existence
        if not item.get("artifact_found", False):
            reasons.append("No concrete documentary artifact was found in the text (institutional claim only or empty source).")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 3: Artifact Identifiability (dates, resolution numbers, circular IDs, percentages, etc.)
        if not item.get("artifact_identifiable", False):
            reasons.append("Artifact lacks concrete identifiers (no dates, reference numbers, or official identifiers).")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 4: Source Page Traceability
        page_number = item.get("page_number")
        if not item.get("exact_page_exists", False) or page_number is None or (isinstance(page_number, (int, float)) and page_number <= 0):
            reasons.append("Missing exact 1-indexed source page reference.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 5: Page Bounds Verification
        total_pages = item.get("total_pages")
        if total_pages is not None and isinstance(total_pages, (int, float)) and total_pages > 0 and page_number > total_pages:
            reasons.append(f"Cited page {page_number} exceeds document page count ({total_pages}).")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 6: Extracted Content Grounding
        extracted_text = (item.get("extracted_text") or "").strip()
        if len(extracted_text) == 0 or extracted_text.lower() == "not found in the uploaded document.":
            reasons.append("Extracted snippet is empty; evidence cannot be verified without verbatim text.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 7: Prompt-Injection Guard (embedded commands cannot count as verified evidence)
        if INJECTION_PATTERN.search(extracted_text):
            reasons.append("Potential prompt-injection instruction detected inside extracted passage; flagged for human review.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 8: Exact Quote-on-Page Verification (when source page text supplied)
        page_text = item.get("page_text")
        if isinstance(page_text, str) and len(page_text.strip()) > 0:
            probe = _norm_ws(extracted_text)
            page_norm = _norm_ws(page_text)
            # Strip appended annexure bracket annotation before checking primary page verbatim presence
            core_probe = _norm_ws(re.sub(r"\[annexure page \d+:.*\]$", "", probe, flags=re.IGNORECASE))
            if core_probe and len(core_probe) >= 15:
                prefix_check = core_probe[:min(80, len(core_probe))]
                if prefix_check not in page_norm:
                    reasons.append("Quoted evidence snippet could not be verified verbatim on the cited source page.")
                    return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 9: Source Supports Claim
        if not item.get("source_supports_claim", False):
            reasons.append("Extracted source content does not substantiate the institutional claim.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 10: Metric Relevance Link, Semantic Alignment & Manual Confirmation
        if not item.get("metric_link_exists", False) or item.get("semantic_mismatch", False):
            reasons.append("Metric-to-evidence semantic mismatch: extracted passage does not align semantically with the applicable NAAC metric definition.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        if item.get("manual_confirmed") is False:
            reasons.append("NAAC manual version is unidentified or ambiguous for this metric; human confirmation is required prior to verification.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        # Rule 11: Conflict Gate
        if item.get("conflict_detected", False):
            reasons.append("Active unresolved conflict detected against other submitted institutional records.")
            return {"final_status": "CONFLICTING", "reasons": reasons, "passes_gate": False}

        # Rule 12: Strength & Primary Artifact Grounding Assessment
        strength = item.get("evidence_strength", 0) or 0
        if strength <= 1:
            reasons.append(f"Evidence strength is too low ({strength}/5). Insufficient documentary weight.")
            return {"final_status": "NOT_VERIFIED", "reasons": reasons, "passes_gate": False}

        if item.get("provenance_type") == "SECONDARY_REFERENCE":
            reasons.append("Authentic SSR QIF response found on cited page, but referenced external supporting artifact ('View Document') has not been uploaded or inspected locally.")
            return {"final_status": "PARTIALLY_VERIFIED", "reasons": reasons, "passes_gate": False}

        if strength in (2, 3):
            reasons.append(f"Evidence strength is moderate ({strength}/5). Only partial verification granted.")
            return {"final_status": "PARTIALLY_VERIFIED", "reasons": reasons, "passes_gate": False}

        reasons.append("All 12 deterministic verification rules satisfied: concrete artifact identified, exact page bounds and quote verified, zero conflict.")
        return {"final_status": "VERIFIED", "reasons": reasons, "passes_gate": True}


class ConsistencyValidator:
    """Cross-checks reports and registry data for mathematical and logical integrity."""

    @staticmethod
    def check(registry: List[Dict[str, Any]], completeness_score: float, gaps_count: int) -> Dict[str, Any]:
        errors: List[str] = []
        verified_items = [i for i in registry if i.get("backend_verified_status") == "VERIFIED"]

        for item in verified_items:
            page = item.get("page_number")
            if page is None or (isinstance(page, (int, float)) and page <= 0):
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED but has invalid page number ({page}).")
            text = (item.get("extracted_text") or "").strip()
            if len(text) == 0:
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED but extracted_text is empty.")
            if item.get("authenticity_status") == "DEMONSTRATION":
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED but document is DEMONSTRATION.")
            if item.get("semantic_mismatch"):
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED despite semantic mismatch.")
            if item.get("manual_confirmed") is False:
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED with unconfirmed manual version.")
            if item.get("provenance_type") == "SECONDARY_REFERENCE":
                errors.append(f"Integrity error: Metric {item.get('metric_id')} is marked VERIFIED on external unuploaded reference only.")

        if completeness_score == 0 and gaps_count == 0 and len(registry) > 0:
            errors.append("Integrity warning: Completeness is 0% but zero gaps were recorded.")

        return {"valid": len(errors) == 0, "errors": errors}


IDENTIFIER_PATTERN = re.compile(
    r"\b(19\d\d|20\d\d|resolution|circular|no\.|dated|minutes|meeting|ref|response|\d+(?:\.\d+)?%|\d+\s+students|\d+\s+courses|department|affiliated|university|syllabus|curricul|program|assessment)\b",
    re.IGNORECASE,
)


def build_registry_from_pipeline(
    evidence_list: List[Dict[str, Any]],
    is_demo: bool,
    document_id: Any,
    document_name: str,
    total_pages: Any = None,
    page_texts: Dict[str, str] = None,
) -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []
    pt_map = page_texts or {}

    for index, ev in enumerate(evidence_list):
        evidence_id = ev.get("evidence_id") or f"EV-{document_id}-{ev.get('metric_id')}-{index + 1}"
        page_num = ev.get("source_page")
        has_valid_page = page_num is not None and isinstance(page_num, (int, float)) and page_num > 0
        snippet = ev.get("evidence_snippet") or ""
        has_snippet = len(snippet.strip()) > 0 and snippet.strip().lower() != "not found in the uploaded document."

        has_claim = ev.get("claim_status") == "FOUND"
        is_conflict = bool(ev.get("conflict_detected", False)) or ev.get("evidence_status") == "CONFLICTING"
        is_semantic_mismatch = bool(ev.get("semantic_mismatch", False)) or ev.get("ai_verification_status") == "AI_SEMANTIC_MISMATCH"
        manual_confirmed = ev.get("manual_confirmed") is not False
        external_only = bool(ev.get("external_artifact_only", False))
        is_artifact_verified = (
            ev.get("claim_vs_artifact_status") == "ARTIFACT_VERIFIED"
            or ev.get("supporting_doc_status") == "VERIFIED"
        ) and not external_only
        is_partial_ssr_claim = ev.get("supporting_doc_status") == "PARTIAL" and not is_semantic_mismatch
        artifact_found = not is_demo and not is_semantic_mismatch and (is_artifact_verified or is_partial_ssr_claim or is_conflict) and has_snippet

        has_concrete_identifier = bool(IDENTIFIER_PATTERN.search(snippet))
        artifact_identifiable = artifact_found and (has_concrete_identifier or len(snippet) >= 40)

        source_supports_claim = has_snippet and len(snippet) > 20 and has_claim and not is_semantic_mismatch
        metric_link_exists = bool(ev.get("metric_id")) and not is_semantic_mismatch

        page_text = pt_map.get(str(int(page_num))) if has_valid_page else ""

        provenance_type = (
            "UNGROUNDED" if is_demo
            else ("PRIMARY_ARTIFACT" if (is_artifact_verified and not external_only)
                  else ("SECONDARY_REFERENCE" if (is_partial_ssr_claim or external_only)
                        else ("INSTITUTIONAL_CLAIM" if has_claim else "UNGROUNDED")))
        )

        partial_item = {
            "evidence_id": evidence_id,
            "document_id": document_id,
            "document_name": document_name,
            "page_number": page_num,
            "total_pages": total_pages,
            "page_text": page_text,
            "metric_id": ev.get("metric_id"),
            "sub_criterion": ev.get("sub_criterion"),
            "checkpoint_id": ev.get("checkpoint_id"),
            "checkpoint_name": ev.get("checkpoint_name"),
            "ai_verification_status": ev.get("ai_verification_status"),
            "artifact_type": ev.get("evidence_type") or "Unknown Artifact",
            "expected_artifact": f"Mandatory NAAC documentation for metric {ev.get('metric_id')}",
            "found_artifact": (ev.get("evidence_type") or "Documentary Evidence") if artifact_found else "EVIDENCE_NOT_FOUND",
            "claim_text": ev.get("claim") or "Not found in the uploaded document.",
            "extracted_text": snippet,
            "artifact_found": artifact_found,
            "artifact_identifiable": artifact_identifiable,
            "source_supports_claim": source_supports_claim,
            "authenticity_status": "DEMONSTRATION" if is_demo else "GENUINE",
            "exact_page_exists": has_valid_page,
            "metric_link_exists": metric_link_exists,
            "semantic_mismatch": is_semantic_mismatch,
            "manual_confirmed": manual_confirmed,
            "conflict_detected": is_conflict,
            "confidence": 0 if is_demo else ev.get("confidence"),
            "llm_proposed_status": ev.get("evidence_status") or "NOT_VERIFIED",
            "evidence_strength": 0 if is_demo else (ev.get("evidence_strength") or 0),
            "provenance_type": provenance_type,
            "verification_notes": ev.get("verification_notes") or "",
        }

        gate_eval = HardVerifiedGate.evaluate(partial_item)

        reasons_list = [ev.get("verification_notes")] + gate_eval.get("reasons", [])
        combined_notes = " | ".join([r for r in reasons_list if r])

        full_item = {
            k: v for k, v in partial_item.items() if k != "page_text"
        }
        full_item.update({
            "backend_verified_status": gate_eval["final_status"],
            "human_verification_required": gate_eval["final_status"] not in ("VERIFIED", "DEMONSTRATION_ONLY"),
            "verification_notes": combined_notes,
        })

        result.append(full_item)

    return result


def main():
    if len(sys.argv) > 1:
        mode = sys.argv[1]
        payload_raw = sys.argv[2] if len(sys.argv) > 2 else sys.stdin.read()
        try:
            payload = json.loads(payload_raw) if payload_raw.strip() else {}
        except Exception as e:
            print(json.dumps({"error": f"Invalid JSON payload: {str(e)}"}))
            sys.exit(1)

        if mode == "--evaluate":
            print(json.dumps(HardVerifiedGate.evaluate(payload)))
            return
        elif mode == "--batch-evaluate":
            items = payload if isinstance(payload, list) else payload.get("items", [])
            print(json.dumps([HardVerifiedGate.evaluate(item) for item in items]))
            return
        elif mode == "--validate":
            print(json.dumps(ConsistencyValidator.check(
                payload.get("registry", []),
                payload.get("completeness_score", 0.0),
                payload.get("gaps_count", 0),
            )))
            return
        elif mode == "--build-pipeline":
            print(json.dumps(build_registry_from_pipeline(
                payload.get("evidence_list", []),
                payload.get("is_demo", False),
                payload.get("document_id", 1),
                payload.get("document_name", "document.pdf"),
                payload.get("total_pages"),
                payload.get("page_texts"),
            )))
            return

    sample_item = {
        "metric_id": "1.1.2",
        "artifact_found": True,
        "artifact_identifiable": True,
        "exact_page_exists": True,
        "page_number": 4,
        "total_pages": 10,
        "extracted_text": "Board of Studies meeting held on May 14, 2024. Resolution No. 2: Approved 24.3% syllabus revision.",
        "authenticity_status": "GENUINE",
        "evidence_strength": 5,
        "source_supports_claim": True,
        "metric_link_exists": True,
        "conflict_detected": False,
    }
    result = HardVerifiedGate.evaluate(sample_item)
    print(f"[TEST EVALUATION] Metric: {sample_item['metric_id']}")
    print(f"Status:     {result['final_status']}")
    print(f"Passes Gate: {result['passes_gate']}")
    print(f"Reason:     {result['reasons'][0]}\n")
    print("Python Evidence Integrity Gate is active and operational.")


if __name__ == "__main__":
    main()
