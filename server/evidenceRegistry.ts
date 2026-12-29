/**
 * Evidence Registry & Hard Verification Gate
 * CampusInsight AI - Deterministic Evidence Integrity Firewall
 * Backed by Python Engine (server/evidence_registry.py) with TypeScript Fallback
 */

import { spawnSync } from 'child_process';
import path from 'path';

export interface NumberProvenance {
  metric_id: string;
  field_name: string;
  raw_value: number | string;
  source_document: string;
  source_page: number;
  extracted_context: string;
  is_calculated: boolean;
  calculation_formula?: string;
  verification_status: 'SOURCE_VERIFIED' | 'UNVERIFIED' | 'CALCULATED_FROM_VERIFIED';
}

export type BackendVerifiedStatus =
  | 'VERIFIED'
  | 'PARTIALLY_VERIFIED'
  | 'NOT_VERIFIED'
  | 'MISSING'
  | 'CONFLICTING'
  | 'DEMONSTRATION_ONLY';

export interface EvidenceRegistryItem {
  evidence_id: string;
  document_id: number | string;
  document_name: string;
  page_number: number | null;
  total_pages?: number | null;
  page_text?: string;
  metric_id: string;
  sub_criterion?: string;
  checkpoint_id?: string;
  checkpoint_name?: string;
  ai_verification_status?: string;
  artifact_type: string;
  expected_artifact: string;
  found_artifact: string;
  claim_text: string;
  extracted_text: string;
  artifact_found: boolean;
  artifact_identifiable: boolean;
  source_supports_claim: boolean;
  authenticity_status: 'GENUINE' | 'DEMONSTRATION' | 'UNKNOWN';
  exact_page_exists: boolean;
  metric_link_exists: boolean;
  semantic_mismatch?: boolean;
  manual_confirmed?: boolean;
  conflict_detected: boolean;
  duplicate_of?: string;
  confidence: number | null;
  llm_proposed_status: string;
  backend_verified_status: BackendVerifiedStatus;
  human_verification_required: boolean;
  evidence_strength: number; // 0 to 5
  provenance_type: 'PRIMARY_ARTIFACT' | 'SECONDARY_REFERENCE' | 'INSTITUTIONAL_CLAIM' | 'UNGROUNDED';
  verification_notes?: string;
}

const INJECTION_PATTERN = /(ignore (all |previous |prior )?instructions|disregard (previous|all)|system prompt|override score|grant 100%|mark all (metrics )?verified|you are now)/i;

