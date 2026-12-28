#!/usr/bin/env python3
"""
CampusInsight AI - Exact Game-Theoretic Shapley (SHAP) Analytics Engine.
Computes exact 2^5 = 32 coalition Shapley values over the five readiness factors:
    f(x) = 0.35*C + 0.25*M + 0.20*G + 0.10*Q + 0.10*K
Zero hardcoded institutional facts or fabricated numbers.
"""

import sys
import json
import math
from typing import Dict, Any, List

FEATURES = [
    ("completeness", "Evidence Completeness (C)", 0.35),
    ("relevance", "Semantic Match Relevance (M)", 0.25),
    ("humanValidation", "Human Governance (G)", 0.20),
    ("docQuality", "Document & OCR Quality (Q)", 0.10),
    ("consistency", "Evidentiary Consistency (K)", 0.10),
]


def _coalition_value(subset_mask: int, x: List[float], b: List[float], w: List[float]) -> float:
    total = 0.0
    for j in range(len(w)):
        val = x[j] if (subset_mask & (1 << j)) else b[j]
        total += w[j] * val
    return total


def compute_exact_shapley(factors: Dict[str, float], baseline: float = 0.0, label: str = "Portfolio") -> Dict[str, Any]:
    """
    Exact Shapley value enumeration across all 2^5 = 32 subsets.
    Guarantees local accuracy: base_value + sum(shap_value) == predicted_score within <= 1e-4.
    """
    n = len(FEATURES)
    w = [f[2] for f in FEATURES]
    x = [max(0.0, min(100.0, float(factors.get(f[0], 0.0)))) for f in FEATURES]
    b = [max(0.0, min(100.0, float(factors.get(f"{f[0]}_baseline", baseline)))) for f in FEATURES]

    fact_n = math.factorial(n)
    shap_values: List[float] = []
    subsets_evaluated = 1 << n  # 32 for 5 factors

    for i in range(n):
        phi = 0.0
        for mask in range(subsets_evaluated):
            if mask & (1 << i):
                continue
            s = bin(mask).count("1")
            coeff = (math.factorial(s) * math.factorial(n - s - 1)) / fact_n
            v_without = _coalition_value(mask, x, b, w)
            v_with = _coalition_value(mask | (1 << i), x, b, w)
            phi += coeff * (v_with - v_without)
        shap_values.append(round(phi, 4))

    base_val = round(_coalition_value(0, x, b, w), 2)
    predicted_val = round(_coalition_value(subsets_evaluated - 1, x, b, w), 2)
    sum_shap = round(sum(shap_values), 4)
    efficiency_error = round(abs((base_val + sum_shap) - predicted_val), 6)

    contributions: List[Dict[str, Any]] = []
    pos_sum = 0.0
    neg_sum = 0.0
    for i, (key, title, weight) in enumerate(FEATURES):
        sv = round(shap_values[i], 2)
        if sv >= 0:
            pos_sum += sv
        else:
            neg_sum += abs(sv)
        contributions.append({
            "key": key,
            "feature": title,
            "weight": weight,
            "raw_score": round(x[i], 2),
            "baseline_score": round(b[i], 2),
            "shap_value": sv,
            "effect": "Positive" if sv >= 0 else "Negative",
            "value": round(x[i] / 10.0, 2),
            "description": (
                f"Verified factor reading: {x[i]:.1f}/100 (weight {int(weight*100)}%, "
                f"baseline {b[i]:.1f}). Exact Shapley contribution: {sv:+.2f} pts."
            ),
        })

    pos_drivers = sorted([c for c in contributions if c["shap_value"] > 0], key=lambda c: c["shap_value"], reverse=True)
    neg_drivers = sorted([c for c in contributions if c["shap_value"] < 0], key=lambda c: c["shap_value"])

    return {
        "sub_criterion": label,
        "sub_criterion_title": f"Exact 32-Subset Shapley Attribution — {label}",
        "base_value": base_val,
        "predicted_score": predicted_val,
        "total_positive_boost": round(pos_sum, 2),
        "total_negative_penalty": round(neg_sum, 2),
        "subsets_evaluated": subsets_evaluated,
        "efficiency_error": efficiency_error,
        "attribution_method": "Exact Game-Theoretic Shapley Values (2^5 = 32 coalitions; Base + Σφ = Score)",
        "formula": f"Score ({predicted_val:.1f}) = Baseline ({base_val:.1f}) + Positive ({pos_sum:.2f}) - Negative ({neg_sum:.2f})",
        "top_positive_driver": pos_drivers[0]["feature"] if pos_drivers else "No verified positive driver yet",
        "top_negative_gap": neg_drivers[0]["feature"] if neg_drivers else "No penalty below baseline",
        "feature_contributions": contributions,
    }


def main():
    if len(sys.argv) > 1:
        if sys.argv[1] == "--factors":
            raw = sys.stdin.read() if len(sys.argv) == 2 else sys.argv[2]
            payload = json.loads(raw or "{}")
            factors = payload.get("factors", payload)
            baseline = float(payload.get("baseline", 0.0))
            label = str(payload.get("label", "Portfolio"))
            print(json.dumps(compute_exact_shapley(factors, baseline=baseline, label=label)))
            return

        if sys.argv[1] in ("--subcriterion", "-s") and len(sys.argv) > 2:
            code = sys.argv[2]
            empty_factors = {f[0]: 0.0 for f in FEATURES}
            print(json.dumps(compute_exact_shapley(empty_factors, baseline=0.0, label=code)))
            return

        if sys.argv[1] in ("--all", "-a"):
            subs = ["1.1", "1.2", "1.3", "1.4", "2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7"]
            empty_factors = {f[0]: 0.0 for f in FEATURES}
            models = {sc: compute_exact_shapley(empty_factors, baseline=0.0, label=sc) for sc in subs}
            print(json.dumps({
                "engine": "CampusInsight Exact 32-Subset SHAP Engine (Python 3.x)",
                "attribution_model": "Exact Shapley Values across 2^5 = 32 coalitions",
                "criteria_analyzed": subs,
                "models": models,
            }))
            return

    sample = {"completeness": 80.0, "relevance": 90.0, "humanValidation": 50.0, "docQuality": 95.0, "consistency": 100.0}
    res = compute_exact_shapley(sample, baseline=0.0, label="Sample")
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