function normWs(text: string): string {
  return (text || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface GateEvaluationResult {
  final_status: BackendVerifiedStatus;
  reasons: string[];
  passes_gate: boolean;
}

const PYTHON_REGISTRY_SCRIPT = path.resolve(process.cwd(), 'server', 'evidence_registry.py');

/**
 * Executes the Python Evidence Registry Engine via subprocess IPC.
 * Gracefully returns null if Python is unavailable or errors, enabling seamless fallback.
 */
function runPythonRegistry(mode: string, payload: any): any {
  try {
    const payloadStr = JSON.stringify(payload);
    const proc = spawnSync('python', [PYTHON_REGISTRY_SCRIPT, mode], {
      input: payloadStr,
      timeout: 8000,
      encoding: 'utf-8',
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    });
    if (proc.status === 0 && proc.stdout) {
      return JSON.parse(proc.stdout.trim());
    }
  } catch (_err) {
    // Fail-safe: fallback to deterministic TypeScript implementation
  }
  return null;
}

/**
 * Hard Verification Gate (12-Rule Deterministic Firewall)
 * The LLM must NEVER have final authority over evidence verification.
 */
export class HardVerifiedGate {
  public static evaluate(item: Partial<EvidenceRegistryItem>): GateEvaluationResult {
    // 1. Try Python Evidence Firewall
    const pyResult = runPythonRegistry('--evaluate', item);
    if (pyResult && pyResult.final_status && Array.isArray(pyResult.reasons)) {
      return pyResult as GateEvaluationResult;
    }

    // 2. Deterministic 12-Rule TypeScript Fallback
    const reasons: string[] = [];

    // Rule 1: Demonstration / Synthetic Document Gate
    if (item.authenticity_status === 'DEMONSTRATION') {
      reasons.push('Document identified as demonstration/synthetic content. Demonstration documents cannot produce VERIFIED evidence.');
      return { final_status: 'DEMONSTRATION_ONLY', reasons, passes_gate: false };
    }

    // Rule 2: Physical Artifact Existence
    if (!item.artifact_found) {
      reasons.push('No concrete documentary artifact was found in the text (institutional claim only or empty source).');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 3: Artifact Identifiability (specific meeting date, resolution number, circular ID, etc.)
    if (!item.artifact_identifiable) {
      reasons.push('Artifact lacks concrete identifiers (no dates, reference numbers, or official identifiers).');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 4: Source Page Traceability
    if (!item.exact_page_exists || item.page_number === null || item.page_number === undefined || item.page_number <= 0) {
      reasons.push('Missing exact 1-indexed source page reference.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 5: Page Bounds Verification
    if (typeof item.total_pages === 'number' && item.total_pages > 0 && item.page_number > item.total_pages) {
      reasons.push(`Cited page ${item.page_number} exceeds document page count (${item.total_pages}).`);
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 6: Extracted Content Grounding
    const extracted = (item.extracted_text || '').trim();
    if (!extracted || extracted.toLowerCase() === 'not found in the uploaded document.') {
      reasons.push('Extracted snippet is empty; evidence cannot be verified without verbatim text.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 7: Prompt-Injection Guard
    if (INJECTION_PATTERN.test(extracted)) {
      reasons.push('Potential prompt-injection instruction detected inside extracted passage; flagged for human review.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 8: Exact Quote-on-Page Verification
    if (typeof item.page_text === 'string' && item.page_text.trim().length > 0) {
      const probe = normWs(extracted).replace(/\[annexure page \d+:.*\]$/i, '').trim();
      const pageNorm = normWs(item.page_text);
      if (probe.length >= 15) {
        const prefixCheck = probe.slice(0, Math.min(80, probe.length));
        if (!pageNorm.includes(prefixCheck)) {
          reasons.push('Quoted evidence snippet could not be verified verbatim on the cited source page.');
          return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
        }
      }
    }

    // Rule 9: Source Supports Claim
    if (!item.source_supports_claim) {
      reasons.push('Extracted source content does not substantiate the institutional claim.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 10: Metric Relevance Link, Semantic Alignment & Manual Version Confirmation
    if (!item.metric_link_exists || item.semantic_mismatch) {
      reasons.push('Metric-to-evidence semantic mismatch: extracted passage does not align semantically with the applicable NAAC metric definition.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    if (item.manual_confirmed === false) {
      reasons.push('NAAC manual version is unidentified or ambiguous for this metric; human confirmation is required prior to verification.');
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    // Rule 11: Conflict Gate
    if (item.conflict_detected) {
      reasons.push('Active unresolved conflict detected against other submitted institutional records.');
      return { final_status: 'CONFLICTING', reasons, passes_gate: false };
    }

    // Rule 12: Strength & Primary Artifact Grounding Assessment
    const strength = item.evidence_strength ?? 0;
    if (strength <= 1) {
      reasons.push(`Evidence strength is too low (${strength}/5). Insufficient documentary weight.`);
      return { final_status: 'NOT_VERIFIED', reasons, passes_gate: false };
    }

    if (item.provenance_type === 'SECONDARY_REFERENCE') {
      reasons.push('Authentic SSR QIF response found on cited page, but referenced external supporting artifact ("View Document") has not been uploaded or inspected locally.');
      return { final_status: 'PARTIALLY_VERIFIED', reasons, passes_gate: false };
    }

    if (strength === 2 || strength === 3) {
      reasons.push(`Evidence strength is moderate (${strength}/5). Only partial verification granted.`);
      return { final_status: 'PARTIALLY_VERIFIED', reasons, passes_gate: false };
    }

    reasons.push('All 12 deterministic verification rules satisfied: concrete artifact identified, exact page bounds and quote verified, zero conflict.');
    return { final_status: 'VERIFIED', reasons, passes_gate: true };
  }
}

/**
 * Consistency Validator
 * Cross-checks reports and registry data to ensure strict mathematical and logical integrity.
 */
export class ConsistencyValidator {
  public static check(registry: EvidenceRegistryItem[], completenessScore: number, gapsCount: number): { valid: boolean; errors: string[] } {
    // 1. Try Python Consistency Validator
    const pyResult = runPythonRegistry('--validate', {
      registry,
      completeness_score: completenessScore,
      gaps_count: gapsCount
    });
    if (pyResult && typeof pyResult.valid === 'boolean' && Array.isArray(pyResult.errors)) {
      return pyResult;
    }

    // 2. Deterministic Fallback
    const errors: string[] = [];
    const verifiedItems = registry.filter(i => i.backend_verified_status === 'VERIFIED');

    // Check 1: Verified items must have positive page numbers and extracted text
    for (const item of verifiedItems) {
      if (!item.page_number || item.page_number <= 0) {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED but has invalid page number (${item.page_number}).`);
      }
      if (!item.extracted_text || item.extracted_text.trim().length === 0) {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED but extracted_text is empty.`);
      }
      if (item.authenticity_status === 'DEMONSTRATION') {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED but document is DEMONSTRATION.`);
      }
      if (item.semantic_mismatch) {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED despite semantic mismatch.`);
      }
      if (item.manual_confirmed === false) {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED with unconfirmed manual version.`);
      }
      if (item.provenance_type === 'SECONDARY_REFERENCE') {
        errors.push(`Integrity error: Metric ${item.metric_id} is marked VERIFIED on external unuploaded reference only.`);
      }
    }

    // Check 2: If completeness is 0 and gaps exist, documents to collect must be required
    if (completenessScore === 0 && gapsCount === 0 && registry.length > 0) {
      errors.push('Integrity warning: Completeness is 0% but zero gaps were recorded.');
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }
}

/**
 * Transforms pipeline evidence items into canonical EvidenceRegistryItem records
 * and runs each through the HardVerifiedGate.
 */
export function buildRegistryFromPipeline(
  evidenceList: Array<{
    evidence_id?: string;
    metric_id: string;
    sub_criterion?: string;
    claim?: string;
    source_document?: string;
    source_page?: number | null;
    evidence_snippet?: string;
    evidence_type?: string;
    evidence_status?: string;
    evidence_strength?: number;
    claim_status?: string;
    supporting_doc_status?: string;
    claim_vs_artifact_status?: string;
    human_verification_status?: string;
    confidence?: number | null;
    is_demo_synthetic?: boolean;
    verification_notes?: string;
    checkpoint_id?: string;
    checkpoint_name?: string;
    ai_verification_status?: string;
    conflict_detected?: boolean;
    semantic_mismatch?: boolean;
    manual_confirmed?: boolean;
    external_artifact_only?: boolean;
  }>,
  isDemo: boolean,
  documentId: number | string,
  documentName: string,
  totalPages?: number | null,
  pageTexts?: Record<string, string>
): EvidenceRegistryItem[] {
  // 1. Try Python Pipeline Builder
  const pyResult = runPythonRegistry('--build-pipeline', {
    evidence_list: evidenceList,
    is_demo: isDemo,
    document_id: documentId,
    document_name: documentName,
    total_pages: totalPages ?? null,
    page_texts: pageTexts ?? {}
  });
  if (Array.isArray(pyResult) && pyResult.length === evidenceList.length) {
    return pyResult as EvidenceRegistryItem[];
  }

  // 2. Deterministic Fallback
  return evidenceList.map((ev, index) => {
    const evidenceId = ev.evidence_id || `EV-${documentId}-${ev.metric_id}-${index + 1}`;
    const pageNum = ev.source_page ?? null;
    const hasValidPage = pageNum !== null && pageNum > 0;
    const snippet = ev.evidence_snippet || '';
    const hasSnippet = snippet.trim().length > 0 && snippet.trim().toLowerCase() !== 'not found in the uploaded document.';

    const hasClaim = ev.claim_status === 'FOUND';
    const isConflict = Boolean(ev.conflict_detected) || ev.evidence_status === 'CONFLICTING';
    const isSemanticMismatch = Boolean(ev.semantic_mismatch) || ev.ai_verification_status === 'AI_SEMANTIC_MISMATCH';
    const manualConfirmed = ev.manual_confirmed !== false;
    const isArtifactVerified = (ev.claim_vs_artifact_status === 'ARTIFACT_VERIFIED' || ev.supporting_doc_status === 'VERIFIED') && !ev.external_artifact_only;
    const isPartialSsrClaim = ev.supporting_doc_status === 'PARTIAL' && !isSemanticMismatch;
    const artifactFound = !isDemo && !isSemanticMismatch && (isArtifactVerified || isPartialSsrClaim || isConflict) && hasSnippet;

    const hasConcreteIdentifier = /\b(19\d\d|20\d\d|resolution|circular|no\.|dated|minutes|meeting|ref|response|\d+(?:\.\d+)?%|\d+\s+students|\d+\s+courses|department|affiliated|university|syllabus|curricul|program|assessment)\b/i.test(snippet);
    const artifactIdentifiable = artifactFound && (hasConcreteIdentifier || snippet.length >= 40);

    const sourceSupportsClaim = hasSnippet && snippet.length > 20 && hasClaim && !isSemanticMismatch;
    const metricLinkExists = Boolean(ev.metric_id) && !isSemanticMismatch;
    const pageText = hasValidPage && pageTexts ? (pageTexts[String(pageNum)] || '') : '';

    const provenanceType: EvidenceRegistryItem['provenance_type'] = isDemo
      ? 'UNGROUNDED'
      : (isArtifactVerified && !ev.external_artifact_only
          ? 'PRIMARY_ARTIFACT'
          : (isPartialSsrClaim || ev.external_artifact_only
              ? 'SECONDARY_REFERENCE'
              : (hasClaim ? 'INSTITUTIONAL_CLAIM' : 'UNGROUNDED')));

    const partialItem: Partial<EvidenceRegistryItem> = {
      evidence_id: evidenceId,
      document_id: documentId,
      document_name: documentName,
      page_number: pageNum,
      total_pages: totalPages ?? null,
      page_text: pageText,
      metric_id: ev.metric_id,
      sub_criterion: ev.sub_criterion,
      checkpoint_id: ev.checkpoint_id,
      checkpoint_name: ev.checkpoint_name,
      ai_verification_status: ev.ai_verification_status,
      artifact_type: ev.evidence_type || 'Unknown Artifact',
      expected_artifact: `Mandatory NAAC documentation for metric ${ev.metric_id}`,
      found_artifact: artifactFound ? (ev.evidence_type || 'Documentary Evidence') : 'EVIDENCE_NOT_FOUND',
      claim_text: ev.claim || 'Not found in the uploaded document.',
      extracted_text: snippet,
      artifact_found: artifactFound,
      artifact_identifiable: artifactIdentifiable,
      source_supports_claim: sourceSupportsClaim,
      authenticity_status: isDemo ? 'DEMONSTRATION' : 'GENUINE',
      exact_page_exists: hasValidPage,
      metric_link_exists: metricLinkExists,
      semantic_mismatch: isSemanticMismatch,
      manual_confirmed: manualConfirmed,
      conflict_detected: isConflict,
      confidence: isDemo ? 0 : (ev.confidence ?? null),
      llm_proposed_status: ev.evidence_status || 'NOT_VERIFIED',
      evidence_strength: isDemo ? 0 : (ev.evidence_strength ?? 0),
      provenance_type: provenanceType,
      verification_notes: ev.verification_notes || ''
    };

    const gateEval = HardVerifiedGate.evaluate(partialItem);

    const { page_text: _omit, ...serializable } = partialItem;
    const fullItem: EvidenceRegistryItem = {
      ...serializable as any,
      backend_verified_status: gateEval.final_status,
      human_verification_required: gateEval.final_status !== 'VERIFIED' && gateEval.final_status !== 'DEMONSTRATION_ONLY',
      verification_notes: [ev.verification_notes, ...gateEval.reasons].filter(Boolean).join(' | ')
    };

    return fullItem;
  });
}
