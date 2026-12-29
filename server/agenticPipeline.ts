import { spawnSync } from 'child_process';
import path from 'path';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { DocumentAnalysisResult, ExtractedPage, DocumentType, DocumentRelevance, ProcessingDecision, RecommendedProcessingMode } from './pdfEngine';
import { db, DocumentRecord, EvidenceItem, GapItem, RecommendationItem, AuditLog, calculateDeterministicScore, ScoreBreakdown, DocumentConflict } from './db';
import { HardVerifiedGate, buildRegistryFromPipeline, ConsistencyValidator, EvidenceRegistryItem } from './evidenceRegistry';

const OCR_RAG_SCRIPT = path.resolve(process.cwd(), 'server', 'ocr_and_rag.py');
const ANALYTICS_SCRIPT = path.resolve(process.cwd(), 'server', 'analytics_engine.py');
const PROMPT_INJECTION_RE = /(ignore (all |previous |prior )?instructions|disregard (previous|all)|system prompt|override score|grant 100%|mark all (metrics )?verified|you are now)/i;

function normWs(text: string): string {
  return (text || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function factorial(n: number): number {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

export function computeExactShapley(
  factors: { completeness: number; relevance: number; humanValidation: number; docQuality: number; consistency: number },
  baseline = 0.0,
  label = 'Portfolio'
) {
  try {
    const proc = spawnSync('python', [ANALYTICS_SCRIPT, '--factors'], {
      input: JSON.stringify({ factors, baseline, label }),
      timeout: 5000,
      encoding: 'utf-8',
      windowsHide: true
    });
    if (proc.status === 0 && proc.stdout) {
      const parsed = JSON.parse(proc.stdout.trim());
      if (parsed && Array.isArray(parsed.feature_contributions) && parsed.subsets_evaluated === 32) {
        return parsed;
      }
    }
  } catch {
    // Use exact deterministic TypeScript 32-subset implementation
  }

  const defs: Array<{ key: keyof typeof factors; feature: string; weight: number }> = [
    { key: 'completeness', feature: 'Evidence Completeness (C)', weight: 0.35 },
    { key: 'relevance', feature: 'Semantic Match Relevance (M)', weight: 0.25 },
    { key: 'humanValidation', feature: 'Human Governance (G)', weight: 0.20 },
    { key: 'docQuality', feature: 'Document & OCR Quality (Q)', weight: 0.10 },
    { key: 'consistency', feature: 'Evidentiary Consistency (K)', weight: 0.10 }
  ];
  const n = defs.length;
  const subsets = 1 << n; // 32
  const x = defs.map(d => Math.max(0, Math.min(100, Number(factors[d.key] || 0))));
  const b = defs.map(() => Math.max(0, Math.min(100, Number(baseline || 0))));
  const w = defs.map(d => d.weight);
  const val = (mask: number) => w.reduce((acc, wi, j) => acc + wi * ((mask & (1 << j)) ? x[j] : b[j]), 0);
  const factN = factorial(n);

  const shapValues: number[] = defs.map((_, i) => {
    let phi = 0;
    for (let mask = 0; mask < subsets; mask++) {
      if (mask & (1 << i)) continue;
      let s = 0;
      for (let j = 0; j < n; j++) if (mask & (1 << j)) s++;
      const coeff = (factorial(s) * factorial(n - s - 1)) / factN;
      phi += coeff * (val(mask | (1 << i)) - val(mask));
    }
    return Math.round(phi * 10000) / 10000;
  });

  const baseValue = Math.round(val(0) * 100) / 100;
  const predictedScore = Math.round(val(subsets - 1) * 100) / 100;
  const sumShap = Math.round(shapValues.reduce((a, c) => a + c, 0) * 10000) / 10000;
  const efficiencyError = Math.round(Math.abs((baseValue + sumShap) - predictedScore) * 1e6) / 1e6;

  let posSum = 0;
  let negSum = 0;
  const feature_contributions = defs.map((d, i) => {
    const sv = Math.round(shapValues[i] * 100) / 100;
    if (sv >= 0) posSum += sv;
    else negSum += Math.abs(sv);
    return {
      key: d.key,
      feature: d.feature,
      weight: d.weight,
      raw_score: Math.round(x[i] * 100) / 100,
      baseline_score: Math.round(b[i] * 100) / 100,
      shap_value: sv,
      effect: sv >= 0 ? 'Positive' : 'Negative',
      value: Math.round((x[i] / 10) * 100) / 100,
      description: `Verified factor reading: ${x[i].toFixed(1)}/100 (weight ${Math.round(d.weight * 100)}%, baseline ${b[i].toFixed(1)}). Exact Shapley contribution: ${sv >= 0 ? '+' : ''}${sv.toFixed(2)} pts.`
    };
  });

  const posSorted = feature_contributions.filter(c => c.shap_value > 0).sort((a, b2) => b2.shap_value - a.shap_value);
  const negSorted = feature_contributions.filter(c => c.shap_value < 0).sort((a, b2) => a.shap_value - b2.shap_value);

  return {
    sub_criterion: label,
    sub_criterion_title: `Exact 32-Subset Shapley Attribution — ${label}`,
    base_value: baseValue,
    predicted_score: predictedScore,
    total_positive_boost: Math.round(posSum * 100) / 100,
    total_negative_penalty: Math.round(negSum * 100) / 100,
    subsets_evaluated: subsets,
    efficiency_error: efficiencyError,
    attribution_method: 'Exact Game-Theoretic Shapley Values (2^5 = 32 coalitions; Base + Σφ = Score)',
    formula: `Score (${predictedScore.toFixed(1)}) = Baseline (${baseValue.toFixed(1)}) + Positive (${posSum.toFixed(2)}) - Negative (${negSum.toFixed(2)})`,
    top_positive_driver: posSorted[0]?.feature || 'No verified positive driver yet',
    top_negative_gap: negSorted[0]?.feature || 'No penalty below baseline',
    feature_contributions
  };
}

function indexDocumentInFaiss(docRecord: DocumentRecord, pages: ExtractedPage[]): number {
  try {
    const proc = spawnSync('python', [OCR_RAG_SCRIPT, '--index'], {
      input: JSON.stringify({
        document_id: docRecord.id,
        owner_id: docRecord.user_id || 0,
        department: docRecord.department || '',
        filename: docRecord.original_name || docRecord.filename,
        pages: pages.map(p => ({ pageNumber: p.pageNumber, text: p.text }))
      }),
      timeout: 30000,
      encoding: 'utf-8',
      windowsHide: true,
      maxBuffer: 25 * 1024 * 1024
    });
    if (proc.status === 0 && proc.stdout) {
      const out = JSON.parse(proc.stdout.trim().split('\n').pop() || '{}');
      if (out.ok && typeof out.chunk_count === 'number') {
        return out.chunk_count;
      }
    }
  } catch (err) {
    console.warn('FAISS indexing warning:', (err as any)?.message || err);
  }
  return 0;
}

export type EvidenceStatus = 'VERIFIED' | 'PARTIALLY_VERIFIED' | 'NOT_VERIFIED' | 'MISSING' | 'CONFLICTING' | 'LOW_CONFIDENCE' | 'SUPPORTED' | 'PARTIALLY_SUPPORTED' | 'EVIDENCE_NOT_FOUND';
export type GapSeverity = 'Critical' | 'High' | 'Medium' | 'Low' | 'DEMONSTRATION-ONLY EVIDENCE GAP';
export type FinalReadinessRecommendation = 'READY' | 'MOSTLY READY' | 'PARTIALLY READY' | 'NOT READY' | 'INSUFFICIENT EVIDENCE';

export interface GroundedEvidence {
  evidence_id: string;
  criterion: string;
  sub_criterion: '1.1' | '1.2' | '1.3' | '1.4' | '2.1' | '2.2' | '2.3' | '2.4' | '2.5' | '2.6' | '2.7' | string;
  metric_id: string;
  metric_name: string;
  requirement_description: string;
  required_evidence_type: string;
  claim: string;
  source_document: string;
  source_page: number | null;
  evidence_snippet: string;
  evidence_type: string;
  evidence_status: EvidenceStatus;
  evidence_strength: number; // 0 to 5
  claim_status: 'FOUND' | 'NOT_FOUND';
  supporting_doc_status: 'VERIFIED' | 'PARTIAL' | 'NOT_VERIFIED' | 'MISSING';
  claim_vs_artifact_status: 'ARTIFACT_VERIFIED' | 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' | 'EVIDENCE_NOT_FOUND';
  human_verification_status: 'VERIFIED' | 'HUMAN_VERIFICATION_REQUIRED' | 'NOT_VERIFIED';
  confidence: number | null;
  is_demo_synthetic: boolean;
  citation_validated: boolean;
  verification_notes: string;
  score_contribution: number;
  checkpoint_id?: string;
  checkpoint_name?: string;
  ai_verification_status?: string;
  semantic_mismatch?: boolean;
  manual_confirmed?: boolean;
  metric_question?: string;
  institutional_response?: string;
  extracted_numbers?: string[];
  external_artifact_only?: boolean;
  confidence_breakdown?: string;
}

export interface CriterionCheckpointDef {
  checkpoint_id: string;
  name: string;
  expected_artifact: string;
  keywords: string[];
}

export function getMetricCheckpoints(item: CriterionKnowledgeMetric): CriterionCheckpointDef[] {
  if (Array.isArray(item.checkpoints) && item.checkpoints.length > 0) {
    return item.checkpoints;
  }
  return [
    {
      checkpoint_id: `${item.metric_id}-CP1`,
      name: `${item.title} — Primary Documentary Evidence`,
      expected_artifact: item.expected_evidence,
      keywords: item.keywords
    }
  ];
}

export type NAACManualFamily =
  | 'AFFILIATED_PRE2020_RAF'
  | 'AFFILIATED_REVISED_RAF'
  | 'AUTONOMOUS_COLLEGE_UNIVERSITY'
  | 'UNIDENTIFIED_MANUAL';

export type NAACManualType = NAACManualFamily;

export interface NAACManualProfile {
  manualFamily: NAACManualFamily;
  institutionCategory:
    | 'Affiliated UG/PG College'
    | 'Autonomous College / University'
    | 'Unidentified / Ambiguous Institution Category';
  manualVersionLabel: string;
  confidence: number;
  requiresManualConfirmation: boolean;
  signals: string[];
  confirmationReason?: string;
}

export interface CriterionKnowledgeMetric {
  metric_id: string;
  sub_criterion: '1.1' | '1.2' | '1.3' | '1.4' | '2.1' | '2.2' | '2.3' | '2.4' | '2.5' | '2.6' | '2.7' | string;
  criterion?: string;
  manual_type?: 'AFFILIATED' | 'AUTONOMOUS' | 'BOTH';
  manual_families?: NAACManualFamily[];
  metric_type?: 'QlM' | 'QnM';
  semantic_concepts?: string[];
  mismatch_concepts?: string[];
  checkpoints?: CriterionCheckpointDef[];
  title: string;
  requirement_description: string;
  expected_evidence: string;
  evidence_type: string;
  keywords: string[];
  validation_rules: string[];
  scoring_weight: number;
  gap_conditions: string;
  recommendation_template: string;
  mandatory: boolean;
  framework_version: string;
  what_is_missing_default: string;
  why_it_matters_default: string;
  what_to_do_default: string;
  how_to_verify_default: string;
}

function getMetricHeaderSnippet(metricId: string, fullText: string, pages: ExtractedPage[]): string {
  const nonAnnexPages = pages.filter(p => p.criterion !== 'ANNEXURE' && !p.isDvvDeviationPage);
  const esc = metricId.replace(/\./g, '\\.');
  const rx = new RegExp(`(?<![\\d.])${esc}(?![\\d.])`, 'i');
  for (const p of nonAnnexPages) {
    const idx = p.text.search(rx);
    if (idx !== -1) {
      return p.text.slice(idx, Math.min(p.text.length, idx + 380)).toLowerCase();
    }
  }
  const idx = fullText.search(rx);
  if (idx !== -1) {
    return fullText.slice(idx, Math.min(fullText.length, idx + 380)).toLowerCase();
  }
  return '';
}

export function detectNaacManualProfile(fullText: string = '', pages: ExtractedPage[] = []): NAACManualProfile {
  const cleanedFullLower = (fullText || '')
    .toLowerCase()
    .replace(/universities\s*\/\s*autonomous\s+colleges\s*(?:\/\s*other\s+colleges)?/g, '')
    .replace(/autonomous\s*\/\s*affiliated/g, '');

  const isAffiliated =
    /\baffiliated\s+(?:to|with)\s+[a-z]/i.test(cleanedFullLower) ||
    /\baffiliating\s+university\b/i.test(cleanedFullLower) ||
    /\bapj\s+abdul\s+kalam\s+technological\s+university\b/i.test(cleanedFullLower) ||
    /\btype\s+of\s+(?:institution|college)\s*[:\-]\s*affiliated/i.test(cleanedFullLower);

  const hasExplicitAutonomous =
    /\b(?:is\s+an\s+autonomous\s+(?:college|institution)|conferred\s+autonomous\s+status|granted\s+autonomous\s+status|autonomous\s+college\s+since|type\s+of\s+(?:institution|college)\s*[:\-]\s*(?:autonomous|deemed|university))\b/i.test(cleanedFullLower) ||
    /self\s*study\s*report\s+of\s+[^\n]{0,60}\bautonomous\b/i.test(cleanedFullLower);

  const pre2020Signals: string[] = [];
  const revisedAffSignals: string[] = [];
  const autonomousSignals: string[] = [];

  const h112 = getMetricHeaderSnippet('1.1.2', fullText, pages);
  const h113 = getMetricHeaderSnippet('1.1.3', fullText, pages);
  const h121 = getMetricHeaderSnippet('1.2.1', fullText, pages);
  const h122 = getMetricHeaderSnippet('1.2.2', fullText, pages);
  const h123 = getMetricHeaderSnippet('1.2.3', fullText, pages);
  const h132 = getMetricHeaderSnippet('1.3.2', fullText, pages);
  const h133 = getMetricHeaderSnippet('1.3.3', fullText, pages);
  const h142 = getMetricHeaderSnippet('1.4.2', fullText, pages);
  const h211 = getMetricHeaderSnippet('2.1.1', fullText, pages);
  const h212 = getMetricHeaderSnippet('2.1.2', fullText, pages);
  const h213 = getMetricHeaderSnippet('2.1.3', fullText, pages);
  const h223 = getMetricHeaderSnippet('2.2.3', fullText, pages);
  const h233 = getMetricHeaderSnippet('2.3.3', fullText, pages);
  const h262 = getMetricHeaderSnippet('2.6.2', fullText, pages);
  const h263 = getMetricHeaderSnippet('2.6.3', fullText, pages);

  // Pre-2020 Affiliated 34-Metric RAF signatures
  if (/certificate\s*\/?\s*diploma\s+program/i.test(h112)) pre2020Signals.push('1.1.2: Certificate/Diploma programs introduced');
  if (/participation\s+of\s+full[\s-]+time\s+teachers\s+in\s+various\s+bodies/i.test(h113)) pre2020Signals.push('1.1.3: Teacher participation in BoS/Academic Council');
  if (/new\s+courses?\s+introduced/i.test(h121) && !hasExplicitAutonomous) pre2020Signals.push('1.2.1: Percentage of new courses introduced');
  if (/subject\s+related\s+certificate|certificate\s*\/?\s*diploma\s+programs\s*\/\s*add/i.test(h123)) pre2020Signals.push('1.2.3: Students enrolled in subject-related certificate/add-on programs');
  if (/value[\s-]+added\s+courses\s+imparting\s+transferable/i.test(h132)) pre2020Signals.push('1.3.2: Number of value-added courses (life skills)');
  if (/undertaking\s+field\s+projects?\s*\/?\s*internships|students\s+undertaking\s+field\s+projects/i.test(h133)) pre2020Signals.push('1.3.3: Percentage of students undertaking field projects/internships');
  if (/feedback\s+processes?\s+of\s+the\s+institution/i.test(h142)) pre2020Signals.push('1.4.2: Feedback processes of the institution');
  if (/other\s+states\s+and\s+countries/i.test(h211)) pre2020Signals.push('2.1.1: Students from other States and Countries');
  if (/average\s+enrol?l?ment\s+percentage/i.test(h212)) pre2020Signals.push('2.1.2: Average Enrolment percentage');
  if (/seats\s+filled\s+against\s+seats\s+reserved/i.test(h213)) pre2020Signals.push('2.1.3: Seats filled against reserved categories');
  if (/differently\s+abled\s+students|divyangjan/i.test(h223)) pre2020Signals.push('2.2.3: Differently abled students (Divyangjan)');
  if (/ratio\s+of\s+students\s+to\s+mentor/i.test(h233)) pre2020Signals.push('2.3.3: Ratio of students to mentor');
  if (/attainment\s+of\s+program\s+outcomes/i.test(h262)) pre2020Signals.push('2.6.2: Attainment of POs/PSOs/COs evaluated');
  if (/average\s+pass\s+percentage/i.test(h263)) pre2020Signals.push('2.6.3: Average pass percentage of students');

  // Revised 2020+ Affiliated 20-Metric RAF signatures
  if (/number\s+of\s+(?:certificate|add[\s-]*on)\s*\/?\s*value[\s-]+added/i.test(h121)) revisedAffSignals.push('1.2.1: Certificate/Value-added courses offered');
  if (/percentage\s+of\s+students\s+enrolled\s+in\s+certificate/i.test(h122)) revisedAffSignals.push('1.2.2: Percentage of students enrolled in certificate courses');
  if (/percentage\s+of\s+students\s+undertaking\s+project\s+work/i.test(h132)) revisedAffSignals.push('1.3.2: Percentage of students undertaking project/field work/internships');
  if (/enrol?l?ment\s+percentage/i.test(h211) && !/other\s+states/i.test(h211)) revisedAffSignals.push('2.1.1: Enrolment percentage (admitted vs sanctioned seats)');
  if (/seats\s+filled\s+against\s+seats\s+reserved/i.test(h212)) revisedAffSignals.push('2.1.2: Seats filled against reserved categories');
  if (/pass\s+percentage\s+of\s+(?:final\s+year\s+)?students/i.test(h262) && !h263) revisedAffSignals.push('2.6.2: Pass percentage of final-year students');

  // Autonomous College / University signatures
  if (hasExplicitAutonomous) autonomousSignals.push('Explicit Autonomous / University status declaration');
  if (/syllabus\s+revision|revision\s+was\s+carried\s+out/i.test(h112)) autonomousSignals.push('1.1.2: Programmes where syllabus revision carried out');
  if (/employability.*entrepreneurship|focus\s+on\s+employability/i.test(h113)) autonomousSignals.push('1.1.3: Courses focusing on employability/entrepreneurship');
  if (/credit\s+transfer/i.test(h123) && !/subject\s+related\s+certificate/i.test(h123)) autonomousSignals.push('1.2.3: MOOCs credit transfer policy');

  // 1.2.2 CBCS can appear in Pre-2020 Affiliated OR Autonomous; attribute carefully
  if (/choice\s+based\s+credit\s+system|elective\s+course\s+system/i.test(h122)) {
    if (hasExplicitAutonomous && pre2020Signals.length === 0) {
      autonomousSignals.push('1.2.2: Choice Based Credit System (CBCS)');
    } else if (pre2020Signals.length >= 1 || isAffiliated) {
      pre2020Signals.push('1.2.2: Choice Based Credit System (CBCS) in Affiliated Pre-2020 RAF');
    } else {
      autonomousSignals.push('1.2.2: Choice Based Credit System (CBCS)');
    }
  }

  const preScore = pre2020Signals.length;
  const revScore = revisedAffSignals.length;
  const autoScore = autonomousSignals.length;

  // Ambiguous / conflicting or zero identifiable version signals -> Flag for Human Confirmation
  const mixedPreVsRev = preScore >= 2 && revScore >= 2 && Math.abs(preScore - revScore) <= 1;
  const mixedAutoVsPre = preScore >= 2 && autoScore >= 2 && Math.abs(preScore - autoScore) <= 1;
  const zeroSignals = preScore === 0 && revScore === 0 && autoScore === 0;

  if (zeroSignals || mixedPreVsRev || mixedAutoVsPre) {
    const signals = [...pre2020Signals, ...revisedAffSignals, ...autonomousSignals];
    if (isAffiliated) signals.push('Affiliated University reference detected');
    return {
      manualFamily: 'UNIDENTIFIED_MANUAL',
      institutionCategory: isAffiliated && !hasExplicitAutonomous
        ? 'Affiliated UG/PG College'
        : (hasExplicitAutonomous && !isAffiliated ? 'Autonomous College / University' : 'Unidentified / Ambiguous Institution Category'),
      manualVersionLabel: 'Unidentified / Ambiguous NAAC Manual Version (Confirmation Required)',
      confidence: signals.length > 0 ? 42 : 20,
      requiresManualConfirmation: true,
      signals,
      confirmationReason: zeroSignals
        ? 'Insufficient version-specific QIF metric definitions found to determine NAAC manual version reliably. Confirm manual edition manually.'
        : 'Conflicting metric indicators from multiple NAAC manual editions detected. Confirm applicable NAAC manual version manually.'
    };
  }

  if (preScore >= revScore && preScore >= autoScore && (preScore >= 2 || (preScore === 1 && isAffiliated && !hasExplicitAutonomous))) {
    return {
      manualFamily: 'AFFILIATED_PRE2020_RAF',
      institutionCategory: 'Affiliated UG/PG College',
      manualVersionLabel: 'NAAC Affiliated UG/PG College Manual (Pre-2020 34-Metric RAF)',
      confidence: Math.min(98, 64 + preScore * 3 + (isAffiliated ? 4 : 0)),
      requiresManualConfirmation: false,
      signals: isAffiliated ? ['Affiliated institution status verified', ...pre2020Signals] : pre2020Signals
    };
  }

  if (revScore >= preScore && revScore >= autoScore && !hasExplicitAutonomous) {
    return {
      manualFamily: 'AFFILIATED_REVISED_RAF',
      institutionCategory: 'Affiliated UG/PG College',
      manualVersionLabel: 'NAAC Affiliated UG/PG College Manual (Revised 2020+ RAF)',
      confidence: Math.min(98, 66 + revScore * 5 + (isAffiliated ? 4 : 0)),
      requiresManualConfirmation: false,
      signals: isAffiliated ? ['Affiliated institution status verified', ...revisedAffSignals] : revisedAffSignals
    };
  }

  if (autoScore >= 2 || (hasExplicitAutonomous && !isAffiliated)) {
    return {
      manualFamily: 'AUTONOMOUS_COLLEGE_UNIVERSITY',
      institutionCategory: 'Autonomous College / University',
      manualVersionLabel: 'NAAC Autonomous College / University Manual',
      confidence: Math.min(98, 66 + autoScore * 6),
      requiresManualConfirmation: false,
      signals: autonomousSignals
    };
  }

  return {
    manualFamily: 'UNIDENTIFIED_MANUAL',
    institutionCategory: 'Unidentified / Ambiguous Institution Category',
    manualVersionLabel: 'Unidentified / Ambiguous NAAC Manual Version (Confirmation Required)',
    confidence: 35,
    requiresManualConfirmation: true,
    signals: [...pre2020Signals, ...revisedAffSignals, ...autonomousSignals],
    confirmationReason: 'Only partial/single-version cue detected; human confirmation required before finalizing NAAC manual version.'
  };
}

export function detectNaacManualType(fullText: string = '', pages: ExtractedPage[] = []): NAACManualType {
  return detectNaacManualProfile(fullText, pages).manualFamily;
}

export function getScopedKnowledgeBase(
  manualFamily: NAACManualFamily,
  targetSubCriterion?: string
): CriterionKnowledgeMetric[] {
  const effectiveFamily: NAACManualFamily = manualFamily === 'UNIDENTIFIED_MANUAL'
    ? 'AFFILIATED_REVISED_RAF'
    : manualFamily;

  const base = (targetSubCriterion && targetSubCriterion.startsWith('2.'))
    ? CRITERION_2_KNOWLEDGE_BASE
    : (targetSubCriterion && targetSubCriterion.startsWith('1.')
        ? CRITERION_1_KNOWLEDGE_BASE
        : ALL_CRITERIA_KNOWLEDGE_BASE);

  const dedup = new Map<string, CriterionKnowledgeMetric>();
  for (const item of base) {
    if (targetSubCriterion && targetSubCriterion !== 'All' && item.sub_criterion !== targetSubCriterion) {
      continue;
    }
    const families = item.manual_families || (
      item.manual_type === 'AUTONOMOUS'
        ? ['AUTONOMOUS_COLLEGE_UNIVERSITY']
        : (item.manual_type === 'AFFILIATED'
            ? ['AFFILIATED_REVISED_RAF']
            : ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'])
    );
    if (families.includes(effectiveFamily) && !dedup.has(item.metric_id)) {
      dedup.set(item.metric_id, item);
    }
  }
  return Array.from(dedup.values());
}

export const CRITERION_1_KNOWLEDGE_BASE: CriterionKnowledgeMetric[] = [
  // =========================================================================
  // 1.1 Curricular Planning & Implementation
  // =========================================================================
  {
    metric_id: '1.1.1',
    sub_criterion: '1.1',
    criterion: '1',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['curriculum delivery', 'academic calendar', 'lesson plan', 'internal assessment', 'course outcome', 'affiliated'],
    checkpoints: [
      { checkpoint_id: '1.1.1-CP1', name: 'Academic Calendar & Delivery Schedule Adherence', expected_artifact: 'Academic Calendar Adherence Logs & CIE Schedules', keywords: ['academic calendar', 'continuous internal assessment', 'cie', 'lesson plan', 'semester plan'] },
      { checkpoint_id: '1.1.1-CP2', name: 'Departmental Course Files, Audits & Mentoring Logs', expected_artifact: 'Course Files, Timetable Allocations & Academic Audit Reports', keywords: ['course file', 'curriculum delivery', 'lesson plan', 'audited', 'bridge course', 'mentoring'] }
    ],
    title: 'Curricular Planning and Effective Curriculum Delivery Process',
    requirement_description: 'The institution ensures effective curriculum delivery through a well-planned and documented process including adherence to academic calendar, lesson plans, and continuous internal evaluation.',
    expected_evidence: 'Academic Calendar, Lesson Plans, Departmental Timetables, Course Files & Internal Audit Records',
    evidence_type: 'Academic Calendar & Delivery Records',
    keywords: ['effective curriculum delivery', 'well planned and documented process', 'academic calendar', 'lesson plan', 'continuous internal assessment', 'course file'],
    validation_rules: ['Verified documented process for curriculum delivery and academic calendar adherence'],
    scoring_weight: 20,
    gap_conditions: 'Departmental course files, lesson plans, or internal audit logs require upload/verification.',
    recommendation_template: 'Compile and upload signed departmental course files, semester lesson plans, academic calendars, and IQAC/university audit records.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 1 — Curricular Aspects)',
    what_is_missing_default: 'Signed Departmental Course Files, Lesson Plans & Academic Audit Logs',
    why_it_matters_default: 'Metric 1.1.1 verifies structured curriculum delivery aligned with academic schedules.',
    what_to_do_default: 'Upload countersigned lesson plans, academic calendar adherence logs, and internal academic audit reports.',
    how_to_verify_default: 'Inspect academic calendar dates, lesson plan execution records, and audit signatures.'
  },
  {
    metric_id: '1.1.2',
    sub_criterion: '1.1',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['certificate/diploma program', 'certificate/diploma', 'diploma program introduced', 'last five years'],
    mismatch_concepts: ['syllabus revision', 'revision was carried out'],
    checkpoints: [
      { checkpoint_id: '1.1.2-CP1', name: 'Certificate / Diploma Program Sanction & Curriculum Catalog', expected_artifact: 'Year-wise List of Certificate/Diploma Programs Introduced with Approvals & Syllabi', keywords: ['certificate/diploma', 'diploma program', 'introduced during the last five years', 'details of the certificate'] }
    ],
    title: 'Number of Certificate / Diploma Programs Introduced During the Last Five Years',
    requirement_description: 'Number of certificate/diploma programs introduced across the institution year-wise during the last five years.',
    expected_evidence: 'Approved Brochures, Syllabi, Academic Council/BoS Approvals & Year-wise Lists of Certificate/Diploma Programs',
    evidence_type: 'Certificate / Diploma Program Registers',
    keywords: ['certificate/diploma program', 'diploma programs introduced', 'last five years', 'details of the certificate'],
    validation_rules: ['Program list reconciled year-wise with formal approval notices and syllabi'],
    scoring_weight: 15,
    gap_conditions: 'Supporting brochures, syllabi, and formal approvals for introduced certificate/diploma programs require upload.',
    recommendation_template: 'Upload the official year-wise master list of certificate/diploma programs introduced alongside brochures, contact-hour syllabi, and approval letters.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'Signed Certificate/Diploma Program Lists, Brochures & Approval Letters',
    why_it_matters_default: 'Documents institutional flexibility in introducing new skill-based certificate and diploma programs.',
    what_to_do_default: 'Attach the approved year-wise list of certificate/diploma programs with syllabi and student enrollment details.',
    how_to_verify_default: 'Verify program commencement notices and syllabi against the reported 5-year counts.'
  },
  {
    metric_id: '1.1.2',
    sub_criterion: '1.1',
    criterion: '1',
    manual_type: 'AUTONOMOUS',
    manual_families: ['AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['syllabus revision', 'revision was carried out', 'old vs new'],
    mismatch_concepts: ['certificate/diploma program introduced'],
    checkpoints: [
      { checkpoint_id: '1.1.2-CP1', name: 'Academic Council Syllabus Revision Approval', expected_artifact: 'Academic Council Notification & Resolution Orders', keywords: ['academic council', 'resolution', 'syllabus revision', 'revision was carried out'] },
      { checkpoint_id: '1.1.2-CP2', name: 'Comparative Course Delta Matrix (Old vs New)', expected_artifact: 'Comparative Course Delta Matrices Highlighting Revision %', keywords: ['delta', 'old vs new', 'revised courses', 'percentage of programmes'] }
    ],
    title: 'Percentage of Programmes where Syllabus Revision was Carried Out (Last 5 Years)',
    requirement_description: 'Percentage of programmes in which syllabus revision was carried out during the last five years, backed by comparative old vs new course delta matrices.',
    expected_evidence: 'Official Syllabus Revision Notification, Comparative Course Delta Matrices (Old vs New), and Academic Council Approval Notices',
    evidence_type: 'Curriculum Revision Notification',
    keywords: ['syllabus revision', 'curriculum revision', 'revision percentage', 'percentage of programmes', 'old vs new', 'comparison matrix'],
    validation_rules: ['Minimum 20% course delta highlighted per revised programme', 'Academic Council notification verified'],
    scoring_weight: 15,
    gap_conditions: 'Comparative course delta tables (old vs new) or Academic Council notifications not verified.',
    recommendation_template: 'Upload Academic Council/BoS resolutions and comparative old-versus-new syllabus delta matrices showing revision percentages.',
    mandatory: true,
    framework_version: 'NAAC Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Comparative Course Delta Matrices (Old vs New) & Academic Council Approval Notices',
    why_it_matters_default: 'Quantitative proof of curriculum dynamism requires comparative old-vs-new delta matrices.',
    what_to_do_default: 'Publish approved syllabus revision matrices certified by Academic Council and Board of Studies.',
    how_to_verify_default: 'Verify Academic Council resolutions, BoS minutes, and program revision delta percentages.'
  },
  {
    metric_id: '1.1.3',
    sub_criterion: '1.1',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['participation of full time teachers', 'various bodies', 'bos', 'academic council'],
    mismatch_concepts: ['employability', 'entrepreneurship', 'skill development'],
    checkpoints: [
      { checkpoint_id: '1.1.3-CP1', name: 'Faculty Participation in University BoS / Academic Council', expected_artifact: 'University Nomination Letters, Appointment Orders & Meeting Attendance Certificates', keywords: ['participation of full time teachers', 'various bodies', 'bos', 'academic council', 'teachers participating'] }
    ],
    title: 'Percentage of Participation of Full-Time Teachers in Various Academic Bodies (BoS & Academic Council)',
    requirement_description: 'Percentage of participation of full time teachers in various bodies of the Universities/Autonomous Colleges/Other Colleges such as BoS and Academic Council during the last five years.',
    expected_evidence: 'University Nomination Letters, BoS / Academic Council Membership Orders & Year-wise Participation Records',
    evidence_type: 'BoS / Academic Council Nomination Records',
    keywords: ['participation of full time teachers', 'various bodies', 'bos', 'academic council', 'teachers participating'],
    validation_rules: ['Official university/college nomination orders verified against year-wise counts'],
    scoring_weight: 10,
    gap_conditions: 'Official university nomination orders or BoS/Academic Council participation letters require upload and DVV reconciliation.',
    recommendation_template: 'Collect university nomination letters, Academic Council/BoS attendance proofs, and reconcile teacher counts against DVV records.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'University Nomination Letters & BoS / Academic Council Attendance Certificates',
    why_it_matters_default: 'Demonstrates faculty engagement in university-level curriculum design and governance.',
    what_to_do_default: 'Upload signed university nomination letters and BoS/Academic Council meeting attendance records.',
    how_to_verify_default: 'Cross-check faculty nomination dates against affiliating university orders.'
  },
  {
    metric_id: '1.1.3',
    sub_criterion: '1.1',
    criterion: '1',
    manual_type: 'AUTONOMOUS',
    manual_families: ['AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['employability', 'entrepreneurship', 'skill development'],
    mismatch_concepts: ['participation of full time teachers in various bodies'],
    checkpoints: [
      { checkpoint_id: '1.1.3-CP1', name: 'Course Syllabi Highlighting Employability & Skills', expected_artifact: 'Course Syllabi with Units Focused on Employability/Skills/Entrepreneurship', keywords: ['employability', 'entrepreneurship', 'skill development', 'practical training'] },
      { checkpoint_id: '1.1.3-CP2', name: 'Department Skill & Employability Mapping Matrix', expected_artifact: 'Department-wise Skill Course Outcome Mapping Matrix', keywords: ['mapping', 'matrix', 'courses having focus', 'course outcome'] }
    ],
    title: 'Average Percentage of Courses Having Focus on Employability, Entrepreneurship & Skill Development',
    requirement_description: 'Average percentage of courses having focus on employability/entrepreneurship/skill development offered across all programs.',
    expected_evidence: 'Course Syllabi with Highlighted Units Focusing on Employability/Skill/Entrepreneurship, Department Mapping Matrix, and BoS Approval',
    evidence_type: 'Academic Council Approval',
    keywords: ['employability', 'entrepreneurship', 'skill development', 'industry relevant', 'practical training'],
    validation_rules: ['Highlight exact syllabus lines and course outcome codes addressing skills/employability'],
    scoring_weight: 10,
    gap_conditions: 'Course syllabi unit highlighting or department mapping matrices not fully verified.',
    recommendation_template: 'Upload course syllabi highlighting employability units alongside BoS minutes and department skill mapping matrices.',
    mandatory: true,
    framework_version: 'NAAC Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Course Syllabi with Highlighted Skill/Employability Units & Department Mapping Matrices',
    why_it_matters_default: 'Demonstrates alignment of curricular modules with graduate employability and entrepreneurship.',
    what_to_do_default: 'Maintain department-wise course mapping matrices with syllabus unit excerpts.',
    how_to_verify_default: 'Cross-reference course outcomes (COs) and highlighted syllabus units with department syllabi.'
  },

  // =========================================================================
  // 1.2 Academic Flexibility
  // =========================================================================
  {
    metric_id: '1.2.1',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['new courses introduced', 'new courses', 'total number of courses'],
    mismatch_concepts: ['certificate/value added courses offered', 'moocs, swayam, nptel'],
    checkpoints: [
      { checkpoint_id: '1.2.1-CP1', name: 'New Courses Introduced Master List & Approvals', expected_artifact: 'Program-wise Master List of Newly Introduced Courses, Syllabi & Academic Council/University Sanctions', keywords: ['new courses introduced', 'how many new courses', 'details of the new courses'] }
    ],
    title: 'Percentage of New Courses Introduced Out of the Total Number of Courses Across All Programs (Last 5 Years)',
    requirement_description: 'Percentage of new courses introduced out of the total number of courses across all programs offered during the last five years.',
    expected_evidence: 'Approved Program Structures, New Course Syllabi, University/Academic Council Notifications & DVV-Reconciled Course Lists',
    evidence_type: 'New Courses Catalog & University Sanctions',
    keywords: ['new courses introduced', 'how many new courses', 'details of the new courses', 'total number of courses'],
    validation_rules: ['New course counts match unique course codes across programs during last five years'],
    scoring_weight: 15,
    gap_conditions: 'Certified master list of newly introduced courses and university/Academic Council approval documents require verification.',
    recommendation_template: 'Upload the certified list of newly introduced courses with unique course codes, syllabi, and university notifications matching DVV figures.',
    mandatory: true,
    framework_version: 'NAAC Pre-2020 Affiliated / Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Certified Master List of Newly Introduced Courses with Syllabi & Approval Notifications',
    why_it_matters_default: 'Evaluates curriculum renewal and introduction of contemporary courses across programs.',
    what_to_do_default: 'Provide certified course catalogs marking newly introduced course codes and university approval orders.',
    how_to_verify_default: 'Reconcile newly introduced course count against total courses across all programs.'
  },
  {
    metric_id: '1.2.1',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_REVISED_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['certificate', 'value added', 'value-added', 'moocs', 'swayam', 'nptel'],
    mismatch_concepts: ['new courses introduced out of the total number of courses'],
    checkpoints: [
      { checkpoint_id: '1.2.1-CP1', name: 'Notification & Approved List of Add-on / Value-Added Courses', expected_artifact: 'Course Notification & Official List of Certificate / Value-Added Courses', keywords: ['certificate', 'value added', 'value-added', 'moocs', 'swayam', 'nptel'] },
      { checkpoint_id: '1.2.1-CP2', name: 'Course Curriculum Structure & Contact Hours (>=30 Hours)', expected_artifact: 'Syllabi Specifying Minimum 30 Contact Hours & Assessment Procedures', keywords: ['30 contact hours', '30 hours', 'curriculum structure', 'course syllabus'] }
    ],
    title: 'Number of Certificate / Value-Added Courses Offered & Online MOOCs (SWAYAM/NPTEL)',
    requirement_description: 'Number of Certificate/Value added courses offered and online courses of MOOCs, SWAYAM, NPTEL etc. where students have enrolled and completed during the last five years.',
    expected_evidence: 'Brochures, Course Syllabi (>=30 Hours), Student Enrollment Lists, and Completion Logs',
    evidence_type: 'Certificate Course Catalog & Rosters',
    keywords: ['certificate/value added courses offered', 'online courses of moocs', 'swayam', 'nptel', 'value-added courses'],
    validation_rules: ['Verified roster of certificate/value-added courses offered across the 5-year period with >=30 hours syllabus'],
    scoring_weight: 15,
    gap_conditions: 'Brochures, >=30 hour syllabi, and student completion records for certificate/value-added courses require verification.',
    recommendation_template: 'Compile signed brochures, >=30-hour course syllabi, student enrollment rosters, and completion certificates.',
    mandatory: true,
    framework_version: 'NAAC Revised Affiliated UG/PG Manual (Criterion 1)',
    what_is_missing_default: 'Master List of Certificate/Value-Added Courses with Syllabi & Contact-Hour Logs',
    why_it_matters_default: 'Evaluates institutional initiative in enriching student skills through supplementary certified programs.',
    what_to_do_default: 'Maintain comprehensive dossiers for all certificate courses including syllabi, attendance registers, and certificates.',
    how_to_verify_default: 'Verify course commencement notices, >=30-hour syllabi, and student enrollment registers.'
  },
  {
    metric_id: '1.2.2',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['choice based credit system', 'cbcs', 'elective course system', 'programs in which cbcs'],
    mismatch_concepts: ['percentage of students enrolled in certificate', 'value added courses'],
    checkpoints: [
      { checkpoint_id: '1.2.2-CP1', name: 'CBCS / Elective Course System Implementation Proofs', expected_artifact: 'University Regulations / Curriculum Structure Showing CBCS / Elective Implementation Across Programs', keywords: ['choice based credit system', 'cbcs', 'elective course system', 'programs in which cbcs'] }
    ],
    title: 'Percentage of Programs in Which Choice Based Credit System (CBCS) / Elective Course System Has Been Implemented',
    requirement_description: 'Percentage of programs in which Choice Based Credit System (CBCS) / elective course system has been implemented across the institution.',
    expected_evidence: 'University / Institutional Academic Regulations, Minutes of BoS/Academic Council, and Program Structure Showing CBCS/Electives',
    evidence_type: 'CBCS Implementation & Regulation Records',
    keywords: ['choice based credit system', 'cbcs', 'elective course system', 'programs in which cbcs'],
    validation_rules: ['CBCS / elective structure documented in university regulations and program curricula'],
    scoring_weight: 14,
    gap_conditions: 'Official university CBCS regulations, BoS minutes, and program elective baskets require attachment.',
    recommendation_template: 'Upload university academic regulations confirming CBCS/elective structure along with program-wise elective course lists.',
    mandatory: true,
    framework_version: 'NAAC Pre-2020 Affiliated / Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'University Academic Regulations & Program-Wise CBCS / Elective Course Lists',
    why_it_matters_default: 'Verifies academic flexibility through credit choice and interdisciplinary/departmental electives.',
    what_to_do_default: 'Upload affiliating university/statutory CBCS notifications and program curriculum structures.',
    how_to_verify_default: 'Verify program count implementing CBCS/elective system against total offered programs.'
  },
  {
    metric_id: '1.2.2',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_REVISED_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['students enrolled in certificate', 'value added courses', 'online courses of moocs'],
    mismatch_concepts: ['choice based credit system', 'elective course system'],
    checkpoints: [
      { checkpoint_id: '1.2.2-CP1', name: 'Enrolled Student Attendance Registers in Certificate Courses', expected_artifact: 'Year-wise Student Enrollment Lists & Signed Attendance Sheets', keywords: ['students enrolled in certificate', 'attendance register', 'enrollment list'] },
      { checkpoint_id: '1.2.2-CP2', name: 'Course Completion Certificates Issued to Students', expected_artifact: 'Sample Completion Certificates Issued to Enrolled Students', keywords: ['completion certificates', 'certificates issued', 'swayam', 'nptel'] }
    ],
    title: 'Percentage of Students Enrolled in Certificate / Value-Added Courses & Online MOOCs',
    requirement_description: 'Percentage of students enrolled in Certificate/Value added courses and also completed online courses of MOOCs, SWAYAM, NPTEL etc. as against total students during last 5 years.',
    expected_evidence: 'Student Enrollment Registers, Signed Attendance Sheets, and Completion Certificates',
    evidence_type: 'Student Certificate Enrollment Registers',
    keywords: ['percentage of students enrolled in certificate', 'value added courses', 'online courses of moocs'],
    validation_rules: ['Student enrollment reconciled year-wise with unique roll numbers and completion certificates'],
    scoring_weight: 15,
    gap_conditions: 'Signed attendance registers and completion certificates for enrolled students require verification.',
    recommendation_template: 'Upload year-wise student enrollment rosters with roll numbers, attendance sheets, and completion certificates.',
    mandatory: true,
    framework_version: 'NAAC Revised Affiliated UG/PG Manual (Criterion 1)',
    what_is_missing_default: 'Consolidated Student Enrollment Registers, Attendance Logs & Completion Certificates',
    why_it_matters_default: 'Measures student participation in supplementary value-added learning.',
    what_to_do_default: 'Reconcile unique student enrollments against Extended Profile 1.1 and attach completion proofs.',
    how_to_verify_default: 'Audit year-wise student enrollment rosters and sample completion certificates.'
  },
  {
    metric_id: '1.2.3',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['subject related certificate', 'certificate/ diploma programs/add- on programs', 'students enrolled'],
    mismatch_concepts: ['credit transfer policy'],
    checkpoints: [
      { checkpoint_id: '1.2.3-CP1', name: 'Student Enrollment in Subject-Related Certificate / Diploma / Add-on Programs', expected_artifact: 'Year-wise Student Enrollment Lists, Attendance Records & Certificates for Add-on/Certificate Programs', keywords: ['subject related certificate', 'diploma programs/add', 'students enrolled in each of the certificate'] }
    ],
    title: 'Average Percentage of Students Enrolled in Subject-Related Certificate / Diploma / Add-on Programs',
    requirement_description: 'Average percentage of students enrolled in subject related Certificate/Diploma programs/Add-on programs as against the total number of students during the last five years.',
    expected_evidence: 'Subject-Related Certificate/Add-on Enrollment Lists, Attendance Sheets & Completion Certificates',
    evidence_type: 'Add-on Certificate Enrollment Records',
    keywords: ['subject related certificate', 'diploma programs/add', 'add-on programs', 'students enrolled'],
    validation_rules: ['Year-wise participant lists reconciled with Extended Profile total student counts'],
    scoring_weight: 12,
    gap_conditions: 'Student enrollment lists, attendance records, and completion certificates for add-on programs require upload.',
    recommendation_template: 'Upload year-wise enrollment rosters, attendance sheets, and completion certificates for all subject-related add-on programs.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'Year-wise Add-on Program Enrollment Lists, Attendance Sheets & Certificates',
    why_it_matters_default: 'Demonstrates student participation in curriculum-supplementing certificate/diploma programs.',
    what_to_do_default: 'Compile participant lists and signed attendance records matching reported percentages.',
    how_to_verify_default: 'Cross-check year-wise student counts against official admission rolls and certificates.'
  },
  {
    metric_id: '1.2.3',
    sub_criterion: '1.2',
    criterion: '1',
    manual_type: 'AUTONOMOUS',
    manual_families: ['AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['moocs', 'swayam', 'nptel', 'credit transfer', 'equivalence policy'],
    mismatch_concepts: ['subject related certificate'],
    checkpoints: [
      { checkpoint_id: '1.2.3-CP1', name: 'MOOCs Credit Transfer Policy & Equivalence Approvals', expected_artifact: 'Academic Council Credit Transfer Policy & Student Marksheet Transcripts', keywords: ['moocs', 'swayam', 'credit transfer', 'equivalence'] }
    ],
    title: 'Add-on / Certificate / Value-Added Programs & Credit Transfer Policy (MOOCs/SWAYAM/NPTEL)',
    requirement_description: 'Institution offers certificate and value-added programs along with credit transfer provisions for online MOOCs.',
    expected_evidence: 'Institutional Credit Transfer Policy, MOOC Grade Equivalence Notifications & Approval Certificates',
    evidence_type: 'MOOCs Credit Transfer Policy',
    keywords: ['moocs', 'swayam', 'nptel', 'credit transfer', 'equivalence policy'],
    validation_rules: ['Formal credit transfer resolution passed by Academic Council'],
    scoring_weight: 14,
    gap_conditions: 'Credit transfer equivalence policy or student grade transcripts require formal notification.',
    recommendation_template: 'Upload Academic Council credit transfer resolutions and sample student credit transfer transcripts.',
    mandatory: false,
    framework_version: 'NAAC Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Institutional Credit Transfer & Grade Equivalence Policy for Online MOOCs',
    why_it_matters_default: 'Promotes digital education integration through formal credit equivalence.',
    what_to_do_default: 'Adopt UGC MOOC credit transfer regulations via Academic Council resolution.',
    how_to_verify_default: 'Verify student credit transfer records and Academic Council notifications.'
  },

  // =========================================================================
  // 1.3 Curriculum Enrichment
  // =========================================================================
  {
    metric_id: '1.3.1',
    sub_criterion: '1.3',
    criterion: '1',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['crosscutting', 'cross- cutting', 'cross cutting', 'gender', 'environment and sustainability', 'human values', 'professional ethics'],
    checkpoints: [
      { checkpoint_id: '1.3.1-CP1', name: 'Cross-Cutting Issues Curriculum Integration (Gender, Environment, Values, Ethics)', expected_artifact: 'Course List & Syllabi Excerpts Addressing Cross-Cutting Issues', keywords: ['gender', 'environment', 'sustainability', 'human values', 'professional ethics', 'cross'] }
    ],
    title: 'Integration of Crosscutting Issues (Gender, Environment & Sustainability, Human Values, Professional Ethics)',
    requirement_description: 'Institution integrates crosscutting issues relevant to Gender, Environment and Sustainability, Human Values and Professional Ethics into the curriculum.',
    expected_evidence: 'Course Lists, Highlighted University/Institutional Syllabi Excerpts & Activity Reports',
    evidence_type: 'Cross-Cutting Syllabus Modules',
    keywords: ['crosscutting', 'cross- cutting', 'gender', 'environment and sustainability', 'human values', 'professional ethics'],
    validation_rules: ['Courses addressing Gender, Environment, Human Values, and Professional Ethics identified in curriculum'],
    scoring_weight: 15,
    gap_conditions: 'Consolidated list and description of courses addressing cross-cutting themes require primary syllabus documentation.',
    recommendation_template: 'Upload the structured mapping of courses addressing Ethics, Gender, Environment, and Human Values with highlighted syllabus units.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 1 — Curricular Aspects)',
    what_is_missing_default: 'Course Mapping & Highlighted Syllabi Addressing Cross-Cutting Issues',
    why_it_matters_default: 'Verifies integration of ethical, environmental, and gender-equity perspectives into curriculum delivery.',
    what_to_do_default: 'Compile university/course syllabi highlighting cross-cutting modules alongside co-curricular activity reports.',
    how_to_verify_default: 'Cross-check syllabus course codes against institutional narrative claims.'
  },
  {
    metric_id: '1.3.2',
    sub_criterion: '1.3',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['value added courses', 'value-added courses', 'transferable and life skills', 'life skills'],
    mismatch_concepts: ['undertaking project work', 'field projects / internships'],
    checkpoints: [
      { checkpoint_id: '1.3.2-CP1', name: 'Value-Added Courses Imparting Transferable & Life Skills', expected_artifact: 'Brochures, Syllabi, Student Lists & Certificates for Value-Added Life Skills Courses', keywords: ['value added courses', 'transferable and life skills', 'value-added courses', 'life skills'] }
    ],
    title: 'Number of Value-Added Courses Imparting Transferable and Life Skills Offered (Last 5 Years)',
    requirement_description: 'Number of value added courses imparting transferable and life skills offered during the last five years.',
    expected_evidence: 'Brochures, Syllabi, Enrollment Rosters, Attendance Records & Certificates for Value-Added Life-Skill Courses',
    evidence_type: 'Value-Added Courses Catalog & Rosters',
    keywords: ['value added courses imparting transferable and life skills', 'value-added courses', 'life skills'],
    validation_rules: ['Courses distinct from regular curriculum, >=30 hours duration, reconciled with DVV count'],
    scoring_weight: 15,
    gap_conditions: 'Brochures, course curricula, and attendance sheets for value-added life-skill courses require upload and DVV verification.',
    recommendation_template: 'Upload course brochures, syllabus outlines, signed attendance rosters, and completion certificates reconciling with DVV-accepted course count.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'Brochures, Syllabi & Signed Attendance Lists for Value-Added Life-Skill Courses',
    why_it_matters_default: 'Verifies institutional offering of value-added courses enhancing transferable and life skills.',
    what_to_do_default: 'Compile course brochures, attendance registers, and student certificates matching DVV verified count.',
    how_to_verify_default: 'Verify course duration, transferable/life-skill syllabus focus, and participant rosters.'
  },
  {
    metric_id: '1.3.2',
    sub_criterion: '1.3',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_REVISED_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['undertaking project work', 'field work', 'internships'],
    mismatch_concepts: ['value added courses imparting transferable and life skills'],
    checkpoints: [
      { checkpoint_id: '1.3.2-CP1', name: 'Student Lists Undertaking Project Work / Field Work / Internships', expected_artifact: 'Program-wise Student Lists, Internship Letters & Project Certificates', keywords: ['undertaking project work', 'field work', 'internships'] }
    ],
    title: 'Percentage of Students Undertaking Project Work / Field Work / Internships',
    requirement_description: 'Percentage of students undertaking project work/field work/ internships (Data for the latest completed academic year).',
    expected_evidence: 'Consolidated Student Project Lists, Internship Completion Letters, Field Study Reports, and Guide Sign-Off Rosters',
    evidence_type: 'Student Project & Field Work Registers',
    keywords: ['percentage of students undertaking project work', 'field work', 'internships'],
    validation_rules: ['Participating student counts reconciled with Extended Profile 1.1 and backed by project/internship proofs'],
    scoring_weight: 15,
    gap_conditions: 'Certified project/internship student lists and completion certificates require verification.',
    recommendation_template: 'Upload certified department-wise lists of students completing projects/internships along with organization certificates.',
    mandatory: true,
    framework_version: 'NAAC Revised Affiliated UG/PG Manual (Criterion 1)',
    what_is_missing_default: 'Consolidated Project/Internship Student Lists & Completion Certificates',
    why_it_matters_default: 'Validates experiential learning through fieldwork, internships, and projects.',
    what_to_do_default: 'Maintain department project/internship completion registers signed by HoDs and industry mentors.',
    how_to_verify_default: 'Verify student project/internship completion letters and unique headcounts.'
  },
  {
    metric_id: '1.3.2',
    sub_criterion: '1.3',
    criterion: '1',
    manual_type: 'AUTONOMOUS',
    manual_families: ['AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['value-added', '30+ contact hours', 'internships', 'field work'],
    checkpoints: [
      { checkpoint_id: '1.3.2-CP1', name: 'Value-Added Courses (>=30 Contact Hours) & Student Project/Internship Dossiers', expected_artifact: 'Syllabi, Attendance Registers, Completion Certificates & Internship Logs', keywords: ['value-added', 'contact hours', 'internships', 'student projects'] }
    ],
    title: 'Value-Added Certificate Courses & Student Projects / Field Work / Internships',
    requirement_description: 'Value-added courses offered with 30+ contact hours and students undertaking field work/internships/project work.',
    expected_evidence: 'List of Value-Added Courses with Syllabi, Attendance Registers & Internship Completion Logs',
    evidence_type: 'Value-Added Course & Internship Registers',
    keywords: ['value-added courses', 'contact hours', 'internships', 'student projects', 'field work'],
    validation_rules: ['Courses have >=30 contact hours and verified student completion records'],
    scoring_weight: 15,
    gap_conditions: 'Course syllabi, attendance rosters, and project registers require compilation.',
    recommendation_template: 'Upload >=30-hour course syllabi, signed attendance logs, and student internship completion letters.',
    mandatory: true,
    framework_version: 'NAAC Autonomous Manual (Criterion 1)',
    what_is_missing_default: '30+ Hour Value-Added Syllabi, Attendance Rosters & Internship Logs',
    why_it_matters_default: 'Verifies curriculum enrichment with authenticated student participation.',
    what_to_do_default: 'Maintain student attendance sheets and graded certificates for value-added courses.',
    how_to_verify_default: 'Verify contact hours, attendance rosters, and project completion letters.'
  },
  {
    metric_id: '1.3.3',
    sub_criterion: '1.3',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['field projects', 'internships', 'students undertaking field projects'],
    checkpoints: [
      { checkpoint_id: '1.3.3-CP1', name: 'Program-wise Field Projects & Internships Student Participation', expected_artifact: 'Program List, Participating Student Rosters & Internship/Project Completion Letters', keywords: ['field projects', 'internships', 'students undertaking field projects'] }
    ],
    title: 'Percentage of Students Undertaking Field Projects / Internships',
    requirement_description: 'Percentage of students undertaking field projects / internships during the latest completed academic year.',
    expected_evidence: 'Program-wise Project / Internship Participation Lists, Supervisor Endorsements & Completion Letters',
    evidence_type: 'Field Project & Internship Records',
    keywords: ['students undertaking field projects', 'field projects / internships', 'field projects or internships'],
    validation_rules: ['Participant student lists reconciled against DVV-accepted unique student counts'],
    scoring_weight: 15,
    gap_conditions: 'Supporting student project/internship completion certificates and program rosters require upload and DVV reconciliation.',
    recommendation_template: 'Upload program-wise student rosters, internship completion certificates on company letterheads, and DVV reconciliation tables.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'Student Field Project / Internship Participation Rosters & Completion Letters',
    why_it_matters_default: 'Verifies practical industry/field exposure of students within academic programs.',
    what_to_do_default: 'Archive internship completion letters and authenticated project lists matching DVV counts.',
    how_to_verify_default: 'Cross-check unique student participants against university project exam lists.'
  },

  // =========================================================================
  // 1.4 Feedback System
  // =========================================================================
  {
    metric_id: '1.4.1',
    sub_criterion: '1.4',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['structured feedback received', 'design and review of syllabus', 'stakeholders', 'students', 'teachers', 'employers', 'alumni'],
    checkpoints: [
      { checkpoint_id: '1.4.1-CP1', name: 'Structured Stakeholder Feedback Forms for Syllabus Design & Review', expected_artifact: 'Sample Filled Feedback Forms Across Stakeholders (Students, Teachers, Employers, Alumni, Parents) & Analysis', keywords: ['structured feedback received', 'design and review of syllabus', 'employers', 'alumni', 'parents'] }
    ],
    title: 'Structured Feedback Received from Stakeholders for Design & Review of Syllabus',
    requirement_description: 'Structured feedback received from 1) Students, 2) Teachers, 3) Employers, 4) Alumni and 5) Parents for design and review of syllabus (Semester wise / Year wise).',
    expected_evidence: 'Structured Stakeholder Feedback Forms (Sample Filled), Consolidated Summary Sheets & Website URLs',
    evidence_type: 'Stakeholder Syllabus Feedback Forms',
    keywords: ['structured feedback received', 'design and review of syllabus', 'students', 'teachers', 'employers', 'alumni', 'parents'],
    validation_rules: ['Feedback instruments and sample responses verified across selected stakeholder groups'],
    scoring_weight: 10,
    gap_conditions: 'Filled sample stakeholder feedback forms and tabulated summaries require upload for verification.',
    recommendation_template: 'Upload sample filled feedback questionnaires from Students, Teachers, Employers, Alumni, and Parents along with consolidated summaries.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 1)',
    what_is_missing_default: 'Filled Stakeholder Feedback Sample Forms & Tabulated Summaries',
    why_it_matters_default: 'Demonstrates structured multi-stakeholder inputs into curriculum review.',
    what_to_do_default: 'Collect and upload filled stakeholder feedback samples and public website links.',
    how_to_verify_default: 'Inspect sample forms and response tallies for each claimed stakeholder cohort.'
  },
  {
    metric_id: '1.4.1',
    sub_criterion: '1.4',
    criterion: '1',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_REVISED_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['academic performance and ambience', 'feedback', 'action taken report', 'institutional website'],
    checkpoints: [
      { checkpoint_id: '1.4.1-CP1', name: 'Structured Stakeholder Feedback Collection & ATR Public Disclosure', expected_artifact: 'Filled Stakeholder Feedback Forms, Analytical Report, Approved ATR & Website Link', keywords: ['feedback on the academic performance', 'action taken report', 'institutional website', 'stakeholders'] }
    ],
    title: 'Structured Stakeholder Feedback Collection & Action Taken Report (ATR) Hosted on Website',
    requirement_description: 'Institution obtains feedback on the academic performance and ambience of the institution from various stakeholders (Students, Teachers, Employers, Alumni) and action taken report on the feedback is made available on institutional website.',
    expected_evidence: 'Stakeholder Feedback Forms, Analytical Reports, Approved ATR & Public Website URLs',
    evidence_type: 'Stakeholder Feedback Analysis & ATR',
    keywords: ['feedback on the academic performance and ambience', 'various stakeholders', 'action taken report', 'institutional website'],
    validation_rules: ['Feedback collected across stakeholder groups and ATR hosted on public website'],
    scoring_weight: 20,
    gap_conditions: 'Filled feedback samples, Governing Body/IQAC approved ATR, and live website URL proof require verification.',
    recommendation_template: 'Upload stakeholder feedback analysis reports, approved ATR minutes, and live public website URL screenshots.',
    mandatory: true,
    framework_version: 'NAAC Revised Affiliated UG/PG Manual (Criterion 1)',
    what_is_missing_default: 'Approved Action Taken Report (ATR) & Live Website Hosting Proof',
    why_it_matters_default: 'Ensures closed-loop academic quality enhancement from stakeholder feedback.',
    what_to_do_default: 'Host the approved ATR on the public college website and archive stakeholder sample forms.',
    how_to_verify_default: 'Verify live website URL, ATR signatures, and sample feedback questionnaires.'
  },
  {
    metric_id: '1.4.1',
    sub_criterion: '1.4',
    criterion: '1',
    manual_type: 'AUTONOMOUS',
    manual_families: ['AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['stakeholder feedback', 'design and review of syllabus', 'students', 'teachers', 'employers', 'alumni'],
    checkpoints: [
      { checkpoint_id: '1.4.1-CP1', name: 'Structured 4-Stakeholder Feedback Collection & Analytics', expected_artifact: 'Questionnaires & Consolidated Stakeholder Feedback Reports', keywords: ['stakeholder feedback', 'student feedback', 'employer feedback', 'alumni feedback'] }
    ],
    title: 'Structured 4-Stakeholder Feedback Collection (Students, Teachers, Employers, Alumni)',
    requirement_description: 'Structured feedback for design and review of syllabus is obtained from Students, Teachers, Employers, and Alumni.',
    expected_evidence: 'Structured Feedback Questionnaires & Consolidated Analysis Reports',
    evidence_type: 'Stakeholder Feedback Forms & Analytics',
    keywords: ['stakeholder feedback', 'student feedback', 'teacher feedback', 'employer feedback', 'alumni feedback'],
    validation_rules: ['All 4 stakeholder groups documented with sample forms and analytics'],
    scoring_weight: 10,
    gap_conditions: 'Feedback analysis reports across all 4 stakeholder groups require upload.',
    recommendation_template: 'Upload structured feedback questionnaires and consolidated analytics for all 4 stakeholder groups.',
    mandatory: true,
    framework_version: 'NAAC Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Consolidated 4-Stakeholder Feedback Analysis Reports',
    why_it_matters_default: 'Mandates comprehensive feedback across all 4 designated cohorts.',
    what_to_do_default: 'Conduct structured annual feedback across all 4 stakeholder cohorts.',
    how_to_verify_default: 'Verify sample filled feedback forms and department analytics.'
  },
  {
    metric_id: '1.4.2',
    sub_criterion: '1.4',
    criterion: '1',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['feedback processes of the institution', 'feedback collected', 'action taken', 'website', 'feedback process'],
    checkpoints: [
      { checkpoint_id: '1.4.2-CP1', name: 'Feedback Process, Action Taken Report & Website Publication', expected_artifact: 'Signed Action Taken Report (ATR), Analysis Reports & Active Institutional Website URL', keywords: ['feedback processes of the institution', 'feedback collected, analysed and action taken', 'action taken report', 'website'] }
    ],
    title: 'Feedback Processes & Action Taken Report (ATR) Available on Institutional Website',
    requirement_description: 'Feedback processes of the institution: Feedback collected, analysed, action taken and feedback available on institutional website.',
    expected_evidence: 'Signed Stakeholder Feedback Analysis, Action Taken Report (ATR) & Institutional Website URL',
    evidence_type: 'Feedback Process & Public Website ATR',
    keywords: ['feedback processes of the institution', 'feedback collected', 'analysed', 'action taken', 'website'],
    validation_rules: ['Closed-loop feedback analysis and ATR hosted publicly on institutional website'],
    scoring_weight: 10,
    gap_conditions: 'Signed Action Taken Report (ATR), feedback analysis, and live institutional website URL require upload.',
    recommendation_template: 'Upload approved Action Taken Reports (ATRs), analysis summaries, and verifiable institutional website URL proofs.',
    mandatory: true,
    framework_version: 'NAAC Pre-2020 Affiliated / Autonomous Manual (Criterion 1)',
    what_is_missing_default: 'Signed Action Taken Report (ATR) & Live Website Hosting Link',
    why_it_matters_default: 'Verifies transparent closure and public disclosure of stakeholder feedback actions.',
    what_to_do_default: 'Publish feedback analysis and ATR on a permanent institutional website link and upload proof.',
    how_to_verify_default: 'Verify public URL, Governing Body/IQAC approval signatures, and ATR documents.'
  }
];

export const CRITERION_2_KNOWLEDGE_BASE: CriterionKnowledgeMetric[] = [
  // =========================================================================
  // 2.1 Student Enrollment and Profile
  // =========================================================================
  {
    metric_id: '2.1.1',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['other states and countries', 'students from other states', 'students coming from other states'],
    mismatch_concepts: ['seats filled against seats reserved', 'enrolment percentage'],
    checkpoints: [
      { checkpoint_id: '2.1.1-CP1', name: 'Other State & Foreign Student Enrolment Lists & Proofs', expected_artifact: 'Year-wise List of Students from Other States/Countries with Domicile/Admission Proofs', keywords: ['other states and countries', 'other states', 'students from other states'] }
    ],
    title: 'Average Percentage of Students from Other States and Countries (Last 5 Years)',
    requirement_description: 'Average percentage of students from other States and Countries during the last five years.',
    expected_evidence: 'Year-wise Lists of Students from Other States & Countries, Domicile Proofs & Institutional Admission Registers',
    evidence_type: 'Other-State & International Enrolment Lists',
    keywords: ['students from other states and countries', 'other states and countries', 'other states'],
    validation_rules: ['Student lists verified with domicile state / country codes against total admitted strength'],
    scoring_weight: 10,
    gap_conditions: 'Certified lists of out-of-state / international students with domicile proofs require upload for verification.',
    recommendation_template: 'Upload the certified year-wise list of students from other states and countries with state/domicile verification records.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Year-wise List of Students from Other States/Countries with Domicile Verification',
    why_it_matters_default: 'Reflects regional and national diversity of the student cohort.',
    what_to_do_default: 'Maintain certified lists of out-of-state and international students from admission registers.',
    how_to_verify_default: 'Check admission forms and domicile records for reported out-of-state student numbers.'
  },
  {
    metric_id: '2.1.1',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['enrolment percentage', 'sanctioned seats', 'students admitted'],
    mismatch_concepts: ['other states and countries'],
    checkpoints: [
      { checkpoint_id: '2.1.1-CP1', name: 'Sanctioned Intake & First-Year Admission Registers', expected_artifact: 'AICTE/University Sanction Letters & Admitted Student Registers', keywords: ['sanctioned seats', 'sanctioned intake', 'enrolment percentage', 'students admitted'] }
    ],
    title: 'Enrolment Percentage (Students Admitted vs Sanctioned Intake)',
    requirement_description: 'Enrolment percentage (Number of students admitted against sanctioned seats during the last five years).',
    expected_evidence: 'AICTE / Affiliating University Sanction Letters, Admission Allotment Slips, and Audited First-Year Admission Ledgers',
    evidence_type: 'Sanction Letters & Admission Registers',
    keywords: ['enrolment percentage', 'sanctioned seats', 'students admitted', 'sanctioned intake'],
    validation_rules: ['Sanctioned seat matrix matches university/AICTE orders and admitted student rolls'],
    scoring_weight: 20,
    gap_conditions: 'Official sanction letters and verified first-year admission registers require attachment.',
    recommendation_template: 'Upload AICTE/University intake sanction orders alongside audited first-year student admission registers.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'Official Sanction Letters & Verified Admission Allotment Registers',
    why_it_matters_default: 'Validates institutional demand ratio against approved intake.',
    what_to_do_default: 'Maintain certified annual intake sanction orders and admission rosters.',
    how_to_verify_default: 'Reconcile admitted student counts against sanctioned intake orders and Extended Profile 2.1.'
  },
  {
    metric_id: '2.1.2',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['average enrollment percentage', 'average enrolment percentage', 'admitted year-wise', 'sanctioned seats'],
    mismatch_concepts: ['seats filled against seats reserved', 'sc, st, obc'],
    checkpoints: [
      { checkpoint_id: '2.1.2-CP1', name: 'Five-Year Average Enrolment vs Sanctioned Seats', expected_artifact: 'University-Approved Intake Sanction Letters, Admission Approval Lists & Year-wise Enrollment Matrix', keywords: ['average enrollment percentage', 'students admitted year-wise', 'sanctioned seats year-wise'] }
    ],
    title: 'Average Enrolment Percentage (Average of Last Five Years)',
    requirement_description: 'Average Enrollment percentage (Average of last five years): Number of students admitted year-wise vs number of sanctioned seats year-wise.',
    expected_evidence: 'AICTE / University Sanctioned Intake Orders, Year-wise Admission Lists & DVV-Reconciled Enrollment Matrix',
    evidence_type: 'Sanctioned Intake & Enrolment Ledgers',
    keywords: ['average enrollment percentage', 'number of students admitted year-wise', 'sanctioned seats year-wise'],
    validation_rules: ['Admitted and sanctioned seat counts reconciled across 5 academic years'],
    scoring_weight: 15,
    gap_conditions: 'University/AICTE sanctioned seat orders and admitted student approval lists require upload.',
    recommendation_template: 'Upload AICTE/University intake approval orders and first-year admission registers reconciling year-wise enrolment.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'AICTE / University Intake Approval Orders & Year-wise Admission Lists',
    why_it_matters_default: 'Measures institutional seat utilization against statutory intake over five years.',
    what_to_do_default: 'Compile approved admission lists certified by university/state admission authority.',
    how_to_verify_default: 'Verify admitted vs sanctioned counts year-wise against Extended Profile 2.1.'
  },
  {
    metric_id: '2.1.2',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['seats filled against seats reserved', 'reservation policy', 'sc, st, obc'],
    mismatch_concepts: ['average enrollment percentage'],
    checkpoints: [
      { checkpoint_id: '2.1.2-CP1', name: 'Reserved Category Seats Filled Against Reservation Policy', expected_artifact: 'Government Reservation Policy Order & Certified Category-wise Admission Roster', keywords: ['seats filled against seats reserved', 'reservation policy', 'reserved categories'] }
    ],
    title: 'Percentage of Seats Filled Against Reserved Categories',
    requirement_description: 'Percentage of seats filled against seats reserved for various categories (SC, ST, OBC, Divyangjan, etc.) during the last five years.',
    expected_evidence: 'State Government Reservation Policy Notifications, Reserved Category Admission Rosters & Validated Category Certificates',
    evidence_type: 'Reservation Policy & Category Rosters',
    keywords: ['seats filled against seats reserved', 'reservation policy', 'sc, st, obc', 'reserved categories'],
    validation_rules: ['Reservation quota percentages applied and category admissions backed by certificates'],
    scoring_weight: 20,
    gap_conditions: 'Category-wise admission rosters signed by Admission/Liaison Officer and quota notifications require upload.',
    recommendation_template: 'Upload state reservation policy notifications alongside certified category-wise admission rosters.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'State Reservation Policy Gazette & Certified Category Admission Rosters',
    why_it_matters_default: 'Demonstrates social inclusion and compliance with statutory reservation norms.',
    what_to_do_default: 'Maintain annual reservation quota allotment registers certified by the Principal/Liaison Officer.',
    how_to_verify_default: 'Verify category allotment counts against state reservation quotas.'
  },
  {
    metric_id: '2.1.3',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['seats filled against seats reserved', 'reserved for various categories', 'reservation policy'],
    checkpoints: [
      { checkpoint_id: '2.1.3-CP1', name: 'Reserved Category Admissions & Statutory Reservation Compliance', expected_artifact: 'Final Admission Lists Showing Reserved Category Students & State Reservation Government Orders', keywords: ['seats filled against seats reserved', 'various categories', 'reserved categories'] }
    ],
    title: 'Average Percentage of Seats Filled Against Reserved Categories (SC/ST/OBC/Divyangjan)',
    requirement_description: 'Average percentage of seats filled against seats reserved for various categories as per applicable reservation policy during the last five years.',
    expected_evidence: 'State Reservation Government Orders & Certified Year-wise Reserved Category Student Admission Lists',
    evidence_type: 'Reservation Policy & Category Rosters',
    keywords: ['seats filled against seats reserved', 'reserved categories', 'reservation policy'],
    validation_rules: ['Admitted category counts reconciled against applicable state reservation quotas'],
    scoring_weight: 15,
    gap_conditions: 'Certified reserved-category admission lists and applicable state government reservation orders require upload.',
    recommendation_template: 'Upload certified category-wise admission lists (SC/ST/OBC/Divyangjan) along with state reservation orders.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Certified Reserved-Category Admission Lists & State Reservation Orders',
    why_it_matters_default: 'Verifies equitable access and statutory compliance with constitutional reservation norms.',
    what_to_do_default: 'Compile official year-wise category admission lists countersigned by Admission Authority/Principal.',
    how_to_verify_default: 'Audit reserved seats allotted vs seats earmarked across five years.'
  },

  // =========================================================================
  // 2.2 Catering to Student Diversity
  // =========================================================================
  {
    metric_id: '2.2.1',
    sub_criterion: '2.2',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['learning levels', 'advanced learners', 'slow learners'],
    checkpoints: [
      { checkpoint_id: '2.2.1-CP1', name: 'Assessment of Student Learning Levels & Special Programs', expected_artifact: 'Diagnostic Criteria, Remedial Schedules, Attendance Logs & Advanced Learner Activity Records', keywords: ['learning levels', 'advanced learners', 'slow learners', 'remedial'] }
    ],
    title: 'Assessment of Student Learning Levels & Special Programs for Advanced and Slow Learners',
    requirement_description: 'The institution assesses the learning levels of the students, after admission and organises special programs for advanced learners and slow learners.',
    expected_evidence: 'Assessment Criteria, Remedial Timetables & Attendance Sheets, Advanced Learner Projects & Outcome Reports',
    evidence_type: 'Learner Diversity Program Records',
    keywords: ['assesses the learning levels', 'advanced learners', 'slow learners', 'remedial', 'special programs'],
    validation_rules: ['Structured diagnostic identification and separate interventions for slow and advanced learners'],
    scoring_weight: 20,
    gap_conditions: 'Remedial class attendance sheets, diagnostic classification records, and advanced-learner program logs require upload.',
    recommendation_template: 'Upload documented criteria identifying slow/advanced learners alongside remedial attendance logs and advanced-learner outcome summaries.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Diagnostic Learner Classification Records, Remedial Attendance & Advanced Learner Logs',
    why_it_matters_default: 'Verifies personalized academic support for diverse student capabilities.',
    what_to_do_default: 'Attach diagnostic rubrics, remedial timetables, attendance logs, and outcome improvement records.',
    how_to_verify_default: 'Review remedial schedules, student lists, and university performance improvements.'
  },
  {
    metric_id: '2.2.2',
    sub_criterion: '2.2',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['student - full time teacher ratio', 'full time teacher ratio', 'student teacher ratio'],
    checkpoints: [
      { checkpoint_id: '2.2.2-CP1', name: 'Student - Full-Time Teacher Ratio & Certified Faculty/Student Rolls', expected_artifact: 'Certified Student Enrolment & Full-Time Teacher Count Records', keywords: ['full time teacher ratio', 'student - full time teacher'] }
    ],
    title: 'Student - Full-Time Teacher Ratio',
    requirement_description: 'Student - Full time teacher ratio (Data for the latest completed academic year).',
    expected_evidence: 'Headcount-Reconciled Student Enrolment & Certified Full-Time Teacher Muster Rolls',
    evidence_type: 'Student-Teacher Ratio Worksheets',
    keywords: ['student - full time teacher ratio', 'full time teacher ratio'],
    validation_rules: ['Student and full-time teacher counts match Extended Profile records'],
    scoring_weight: 20,
    gap_conditions: 'Certified faculty and student headcount records reconciling the reported ratio require verification.',
    recommendation_template: 'Ensure student and full-time faculty counts match Extended Profile records and attach certified faculty muster rolls.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Certified Full-Time Faculty & Student Enrolment Headcount Verification',
    why_it_matters_default: 'Key indicator of instructional capacity and faculty availability.',
    what_to_do_default: 'Upload certified full-time faculty list and student enrolment roll for the latest academic year.',
    how_to_verify_default: 'Divide total enrolled students by verified full-time teachers.'
  },
  {
    metric_id: '2.2.3',
    sub_criterion: '2.2',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['differently abled students', 'divyangjan', 'on rolls'],
    checkpoints: [
      { checkpoint_id: '2.2.3-CP1', name: 'Differently Abled (Divyangjan) Student Enrolment Records', expected_artifact: 'Institutional Divyangjan Registry & UDL/Disability Support Facility Documentation', keywords: ['differently abled', 'divyangjan'] }
    ],
    title: 'Percentage of Differently Abled Students (Divyangjan) on Rolls',
    requirement_description: 'Percentage of differently abled students (Divyangjan) on rolls during the latest completed academic year.',
    expected_evidence: 'Certified Divyangjan Student List, Disability Certificates / Nil Return Declaration & Inclusive Support Policy',
    evidence_type: 'Divyangjan Enrolment & Support Records',
    keywords: ['differently abled students', 'divyangjan', 'on rolls'],
    validation_rules: ['Zero/positive enrollment substantiated with institutional admission certification'],
    scoring_weight: 5,
    gap_conditions: 'SSR reports zero or unverified Divyangjan enrolment; institutional certification/declaration or medical proof is required.',
    recommendation_template: 'Upload Principal-certified enrolment verification (or Nil declaration if zero enrolled) and document campus accessibility facilities.',
    mandatory: false,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Principal-Certified Divyangjan Enrolment Verification / Accessibility Support Proof',
    why_it_matters_default: 'Assesses inclusive enrolment and support provisions for differently abled learners.',
    what_to_do_default: 'Verify admission register counts for Divyangjan learners and attach Principal certification.',
    how_to_verify_default: 'Cross-check admission registry and official disability certificates if count > 0.'
  },

  // =========================================================================
  // 2.3 Teaching-Learning Process
  // =========================================================================
  {
    metric_id: '2.3.1',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['student centric methods', 'experiential learning', 'participative learning', 'problem solving'],
    checkpoints: [
      { checkpoint_id: '2.3.1-CP1', name: 'Experiential, Participative & Problem-Solving Learning Methods', expected_artifact: 'Departmental Pedagogy Dossiers, Lab Manuals, Project Rubrics & Case Study Records', keywords: ['student centric methods', 'experiential learning', 'participative learning', 'problem solving'] }
    ],
    title: 'Student-Centric Methods (Experiential, Participative & Problem-Solving Methodologies)',
    requirement_description: 'Student centric methods, such as experiential learning, participative learning and problem solving methodologies are used for enhancing learning experiences.',
    expected_evidence: 'Course Files, Lab Manuals, Industrial Visit Reports, Mini-Project Evaluation Sheets & Activity Logs',
    evidence_type: 'Student-Centric Pedagogy Portfolios',
    keywords: ['student centric methods', 'experiential learning', 'participative learning', 'problem solving'],
    validation_rules: ['Documented departmental implementation across experiential, participative, and problem-solving activities'],
    scoring_weight: 20,
    gap_conditions: 'Supporting course files, lab manuals, and industrial visit/project logs require attachment.',
    recommendation_template: 'Upload sample departmental portfolios showing lab exercises, design-thinking/mini-project rubrics, and industrial visit reports.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Course Files, Lab/Project Evaluation Rubrics & Field Visit Reports',
    why_it_matters_default: 'Core qualitative evaluation of active, outcome-oriented teaching methodologies.',
    what_to_do_default: 'Compile sample student-centric activity reports and project evaluation sheets from all departments.',
    how_to_verify_default: 'Examine lesson plans, project reports, and workshop attendance records.'
  },
  {
    metric_id: '2.3.2',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['teachers using ict', 'teachers use ict enabled tools', 'learning management systems', 'lms'],
    checkpoints: [
      { checkpoint_id: '2.3.2-CP1', name: 'Faculty ICT & LMS Adoption Records', expected_artifact: 'Certified List of Teachers Using ICT/LMS & Active Platform Screenshots/URLs', keywords: ['teachers using ict', 'ict enabled tools', 'lms', 'learning management systems'] }
    ],
    title: 'Percentage of Teachers Using ICT-Enabled Tools Including LMS & E-Learning Resources',
    requirement_description: 'Percentage of teachers using ICT for effective teaching with Learning Management Systems (LMS), E-learning resources etc.',
    expected_evidence: 'Faculty ICT User Roster, LMS Course Dashboards, Smart Classroom Inventory & E-Content Links',
    evidence_type: 'ICT & LMS Usage Portfolios',
    keywords: ['teachers using ict', 'teachers use ict enabled tools', 'learning management systems', 'e-learning resources'],
    validation_rules: ['Reported teacher count reconciled with Extended Profile faculty strength and LMS/ICT evidence'],
    scoring_weight: 15,
    gap_conditions: 'Certified faculty ICT roster and LMS usage logs/webpage proof require upload.',
    recommendation_template: 'Upload the certified list of faculty using ICT/LMS tools along with active LMS screenshots and smart classroom inventory.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Certified Faculty ICT Roster & Active LMS Usage Logs',
    why_it_matters_default: 'Measures digital adoption in classroom instruction and online resource sharing.',
    what_to_do_default: 'Attach the faculty list using ICT/LMS alongside platform usage screenshots and LMS URLs.',
    how_to_verify_default: 'Verify listed teachers against LMS user directory and classroom ICT inventory.'
  },
  {
    metric_id: '2.3.3',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['ratio of students to mentor', 'mentor for academic', 'number of mentors'],
    checkpoints: [
      { checkpoint_id: '2.3.3-CP1', name: 'Mentor-Mentee Allocation & Academic Counseling Logs', expected_artifact: 'Certified Mentor List, Mentee Allotment Orders & Sample Mentoring Diaries', keywords: ['ratio of students to mentor', 'number of mentors', 'academic and stress'] }
    ],
    title: 'Ratio of Students to Mentor for Academic and Stress-Related Issues',
    requirement_description: 'Ratio of students to mentor for academic and stress related issues.',
    expected_evidence: 'Certified Mentor Allotment Circulars, Mentee Lists & Sample Counseling Logbooks',
    evidence_type: 'Mentor-Mentee Allocation Records',
    keywords: ['ratio of students to mentor', 'number of mentors', 'academic and stress related issues'],
    validation_rules: ['Mentor count verified against full-time faculty roll and DVV-accepted mentor count'],
    scoring_weight: 15,
    gap_conditions: 'Certified mentor lists, student allotment registers, and DVV mentor count reconciliation require upload.',
    recommendation_template: 'Upload the certified faculty mentor allotment lists, sample mentoring diaries, and DVV mentor-count reconciliation.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Mentor Allotment Circulars, Mentee Rosters & Counseling Logbooks',
    why_it_matters_default: 'Demonstrates structured student advising and academic/stress mentoring.',
    what_to_do_default: 'Upload certified mentor list matching DVV-verified mentor count alongside sample mentoring sheets.',
    how_to_verify_default: 'Divide total students by verified mentors and verify circular dates.'
  },
  {
    metric_id: '2.3.4',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['innovation and creativity in teaching-learning', 'innovation and creativity'],
    checkpoints: [
      { checkpoint_id: '2.3.4-CP1', name: 'Pedagogical Innovation & Creative Teaching Initiatives', expected_artifact: 'Documented Innovation Activities, IEDC/Workshop Logs & Instructional Case Records', keywords: ['innovation and creativity', 'teaching-learning'] }
    ],
    title: 'Innovation and Creativity in Teaching-Learning',
    requirement_description: 'Innovation and creativity in teaching-learning.',
    expected_evidence: 'Documented Pedagogical Innovations, IEDC / Project Innovation Reports & Activity Photos/Minutes',
    evidence_type: 'Teaching Innovation Portfolios',
    keywords: ['innovation and creativity in teaching-learning', 'innovation and creativity'],
    validation_rules: ['Specific innovative teaching practices and activity records documented'],
    scoring_weight: 10,
    gap_conditions: 'Documentary evidence of workshops, IEDC projects, or innovative pedagogical artifacts requires attachment.',
    recommendation_template: 'Upload documented portfolios of innovative teaching methods, IEDC-sponsored projects, and department workshop records.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Innovative Pedagogy Dossiers, Workshop Reports & IEDC Activity Logs',
    why_it_matters_default: 'Evaluates creative pedagogical practices beyond routine lecture delivery.',
    what_to_do_default: 'Attach sample innovation artifacts, conference/workshop schedules, and sponsored student project logs.',
    how_to_verify_default: 'Verify documented activity frequency, workshop logs, and IEDC project records.'
  },

  // =========================================================================
  // 2.4 Teacher Profile and Quality
  // =========================================================================
  {
    metric_id: '2.4.1',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['full time teachers against sanctioned posts', 'sanctioned posts', 'full-time teachers'],
    checkpoints: [
      { checkpoint_id: '2.4.1-CP1', name: 'Sanctioned Faculty Posts & Full-Time Faculty Appointments', expected_artifact: 'Statutory Sanction Letters, Faculty Appointment Letters & Joining Reports', keywords: ['sanctioned posts', 'full time teachers', 'full-time teachers'] }
    ],
    title: 'Percentage of Full-Time Teachers Against Sanctioned Posts (Last 5 Years)',
    requirement_description: 'Percentage of full time teachers against sanctioned posts during the last five years.',
    expected_evidence: 'Governing Body / Regulatory Post Sanction Letters, Year-wise Full-Time Teacher Lists & Joining Reports',
    evidence_type: 'Sanction Orders & Faculty Rosters',
    keywords: ['full time teachers against sanctioned posts', 'full-time teachers against sanctioned posts', 'sanctioned posts'],
    validation_rules: ['Full-time teacher lists match Extended Profile 2.2 and statutory sanction letters'],
    scoring_weight: 20,
    gap_conditions: 'Statutory post sanction letters and year-wise faculty appointment rosters require upload.',
    recommendation_template: 'Upload official Governing Body/AICTE/University sanction orders alongside certified year-wise faculty appointment lists.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Official Faculty Sanction Orders & Certified Full-Time Faculty Lists',
    why_it_matters_default: 'Ensures adequacy and statutory approval of full-time teaching strength.',
    what_to_do_default: 'Archive sanctioned-post approvals and year-wise full-time teacher lists signed by the Principal.',
    how_to_verify_default: 'Cross-check faculty muster rolls with sanction letters and Extended Profile 2.2.'
  },
  {
    metric_id: '2.4.2',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['teachers with ph.d', 'ph.d', 'net/set/slet', 'doctorate'],
    checkpoints: [
      { checkpoint_id: '2.4.2-CP1', name: 'Faculty Ph.D. / NET / SET Qualification Certificates', expected_artifact: 'Year-wise List of Ph.D./NET/SET Faculty & Verified Degree Certificates', keywords: ['ph.d', 'net/set', 'full time teachers with'] }
    ],
    title: 'Percentage of Full-Time Teachers with Ph.D. / NET / SET / SLET',
    requirement_description: 'Percentage of full time teachers with Ph.D. (or NET/SET/SLET/D.Sc./D.Litt.) during the last five years.',
    expected_evidence: 'Certified Year-wise Faculty Ph.D./NET/SET Rosters & Copies of Awarded Doctoral Degrees',
    evidence_type: 'Faculty Qualification Credentials',
    keywords: ['full time teachers with ph.d', 'net/set/slet/ph. d.', 'ph.d.'],
    validation_rules: ['Ph.D. degree certificates verified and year-wise faculty counts reconciled with DVV'],
    scoring_weight: 20,
    gap_conditions: 'Authenticated Ph.D. degree certificates and DVV-reconciled faculty qualification lists require verification.',
    recommendation_template: 'Upload verified Ph.D./NET/SET degree certificates and reconcile year-wise counts with DVV-accepted figures.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Authenticated Ph.D. / NET / SET Degree Certificates & Year-wise List',
    why_it_matters_default: 'Reflects scholarly qualification level of the full-time faculty.',
    what_to_do_default: 'Upload university-issued Ph.D. notifications/certificates matching year-wise faculty tables.',
    how_to_verify_default: 'Verify Ph.D. award dates against the years reported in the SSR.'
  },
  {
    metric_id: '2.4.3',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['teaching experience', 'years of experience', 'same institution'],
    checkpoints: [
      { checkpoint_id: '2.4.3-CP1', name: 'Faculty Institutional Teaching Experience Ledgers', expected_artifact: 'Certified Faculty Joining Dates & Institutional Service Experience Computation Sheet', keywords: ['teaching experience', 'same institution', 'number of years'] }
    ],
    title: 'Average Teaching Experience of Full-Time Teachers in the Same Institution',
    requirement_description: 'Average teaching experience per full time teacher in the same institution (in number of years).',
    expected_evidence: 'Certified Institutional Faculty List with Joining Dates & Total Service Computation Sheet',
    evidence_type: 'Faculty Service & Retention Ledgers',
    keywords: ['teaching experience per full time teacher', 'average teaching experience', 'same institution'],
    validation_rules: ['Service duration calculated from date of joining within the institution'],
    scoring_weight: 15,
    gap_conditions: 'Certified faculty service ledger showing date of joining and total service years requires verification.',
    recommendation_template: 'Upload the Principal-certified faculty experience sheet listing joining dates and total service years per teacher.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Certified Date-of-Joining Faculty Ledger & Service Years Sheet',
    why_it_matters_default: 'Indicates faculty stability and teaching continuity within the institution.',
    what_to_do_default: 'Compile verified joining-date registers aligned with appointment letters.',
    how_to_verify_default: 'Verify joining dates and sum of experience divided by full-time teacher count.'
  },
  {
    metric_id: '2.4.4',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['received awards', 'fellowships', 'state, national, international'],
    checkpoints: [
      { checkpoint_id: '2.4.4-CP1', name: 'Faculty Awards, Recognition & Fellowship Records', expected_artifact: 'Award / Fellowship Certificates from Government-Recognised Bodies (or Nil Verification)', keywords: ['received awards', 'fellowships', 'award letters'] }
    ],
    title: 'Percentage of Full-Time Teachers Receiving State / National / International Awards & Fellowships',
    requirement_description: 'Percentage of full time teachers who received awards, recognition, fellowships at State, National, International level from Government, recognised bodies during the last five years.',
    expected_evidence: 'Scanned E-Copies of Government/Recognised Body Award Letters (or DVV Zero/Nil Clarification)',
    evidence_type: 'Faculty Award & Fellowship Letters',
    keywords: ['full time teachers who received awards', 'fellowships', 'recognised bodies'],
    validation_rules: ['Award letters from eligible government-recognised bodies verified; zero-count or DVV reductions flagged'],
    scoring_weight: 10,
    gap_conditions: 'SSR reports 0 post-DVV awards after DVV rejected pre-DVV claims; verify if eligible government-recognised award certificates exist.',
    recommendation_template: 'Reconcile faculty award submissions against eligible government-recognised bodies and archive e-copies of valid awards.',
    mandatory: false,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Eligible Government-Recognised Faculty Award Letters / DVV Reconciliation Record',
    why_it_matters_default: 'Measures external academic recognition earned by full-time faculty.',
    what_to_do_default: 'Review any unaccepted award claims against NAAC eligibility norms and archive valid award e-copies.',
    how_to_verify_default: 'Inspect awarding body recognition status and exact award year.'
  },
  {
    metric_id: '2.4.5',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['teachers from other states', 'other states against sanctioned posts'],
    checkpoints: [
      { checkpoint_id: '2.4.5-CP1', name: 'Faculty from Other States Roster & Proofs', expected_artifact: 'Certified List of Out-of-State Full-Time Teachers with Appointment Orders & Domicile Proof', keywords: ['teachers from other states', 'other state', 'sanctioned posts'] }
    ],
    title: 'Average Percentage of Full-Time Teachers from Other States Against Sanctioned Posts',
    requirement_description: 'Average percentage of full time teachers from other States against sanctioned posts during the last five years.',
    expected_evidence: 'Certified List of Full-Time Faculty from Other States & Supporting State/Address Proofs',
    evidence_type: 'Out-of-State Faculty Rosters',
    keywords: ['teachers from other states', 'full time teachers from other states', 'sanctioned posts'],
    validation_rules: ['Out-of-state faculty count verified against sanctioned posts and state-of-origin proofs'],
    scoring_weight: 10,
    gap_conditions: 'Certified list of full-time teachers from other states and state-of-origin proofs require upload.',
    recommendation_template: 'Upload the certified year-wise list of out-of-state teachers along with appointment letters and domicile proofs.',
    mandatory: false,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Certified List of Out-of-State Faculty & Address/Domicile Proofs',
    why_it_matters_default: 'Reflects regional diversity in faculty recruitment.',
    what_to_do_default: 'Maintain year-wise state-of-origin faculty records certified by the Principal.',
    how_to_verify_default: 'Cross-check listed teachers with faculty service files and state addresses.'
  },

  // =========================================================================
  // 2.5 Evaluation Process and Reforms
  // =========================================================================
  {
    metric_id: '2.5.1',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['reforms in continuous internal evaluation', 'cie', 'internal evaluation'],
    checkpoints: [
      { checkpoint_id: '2.5.1-CP1', name: 'Reforms in Continuous Internal Evaluation (CIE) System', expected_artifact: 'CIE Reform Circulars, Question Paper Scrutiny Minutes & Evaluation Rubrics', keywords: ['reforms in continuous internal evaluation', 'cie', 'internal assessment'] }
    ],
    title: 'Reforms in Continuous Internal Evaluation (CIE) System at Institutional Level',
    requirement_description: 'Reforms in Continuous Internal Evaluation (CIE) system at the institutional level.',
    expected_evidence: 'IQAC / Exam Cell CIE Guidelines, Question Paper Scrutiny Approvals & Assignment/Lab Evaluation Rubrics',
    evidence_type: 'CIE Reforms Documentation',
    keywords: ['reforms in continuous internal evaluation', 'continuous internal evaluation', 'cie'],
    validation_rules: ['Institutional CIE reforms and examination quality controls documented'],
    scoring_weight: 10,
    gap_conditions: 'Supporting CIE reform circulars, IQAC scrutiny logs, and sample rubrics require attachment.',
    recommendation_template: 'Upload IQAC question-paper scrutiny minutes, revised CIE evaluation circulars, and sample lab assessment rubrics.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'IQAC Question Scrutiny Logs & Institutional CIE Reform Notifications',
    why_it_matters_default: 'Demonstrates ongoing quality enhancements in internal assessment.',
    what_to_do_default: 'Compile CIE reform circulars, exam cell minutes, and rubric samples.',
    how_to_verify_default: 'Review IQAC audit approvals on internal exam papers and rubric policies.'
  },
  {
    metric_id: '2.5.1',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['internal/external assessment is transparent', 'grievance redressal system'],
    checkpoints: [
      { checkpoint_id: '2.5.1-CP1', name: 'CIE Assessment Transparency & Time-Bound Grievance Redressal', expected_artifact: 'CIE Schedules, Evaluated Answer Scripts & Grievance Minutes', keywords: ['internal/external assessment', 'transparent', 'grievance redressal'] }
    ],
    title: 'Mechanism of Internal / External Assessment Transparency & Grievance Redressal',
    requirement_description: 'Mechanism of internal/external assessment is transparent and the grievance redressal system is time-bound and efficient.',
    expected_evidence: 'Academic Calendar with CIE Dates, Evaluated Answer Sheets, Rubrics & Grievance Cell Logs',
    evidence_type: 'Assessment Transparency & Grievance Records',
    keywords: ['mechanism of internal/external assessment is transparent', 'grievance redressal system'],
    validation_rules: ['Evaluated internal scripts shared and time-bound grievances tracked'],
    scoring_weight: 20,
    gap_conditions: 'Sample evaluated scripts, CIE schedules, and grievance closure logs require upload.',
    recommendation_template: 'Upload sample evaluated answer scripts with student sign-offs, CIE timetables, and Exam Grievance Cell logs.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'Sample Evaluated Answer Scripts & Exam Grievance Redressal Logs',
    why_it_matters_default: 'Ensures fairness and accountability in student evaluations.',
    what_to_do_default: 'Maintain evaluated scripts with student acknowledgments and grievance logs.',
    how_to_verify_default: 'Inspect script acknowledgment sheets and grievance closure timelines.'
  },
  {
    metric_id: '2.5.2',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['mechanism of internal assessment is transparent and robust', 'frequency and variety'],
    checkpoints: [
      { checkpoint_id: '2.5.2-CP1', name: 'Transparent & Robust Internal Assessment (Frequency & Variety)', expected_artifact: 'Internal Assessment Policy, Test Timetables, Answer Key Publications & Variety of Assessment Tools', keywords: ['mechanism of internal assessment', 'transparent and robust', 'frequency and variety'] }
    ],
    title: 'Mechanism of Internal Assessment Transparency & Robustness (Frequency and Variety)',
    requirement_description: 'Mechanism of internal assessment is transparent and robust in terms of frequency and variety.',
    expected_evidence: 'Internal Assessment Schedules, Sample Marked Scripts, Answer Keys & Multiple Assessment Component Ledgers',
    evidence_type: 'Internal Assessment Transparency Records',
    keywords: ['mechanism of internal assessment is transparent and robust', 'frequency and variety'],
    validation_rules: ['Frequency and variety of internal assessment instruments documented'],
    scoring_weight: 10,
    gap_conditions: 'Supporting internal assessment timetables, marked scripts, and answer-key displays require attachment.',
    recommendation_template: 'Upload semester assessment plans, sample marked blue-books signed by students, and diverse assessment records.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Internal Test Timetables, Signed Marked Answer Scripts & Assessment Policies',
    why_it_matters_default: 'Verifies continuous, varied, and transparent internal student evaluation.',
    what_to_do_default: 'Archive marked test papers with student signatures alongside variety assessment logs.',
    how_to_verify_default: 'Inspect assessment timetables and student-acknowledged mark lists.'
  },
  {
    metric_id: '2.5.2',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['internal examination related grievances', 'time-bound and efficient'],
    checkpoints: [
      { checkpoint_id: '2.5.2-CP1', name: 'Internal Examination Grievance Redressal Mechanism', expected_artifact: 'Exam Grievance SOP, Appeal Forms & Chronological Resolution Register', keywords: ['internal examination related grievances', 'time-bound and efficient', 're-valuation'] }
    ],
    title: 'Mechanism to Deal with Internal Examination Related Grievances',
    requirement_description: 'Mechanism to deal with internal examination related grievances is transparent, time-bound and efficient.',
    expected_evidence: 'Examination Grievance SOP, Grievance Registers, Re-evaluation Logs & Resolution Notices',
    evidence_type: 'Examination Grievance Redressal Dossiers',
    keywords: ['internal examination related grievances', 'time-bound and efficient', 'grievance redressal'],
    validation_rules: ['Multi-tier time-bound grievance redressal structure and logs documented'],
    scoring_weight: 20,
    gap_conditions: 'Examination grievance SOP and chronological case resolution registers require upload.',
    recommendation_template: 'Upload the exam grievance SOP and chronological appeal/re-evaluation closure logs.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'Examination Grievance Redressal SOP & Case Closure Register',
    why_it_matters_default: 'Protects student rights via documented, time-bound dispute resolution.',
    what_to_do_default: 'Maintain central grievance logs showing resolution dates and outcomes.',
    how_to_verify_default: 'Inspect appeal logs, re-totaling records, and resolution timelines.'
  },
  {
    metric_id: '2.5.3',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['examination related grievances', 'time-bound and efficient', 're-valuation', 'grievance redressal'],
    checkpoints: [
      { checkpoint_id: '2.5.3-CP1', name: 'Examination Grievance Redressal Escalation & Revaluation Support', expected_artifact: 'Grievance Committee SOP, Appeal Logs, University Revaluation Facilitation & Case Closures', keywords: ['examination related grievances', 'time-bound and efficient', 're-valuation'] }
    ],
    title: 'Mechanism to Deal with Examination Related Grievances (Transparent, Time-Bound & Efficient)',
    requirement_description: 'Mechanism to deal with examination related grievances is transparent, time-bound and efficient.',
    expected_evidence: 'Grievance Redressal Policy, Student Appeal Registers, University Re-evaluation Records & Committee Minutes',
    evidence_type: 'Examination Grievance Redressal Dossiers',
    keywords: ['examination related grievances', 'time-bound and efficient', 'grievance redressal committee', 're-valuation'],
    validation_rules: ['Faculty -> HoD -> Grievance Committee escalation and university revaluation process documented'],
    scoring_weight: 10,
    gap_conditions: 'Signed Examination Grievance Committee minutes and appeal resolution registers require upload.',
    recommendation_template: 'Upload Exam Grievance Committee minutes, sample student revaluation requests, and chronological closure registers.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Exam Grievance Committee Minutes, Revaluation Logs & Closure Register',
    why_it_matters_default: 'Verifies fair, prompt redressal of internal and external exam discrepancies.',
    what_to_do_default: 'Archive documented grievance logs and committee resolutions signed by the Principal/Controller.',
    how_to_verify_default: 'Check case receipt vs resolution dates in institutional grievance registers.'
  },
  {
    metric_id: '2.5.4',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['adheres to the academic calendar', 'conduct of cie', 'lesson plan', 'assessment plan'],
    checkpoints: [
      { checkpoint_id: '2.5.4-CP1', name: 'Academic Calendar Adherence for Continuous Internal Evaluation (CIE)', expected_artifact: 'Published Academic Calendars, Lesson Plans, Assessment Schedules & Class Committee Minutes', keywords: ['adheres to the academic calendar', 'conduct of cie', 'assessment plan'] }
    ],
    title: 'Adherence to the Academic Calendar for the Conduct of CIE',
    requirement_description: 'The institution adheres to the academic calendar for the conduct of CIE.',
    expected_evidence: 'University/College Academic Calendars, Semester Assessment Plans, Lesson Plans & Class Committee Monitoring Logs',
    evidence_type: 'Academic Calendar & CIE Compliance Records',
    keywords: ['adheres to the academic calendar', 'conduct of cie', 'assessment plan', 'class committee'],
    validation_rules: ['Scheduled vs actual internal exam and assignment dates aligned with academic calendar'],
    scoring_weight: 10,
    gap_conditions: 'Academic calendar copies, internal exam schedules, and class committee minutes require upload.',
    recommendation_template: 'Upload institutional academic calendars alongside actual CIE exam timetables and class-committee tracking logs.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Published Academic Calendars, Actual CIE Timetables & Class Committee Minutes',
    why_it_matters_default: 'Demonstrates schedule discipline and predictability in internal evaluations.',
    what_to_do_default: 'Archive published academic calendars paired with actual test dates and lesson-plan monitoring logs.',
    how_to_verify_default: 'Compare academic calendar milestones against actual CIE dates and assignment logs.'
  },

  // =========================================================================
  // 2.6 Student Performance and Learning Outcomes
  // =========================================================================
  {
    metric_id: '2.6.1',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['program outcomes, program specific outcomes and course outcomes', 'stated and displayed', 'communicated'],
    checkpoints: [
      { checkpoint_id: '2.6.1-CP1', name: 'Stating, Display & Communication of POs, PSOs and COs', expected_artifact: 'Website Links, Syllabi / CO Exemplars, Lab Record Prints & Department Display Proofs', keywords: ['program outcomes', 'program specific outcomes', 'course outcomes', 'stated and displayed', 'communicated'] }
    ],
    title: 'Program Outcomes, Program Specific Outcomes and Course Outcomes Stated, Displayed & Communicated',
    requirement_description: 'Program outcomes, program specific outcomes and course outcomes for all programs offered by the Institution are stated and displayed on website and communicated to teachers and students.',
    expected_evidence: 'CO/PO Master Exemplars, Department Website URLs, Syllabus Extracts & Student Handbook/Lab Record Displays',
    evidence_type: 'PO / PSO / CO Statement & Display Records',
    keywords: ['program outcomes, program specific outcomes and course outcomes', 'stated and displayed on website', 'communicated to teachers and students'],
    validation_rules: ['POs/PSOs/COs defined for all programs and publicly displayed on college website'],
    scoring_weight: 20,
    gap_conditions: 'CO exemplar file, live department website links, and communication proofs require upload.',
    recommendation_template: 'Upload the consolidated PO/PSO/CO exemplar dossier alongside active department website links and handbook excerpts.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Course Outcomes Exemplars & Institutional Website PO/PSO Display Links',
    why_it_matters_default: 'Establishes transparent outcome-based learning expectations for all stakeholders.',
    what_to_do_default: 'Publish POs, PSOs, and COs on institutional webpages and upload exemplary course-outcome files.',
    how_to_verify_default: 'Verify live website PO/PSO/CO links and sample student handbook/lab-record prints.'
  },
  {
    metric_id: '2.6.1',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QlM',
    semantic_concepts: ['programme outcomes', 'course outcomes', 'stated and displayed', 'attainment'],
    checkpoints: [
      { checkpoint_id: '2.6.1-CP1', name: 'POs & COs Dissemination and Attainment Evaluation', expected_artifact: 'Course Files with CO-PO Matrices, Attainment Calculations & Website Links', keywords: ['programme outcomes', 'course outcomes', 'stated and displayed', 'attainment'] }
    ],
    title: 'Programme Outcomes (POs) & Course Outcomes (COs) Dissemination & Attainment Evaluation',
    requirement_description: 'Programme Outcomes (POs) and Course Outcomes (COs) for all Programmes offered are stated, displayed on website and attainment is evaluated.',
    expected_evidence: 'Course Files with CO-PO Matrices, Direct/Indirect Attainment Calculations & Website Links',
    evidence_type: 'Outcome-Based Education (OBE) Portfolios',
    keywords: ['programme outcomes (pos) and course outcomes (cos)', 'stated and displayed on website', 'attainment of pos and cos'],
    validation_rules: ['CO-PO mappings and direct/indirect attainment calculations documented'],
    scoring_weight: 30,
    gap_conditions: 'CO-PO articulation matrices and direct/indirect attainment spreadsheets require upload.',
    recommendation_template: 'Upload course-wise CO-PO articulation matrices, attainment calculation sheets, and website links.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'CO-PO Attainment Spreadsheets & Continuous Quality Improvement Loops',
    why_it_matters_default: 'Core pillar of Outcome-Based Education (OBE) evaluation.',
    what_to_do_default: 'Compute semester direct/indirect CO-PO attainment across programs and publish outcomes.',
    how_to_verify_default: 'Inspect attainment spreadsheets, question-paper CO tags, and website displays.'
  },
  {
    metric_id: '2.6.2',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QlM',
    semantic_concepts: ['attainment of program outcomes', 'program specific outcomes', 'course outcomes', 'direct assessment', 'indirect assessment'],
    mismatch_concepts: ['average pass percentage of students', 'final year students who passed'],
    checkpoints: [
      { checkpoint_id: '2.6.2-CP1', name: 'Direct & Indirect Attainment Evaluation of POs, PSOs and COs', expected_artifact: 'Direct (CIE/University) & Indirect (Exit Survey/Workshop) PO-PSO-CO Attainment Calculation Sheets', keywords: ['attainment of program outcomes', 'direct assessment', 'indirect assessment', 'co-po mapping', 'exit surveys'] }
    ],
    title: 'Attainment of Program Outcomes, Program Specific Outcomes and Course Outcomes Evaluated by the Institution',
    requirement_description: 'Attainment of program outcomes, program specific outcomes and course outcomes are evaluated by the institution.',
    expected_evidence: 'CO-PO Articulation Matrices, Direct/Indirect Attainment Rubrics, Exit Surveys & Semester Attainment Calculation Reports',
    evidence_type: 'PO / PSO / CO Attainment Evaluation Records',
    keywords: ['attainment of program outcomes', 'program specific outcomes and course outcomes are evaluated', 'direct assessment', 'indirect assessment'],
    validation_rules: ['Direct and indirect attainment calculation methodology documented and evidenced with rubrics/sheets'],
    scoring_weight: 20,
    gap_conditions: 'Quantitative CO-PO attainment worksheets, target thresholds, and exit-survey compilations require upload.',
    recommendation_template: 'Upload course-wise direct/indirect PO-PSO-CO attainment calculation sheets, target thresholds, and alumni/exit survey data.',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Direct/Indirect PO-PSO-CO Attainment Sheets & Exit Survey Analysis',
    why_it_matters_default: 'Demonstrates measurable evaluation of learning-outcome achievement.',
    what_to_do_default: 'Attach semester-wise CO-PO attainment sheets combining CIE/university scores with exit surveys.',
    how_to_verify_default: 'Review CO target levels, weighted direct/indirect formulas, and sample course attainment sheets.'
  },
  {
    metric_id: '2.6.2',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['pass percentage', 'final year students', 'passed', 'appeared'],
    mismatch_concepts: ['attainment of program outcomes', 'direct assessment', 'indirect assessment'],
    checkpoints: [
      { checkpoint_id: '2.6.2-CP1', name: 'Final-Year University Examination Result Gazettes & Pass Lists', expected_artifact: 'Certified Result Gazettes & Controller of Examinations Pass Statistics', keywords: ['pass percentage', 'final year students', 'passed', 'appeared'] }
    ],
    title: 'Pass Percentage of Final Year Students in University Examinations',
    requirement_description: 'Pass percentage of Students during last five years (excluding backlog students).',
    expected_evidence: 'Affiliating University Certified Result Ledgers, Programme-wise Pass Calculation Sheets & CoE Authentications',
    evidence_type: 'University Result Gazettes & Pass Certifications',
    keywords: ['pass percentage of students', 'final year students', 'university examination'],
    validation_rules: ['Appeared and passed counts verified against official university result gazettes'],
    scoring_weight: 30,
    gap_conditions: 'Certified university result sheets and program-wise pass tables require upload.',
    recommendation_template: 'Upload certified university final-year result gazettes reconciling passed and appeared counts across five years.',
    mandatory: true,
    framework_version: 'NAAC Revised / Autonomous Manual (Criterion 2)',
    what_is_missing_default: 'University Certified Result Gazettes & Program Pass Statements',
    why_it_matters_default: 'Summative indicator of graduating student academic achievement.',
    what_to_do_default: 'Compile certified university result statements signed by Principal/CoE.',
    how_to_verify_default: 'Cross-check passed vs appeared student counts against official university gazettes.'
  },
  {
    metric_id: '2.6.3',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'AFFILIATED',
    manual_families: ['AFFILIATED_PRE2020_RAF'],
    metric_type: 'QnM',
    semantic_concepts: ['average pass percentage', 'final year students who passed', 'students who appeared'],
    checkpoints: [
      { checkpoint_id: '2.6.3-CP1', name: 'Five-Year Final-Year Pass Percentage & University Result Statements', expected_artifact: 'Certified University Annual Result Reports & DVV-Reconciled Passed/Appeared Student Statements', keywords: ['average pass percentage', 'passed the examination', 'appeared for the examination'] }
    ],
    title: 'Average Pass Percentage of Final-Year Students',
    requirement_description: 'Average pass percentage of Students (Final year students passed vs appeared across the last five years).',
    expected_evidence: 'University-Certified Final-Year Result Statements, Programme-wise Pass Lists & DVV Reconciliation Proof',
    evidence_type: 'University Result Gazettes & Pass Statements',
    keywords: ['average pass percentage of students', 'passed the examination', 'appeared for the examination'],
    validation_rules: ['Passed and appeared final-year counts reconciled against university result reports and DVV remarks'],
    scoring_weight: 20,
    gap_conditions: 'Official university annual result reports and DVV reconciliation sheets (including 5-year vs 1-year correction) require upload.',
    recommendation_template: 'Upload certified annual university result statements supporting the DVV-verified 5-year totals (passed vs appeared).',
    mandatory: true,
    framework_version: 'NAAC Affiliated UG/PG Manual (Pre-2020 RAF — Criterion 2)',
    what_is_missing_default: 'Certified University Annual Result Statements Supporting DVV Totals',
    why_it_matters_default: 'Primary quantitative metric of graduating student success across five years.',
    what_to_do_default: 'Attach university examination result gazettes matching DVV-accepted passed and appeared figures.',
    how_to_verify_default: 'Verify program-wise passed/appeared sums against certified university result sheets.'
  },

  // =========================================================================
  // 2.7 Student Satisfaction Survey
  // =========================================================================
  {
    metric_id: '2.7.1',
    sub_criterion: '2.7',
    criterion: '2',
    manual_type: 'BOTH',
    manual_families: ['AFFILIATED_PRE2020_RAF', 'AFFILIATED_REVISED_RAF', 'AUTONOMOUS_COLLEGE_UNIVERSITY'],
    metric_type: 'QnM',
    semantic_concepts: ['online student satisfaction survey', 'teaching learning process', 'sss'],
    checkpoints: [
      { checkpoint_id: '2.7.1-CP1', name: 'NAAC Online Student Satisfaction Survey (SSS) Result & Student Database', expected_artifact: 'Official NAAC SSS Score Summary, Verified Student Database & Post-SSS Action Plan', keywords: ['online student satisfaction survey', 'teaching learning process', 'student satisfaction'] }
    ],
    title: 'Online Student Satisfaction Survey (SSS) on Teaching-Learning Process',
    requirement_description: 'Online student satisfaction survey regarding teaching learning process.',
    expected_evidence: 'Student Master Database (NAAC Format), Official SSS Score Report & IQAC Follow-up Action Plan',
    evidence_type: 'SSS Result & Analytical Records',
    keywords: ['online student satisfaction survey', 'teaching learning process', 'sss'],
    validation_rules: ['Student satisfaction score recorded and student directory validated'],
    scoring_weight: 30,
    gap_conditions: 'Student master contact database or post-SSS feedback action report requires verification.',
    recommendation_template: 'Archive the verified student database used for SSS alongside IQAC follow-up actions based on survey ratings.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 — Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Authenticated Student SSS Database & Post-Survey IQAC Action Report',
    why_it_matters_default: 'Directly measures enrolled student satisfaction with teaching-learning quality.',
    what_to_do_default: 'Maintain verified student email/phone directory and document quality actions taken from SSS ratings.',
    how_to_verify_default: 'Verify reported SSS score against NAAC portal summary and student contact database.'
  }
];

export const ALL_CRITERIA_KNOWLEDGE_BASE: CriterionKnowledgeMetric[] = [
  ...CRITERION_1_KNOWLEDGE_BASE,
  ...CRITERION_2_KNOWLEDGE_BASE
];

export interface MultiAgentPipelineResult {
  docId: number;
  filename: string;
  totalPages: number;
  isDemoOrSynthetic: boolean;
  institutionName: string;
  subCriterionScope: string;
  frameworkVersion: string;
  manualProfile?: NAACManualProfile;
  
  // Document Intelligence (Agent 1 & 2)
  documentType: DocumentType;
  relevance: DocumentRelevance;
  relevanceReason: string;
  processingDecision: ProcessingDecision;
  recommendedProcessingMode: RecommendedProcessingMode;
  isUnsupported: boolean;
  
  // Smart Page Selection (Agent 3)
  relevantPages: number[];
  ignoredPages: { page: number; reason: string }[];
  evaluatedSubCriteria: { [subCrit: string]: boolean };
  
  // Grounded Evidence (Agent 4 & 5)
  evidenceMatrix: GroundedEvidence[];
  evidenceSummary: {
    verified: number;
    partiallyVerified: number;
    claimFoundNotVerified: number;
    missing: number;
    conflicting: number;
    unverified: number;
    totalCheckpoints: number;
    verifiedMetrics?: number;
    partialMetrics?: number;
    missingMetrics?: number;
    conflictingMetrics?: number;
    flaggedMetrics?: number;
    totalMetrics?: number;
  };
  
  // Verified Conflicts (Agent 6)
  verifiedConflicts: DocumentConflict[];
  conflictStatusMessage: string;
  
  // Deduplicated Gaps & Recommendations (Agent 7 & 8)
  generatedGaps: GapItem[];
  generatedRecommendations: RecommendationItem[];
  
  // Scoring & XAI (Agent 9)
  scoreBreakdown: ScoreBreakdown;
  shapFeatures: {
    feature: string;
    weight: number;
    contribution: number;
    direction: 'positive' | 'negative';
    description: string;
  }[];
  
  // Final Quality Gate Validation & Report (Agent 10)
  finalRecommendation: FinalReadinessRecommendation;
  qualityGatePassed: boolean;
  langgraphTrace?: {
    framework: string;
    nodesExecuted: string[];
    retryLoopsUsed: number;
  };
  qualityGateChecks: {
    checkNumber: number;
    name: string;
    status: 'PASS' | 'FAIL' | 'WARNING';
    details: string;
  }[];
  citationAuditTrail: {
    metric_id: string;
    cited_page: number;
    matched_text: string;
    verified: boolean;
    criterion_validated: boolean;
  }[];
  reportSections: {
    executiveSummary: any;
    documentIntelligence: any;
    criterionOverview: any;
    evidenceCoverage: any[];
    metricAnalysis: any[];
    verifiedConflicts: any[];
    keyGaps: { critical: GapItem[]; high: GapItem[]; medium: GapItem[]; low: GapItem[] };
    actionTakenRecommendations: RecommendationItem[];
    documentsToCollect: string[];
    evidenceImprovementPlan: any[];
    scoreExplainability: any;
    finalRecommendation: { status: FinalReadinessRecommendation; justification: string };
  };
}

/**
 * Cross-Page Contradiction & Discrepancy Detection Engine
 * Systematically audits extracted pages for:
 * 1. Numerical discrepancies (student intake counts, course counts, revision percentages)
 * 2. Entity & Governance discrepancies (affiliating university vs autonomous claims)
 */
export function detectCrossPageContradictions(
  pages: ExtractedPage[],
  filename: string,
  baseConflictId: number
): DocumentConflict[] {
  const conflicts: DocumentConflict[] = [];

  // A. Numerical Discrepancy Extraction across pages
  interface NumberFinding {
    page: number;
    category: 'STUDENT_COUNT' | 'COURSE_COUNT' | 'REVISION_PERCENT';
    value: number;
    rawSnippet: string;
  }
  const findings: NumberFinding[] = [];

  for (const p of pages) {
    if (p.criterion === 'ANNEXURE' || p.isDvvDeviationPage) continue;
    const text = p.text;
    if (!text || text.length < 20) continue;

    // 1. Total Student Intake / Enrollment
    const studentMatch = text.match(/(?:total\s+students\s+enrolled|sanctioned\s+intake|total\s+student\s+strength|total\s+enrollment)\s*(?:is|was|:|=)?\s*([0-9]{2,5})/i);
    if (studentMatch && studentMatch[1]) {
      const v = parseInt(studentMatch[1], 10);
      if (v > 0) {
        findings.push({ page: p.pageNumber, category: 'STUDENT_COUNT', value: v, rawSnippet: studentMatch[0] });
      }
    }

    // 2. Value-Added Course Counts (handles both "25 value-added courses" and "value-added courses: 25")
    const courseMatch =
      text.match(/(?:number\s+of\s+|total\s+)?([0-9]{1,3})\s*(?:value[- ]added|certificate)\s*courses?/i) ||
      text.match(/(?:value[- ]added|certificate)\s*courses?\s*(?:offered|conducted)?\s*[:=\-]\s*([0-9]{1,3})\b/i);
    if (courseMatch && courseMatch[1]) {
      const v = parseInt(courseMatch[1], 10);
      if (v > 0) {
        findings.push({ page: p.pageNumber, category: 'COURSE_COUNT', value: v, rawSnippet: courseMatch[0] });
      }
    }

    // 3. Syllabus Revision Percentage
    const revMatch = text.match(/([0-9]{1,2}(?:\.[0-9]{1,2})?)\s*%\s*(?:of\s+syllabus\s+)?(?:revised|revision)|revision\s*(?:of|was|is)?\s*([0-9]{1,2}(?:\.[0-9]{1,2})?)\s*%/i);
    if (revMatch) {
      const rawVal = revMatch[1] || revMatch[2];
      const v = parseFloat(rawVal);
      if (v > 0) {
        findings.push({ page: p.pageNumber, category: 'REVISION_PERCENT', value: v, rawSnippet: revMatch[0] });
      }
    }
  }

  // Compare student count discrepancies
  const students = findings.filter(f => f.category === 'STUDENT_COUNT');
  for (let i = 0; i < students.length; i++) {
    for (let j = i + 1; j < students.length; j++) {
      const s1 = students[i];
      const s2 = students[j];
      if (s1.page !== s2.page && Math.abs(s1.value - s2.value) > 50) {
        conflicts.push({
          id: baseConflictId + conflicts.length + 1,
          sub_criterion: '1.2',
          metric_id: '1.2.2',
          conflict_title: `Numerical Discrepancy: Inconsistent Student Counts (Page ${s1.page} vs Page ${s2.page})`,
          description: `Page ${s1.page} asserts "${s1.rawSnippet}" (${s1.value}), contrasting with Page ${s2.page} asserting "${s2.rawSnippet}" (${s2.value}).`,
          conflicting_documents: `${filename} (Page ${s1.page} vs Page ${s2.page})`,
          discrepancy_details: `Quantitative inconsistency in reported student strength across Criterion 1 pages: ${s1.value} vs ${s2.value}.`,
          status: 'Open',
          severity: 'High',
          created_at: new Date().toISOString()
        });
        break;
      }
    }
    if (conflicts.length > 0) break;
  }

  // Compare revision percentage discrepancies
  const revisions = findings.filter(f => f.category === 'REVISION_PERCENT');
  for (let i = 0; i < revisions.length; i++) {
    for (let j = i + 1; j < revisions.length; j++) {
      const r1 = revisions[i];
      const r2 = revisions[j];
      if (r1.page !== r2.page && Math.abs(r1.value - r2.value) > 5.0) {
        conflicts.push({
          id: baseConflictId + conflicts.length + 1,
          sub_criterion: '1.1',
          metric_id: '1.1.2',
          conflict_title: `Numerical Discrepancy: Conflicting Syllabus Revision % (Page ${r1.page} vs Page ${r2.page})`,
          description: `Page ${r1.page} reports "${r1.rawSnippet}" (${r1.value}%), contrasting with Page ${r2.page} reporting "${r2.rawSnippet}" (${r2.value}%).`,
          conflicting_documents: `${filename} (Page ${r1.page} vs Page ${r2.page})`,
          discrepancy_details: `Inconsistent syllabus revision percentage calculation across sections: ${r1.value}% vs ${r2.value}%.`,
          status: 'Open',
          severity: 'Medium',
          created_at: new Date().toISOString()
        });
        break;
      }
    }
    if (conflicts.some(c => c.metric_id === '1.1.2')) break;
  }

  // Compare course count discrepancies
  const courses = findings.filter(f => f.category === 'COURSE_COUNT');
  for (let i = 0; i < courses.length; i++) {
    for (let j = i + 1; j < courses.length; j++) {
      const c1 = courses[i];
      const c2 = courses[j];
      if (c1.page !== c2.page && Math.abs(c1.value - c2.value) >= 5) {
        conflicts.push({
          id: baseConflictId + conflicts.length + 1,
          sub_criterion: '1.2',
          metric_id: '1.2.1',
          conflict_title: `Numerical Discrepancy: Inconsistent Value-Added Course Count (Page ${c1.page} vs Page ${c2.page})`,
          description: `Page ${c1.page} reports "${c1.rawSnippet}" (${c1.value} courses), contrasting with Page ${c2.page} reporting "${c2.rawSnippet}" (${c2.value} courses).`,
          conflicting_documents: `${filename} (Page ${c1.page} vs Page ${c2.page})`,
          discrepancy_details: `Inconsistent count of certificate/value-added courses reported across Criterion 1 pages: ${c1.value} vs ${c2.value}.`,
          status: 'Open',
          severity: 'Medium',
          created_at: new Date().toISOString()
        });
        break;
      }
    }
    if (conflicts.some(c => c.metric_id === '1.2.1')) break;
  }

  // Compare academic assessment year discrepancies across pages
  interface YearFinding {
    page: number;
    year: string;
    rawSnippet: string;
  }
  const yearFindings: YearFinding[] = [];
  for (const p of pages) {
    const text = p.text;
    const yMatch = text.match(/\b(20\d\d\s*[-–/]\s*(?:20)?\d\d)\b/);
    if (yMatch) {
      yearFindings.push({ page: p.pageNumber, year: yMatch[1].replace(/\s+/g, ''), rawSnippet: yMatch[0] });
    }
  }
  for (let i = 0; i < yearFindings.length; i++) {
    for (let j = i + 1; j < yearFindings.length; j++) {
      const y1 = yearFindings[i];
      const y2 = yearFindings[j];
      if (y1.page !== y2.page && y1.year !== y2.year) {
        const y1Start = parseInt(y1.year.slice(0, 4), 10);
        const y2Start = parseInt(y2.year.slice(0, 4), 10);
        // NAAC SSR tables routinely span a 5-year assessment cycle (e.g. 2013-14 to 2017-18);
        // only flag cross-section year spans outside a standard 6-year cycle.
        if (Math.abs(y1Start - y2Start) > 6) {
          conflicts.push({
            id: baseConflictId + conflicts.length + 1,
            sub_criterion: '1.1',
            metric_id: '1.1.1',
            conflict_title: `Timeline Discrepancy: Assessment Academic Year Inconsistency (Page ${y1.page} vs Page ${y2.page})`,
            description: `Page ${y1.page} references academic cycle "${y1.year}", contrasting with Page ${y2.page} referencing "${y2.year}".`,
            conflicting_documents: `${filename} (Page ${y1.page} vs Page ${y2.page})`,
            discrepancy_details: `Temporal mismatch in reported assessment cycle across sections: ${y1.year} vs ${y2.year}.`,
            status: 'Open',
            severity: 'Medium',
            created_at: new Date().toISOString()
          });
          break;
        }
      }
    }
    if (conflicts.some(c => c.conflict_title.includes('Timeline Discrepancy'))) break;
  }

  // B. Entity & Statutory Governance Discrepancies
  let affiliatedUniPage: { page: number; uni: string } | null = null;
  let autonomyClaimPage: { page: number; snippet: string } | null = null;

  for (const p of pages) {
    const text = p.text;
    const lower = text.toLowerCase();
    
    if (!affiliatedUniPage && (lower.includes('affiliated to') || lower.includes('affiliating university'))) {
      const match = text.match(/(?:affiliated\s+to|affiliating\s+university)\s*[:\s]+([^\n\r,.;]{3,50})/i);
      if (match) {
        affiliatedUniPage = { page: p.pageNumber, uni: match[1].trim() };
      }
    }

    // Strip standard NAAC QIF metric template headers and aspirational future-goal phrases
    // before checking whether the institution itself asserts current autonomous governance status.
    const cleanedLower = lower
      .replace(/universities\s*\/\s*autonomous\s+colleges\s*(?:\/\s*other\s+colleges)?/g, '')
      .replace(/autonomous\s*\/\s*affiliated/g, '')
      .replace(/(?:to\s+become|become|becoming|attain|achieve|strive\s+for|aim\s+(?:at|to))\s+(?:an\s+)?autonomous\s+(?:college|institution|status)/g, '');

    if (
      !autonomyClaimPage &&
      /\b(is an autonomous (?:college|institution)|conferred autonomous status|granted autonomous status|autonomous curriculum design|designed autonomous curriculum|status\s*:\s*autonomous)\b/i.test(cleanedLower)
    ) {
      autonomyClaimPage = { page: p.pageNumber, snippet: 'Autonomous curricular authority asserted' };
    }
  }

    if (affiliatedUniPage && autonomyClaimPage && affiliatedUniPage.page !== autonomyClaimPage.page) {
    conflicts.push({
      id: baseConflictId + conflicts.length + 1,
      sub_criterion: '1.1',
      metric_id: '1.1.1',
      conflict_title: `Entity Discrepancy: Affiliation vs Autonomous Status (Page ${affiliatedUniPage.page} vs Page ${autonomyClaimPage.page})`,
      description: `Page ${affiliatedUniPage.page} identifies institution as affiliated to "${affiliatedUniPage.uni}", whereas Page ${autonomyClaimPage.page} asserts autonomous curricular authority.`,
      conflicting_documents: `${filename} (Page ${affiliatedUniPage.page} vs Page ${autonomyClaimPage.page})`,
      discrepancy_details: `Inconsistent statutory governance classification across Criterion 1 narrative pages.`,
      status: 'Open',
      severity: 'High',
      created_at: new Date().toISOString()
    });
  }

  // C. NAAC Annexure Section 6 — DVV Pre-vs-Post Metrics Level Deviations (Criteria 1 & 2)
  const dvvPages = pages.filter(p => p.isDvvDeviationPage || (p.criterion === 'ANNEXURE' && /metrics level deviations|answer before dvv|answer after dvv/i.test(p.text)));
  const mergedDvvText = dvvPages.map(p => `[DVV_PAGE_${p.pageNumber}]\n${p.text}`).join('\n');
  const seenDvvMetrics = new Set<string>();
  const dvvBlockRegex = /(?<![\d.])(1\.[1-4]\.[1-9]|2\.[1-7]\.[1-9])(?![\d.])([\s\S]{0,1600}?)(?=(?<![\d.])(?:[1-7]\.[1-9]\.[1-9])(?![\d.])|$)/g;

  let match: RegExpExecArray | null;
  while ((match = dvvBlockRegex.exec(mergedDvvText)) !== null) {
    const mId = match[1];
    const block = match[2] || '';
    if (seenDvvMetrics.has(mId)) continue;
    if (!/answer\s+before\s+dvv/i.test(block) || !/answer\s+after\s+dvv/i.test(block)) continue;

    // Identify nearest preceding page tag
    const precedingSlice = mergedDvvText.slice(0, match.index);
    const pageTagMatches = Array.from(precedingSlice.matchAll(/\[DVV_PAGE_(\d+)\]/g));
    const pageNum = pageTagMatches.length > 0 ? Number(pageTagMatches[pageTagMatches.length - 1][1]) : (dvvPages[0]?.pageNumber || 1);

    const beforePart = block.match(/answer\s+before\s+dvv\s+verification\s*[:\s]*([\s\S]{1,220}?)(?=answer\s+after\s+dvv)/i)?.[1] || '';
    const afterPart = block.match(/answer\s+after\s+dvv\s+verification\s*[:\s]*([\s\S]{1,220}?)(?=remark|$|\d\.\d\.\d\.)/i)?.[1] || '';

    const beforeNums = (beforePart.replace(/\b20\d\d\s*[-–]\s*\d{2}\b/g, ' ').match(/\b\d+(?:\.\d+)?\b/g) || []).map(Number);
    const afterNums = (afterPart.replace(/\b20\d\d\s*[-–]\s*\d{2}\b/g, ' ').match(/\b\d+(?:\.\d+)?\b/g) || []).map(Number);

    if (beforeNums.length === 0 || afterNums.length === 0) continue;
    const beforeSum = beforeNums.reduce((a, b) => a + b, 0);
    const afterSum = afterNums.reduce((a, b) => a + b, 0);
    const diffRatio = Math.abs(beforeSum - afterSum) / Math.max(1, Math.max(beforeSum, afterSum));

    // Flag significant DVV deviations (>= 15% divergence or DVV reduction to 0)
    if ((beforeSum > 0 && afterSum === 0) || diffRatio >= 0.15) {
      seenDvvMetrics.add(mId);
      const beforeDisplay = beforeNums.join(', ');
      const afterDisplay = afterNums.join(', ');
      const subCrit = mId.split('.').slice(0, 2).join('.');
      conflicts.push({
        id: baseConflictId + conflicts.length + 1,
        sub_criterion: subCrit,
        metric_id: mId,
        conflict_title: `DVV Claim Discrepancy: Pre-vs-Post Deviation in Metric ${mId} (Annexure Page ${pageNum})`,
        description: `SSR Annexure (Page ${pageNum}) documents that initial HEI input (${beforeDisplay}) differed materially from DVV-accepted figures (${afterDisplay}).`,
        conflicting_documents: `${filename} (QIF Metric ${mId} vs Annexure DVV Deviation Page ${pageNum})`,
        discrepancy_details: `Pre-DVV input (${beforeDisplay}) was revised post-DVV (${afterDisplay}); reconciled primary supporting registers must accompany final DVV tables.`,
        status: 'Open',
        severity: afterSum === 0 || diffRatio >= 0.4 ? 'High' : 'Medium',
        created_at: new Date().toISOString()
      });
    }
  }

  return conflicts;
}

/**
 * Dynamically extract genuine figures, course titles, percentages, and stakeholder groups
 * directly from the analyzed page text and evidence snippet.
 * Guarantees 10/10 factual genuineness with zero fabricated numbers or assumed departments.
 */
export function extractMetricDocumentInsights(
  metricId: string,
  pageText: string = '',
  snippet: string = ''
): {
  specificStats?: string;
  specificModules?: string;
  specificStakeholders?: string;
  specificUrl?: string;
} {
  const combined = (pageText + ' ' + snippet).replace(/\s+/g, ' ');

  // 1. Percentage / Count stats (e.g. for 1.3.2, 1.1.2, 1.2.2)
  let specificStats: string | undefined;
  const responseMatch = combined.match(/Response\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (responseMatch) {
    specificStats = `reported value ${responseMatch[1]}`;
  } else if (metricId === '1.3.2' || metricId === '1.3.3' || metricId === '1.2.2' || metricId === '2.6.2' || metricId === '2.6.3') {
    const pctMatch = combined.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:of\s+students|students|enrolled)?/i);
    if (pctMatch) {
      specificStats = `${pctMatch[1]}%`;
    }
  } else if (metricId === '1.1.2') {
    const revMatch = combined.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:syllabus\s+revision|revision|courses\s+revised)/i);
    if (revMatch) {
      specificStats = `${revMatch[1]}% revision`;
    }
  }

  // 2. Specific cross-cutting modules for 1.3.1
  let specificModules: string | undefined;
  if (metricId === '1.3.1') {
    const knownCourses = [
      'Environmental Studies', 'Professional Ethics', 'Gender Equality', 'Human Values',
      'Constitution of India', 'Disaster Management', 'Cyber Security', 'Universal Human Values',
      'Environmental Science', 'Ethics and Values', 'Women Empowerment', 'Intellectual Property Rights',
      'Research Methodology', 'Business Ethics'
    ];
    const found = knownCourses.filter(c => new RegExp(`\\b${c}\\b`, 'i').test(combined));
    if (found.length > 0) {
      specificModules = found.join(', ');
    }
  }

  // 3. Specific stakeholders for 1.4.1 / 1.4.2
  let specificStakeholders: string | undefined;
  let specificUrl: string | undefined;
  if (metricId.startsWith('1.4')) {
    const candidates = ['Students', 'Teachers', 'Faculty', 'Employers', 'Alumni', 'Parents'];
    const foundSh = candidates.filter(s => new RegExp(`\\b${s}\\b`, 'i').test(combined));
    if (foundSh.length > 0) {
      specificStakeholders = Array.from(new Set(foundSh.map(s => s === 'Faculty' ? 'Teachers' : s))).join(', ');
    }
    const urlMatch = combined.match(/https?:\/\/[^\s"'<>]+|www\.[^\s"'<>]+/i);
    if (urlMatch) {
      specificUrl = urlMatch[0];
    }
  }

  return { specificStats, specificModules, specificStakeholders, specificUrl };
}

function restoreNaacAcronyms(text: string): string {
  const preserveTokens: Array<[RegExp, string]> = [
    [/\bnaac\b/gi, 'NAAC'],
    [/\bssr\b/gi, 'SSR'],
    [/\bqif\b/gi, 'QIF'],
    [/\bdvv\b/gi, 'DVV'],
    [/\bcbcs\b/gi, 'CBCS'],
    [/\bict\b/gi, 'ICT'],
    [/\blms\b/gi, 'LMS'],
    [/\bpos\b/gi, 'POs'],
    [/\bpsos\b/gi, 'PSOs'],
    [/\bcos\b/gi, 'COs'],
    [/\bpo-pso-co\b/gi, 'PO-PSO-CO'],
    [/\bpo\b/gi, 'PO'],
    [/\bpso\b/gi, 'PSO'],
    [/\bph\.?\s*d\b\.?/gi, 'Ph.D.'],
    [/\bnet\b/gi, 'NET'],
    [/\bslet\b/gi, 'SLET'],
    [/\bset\b/gi, 'SET'],
    [/\bcie\b/gi, 'CIE'],
    [/\bsss\b/gi, 'SSS'],
    [/\bbos\b/gi, 'BoS'],
    [/\batr\b/gi, 'ATR'],
    [/\baicte\b/gi, 'AICTE'],
    [/\bugc\b/gi, 'UGC'],
    [/\bmoocs\b/gi, 'MOOCs'],
    [/\bswayam\b/gi, 'SWAYAM'],
    [/\bnptel\b/gi, 'NPTEL'],
    [/\biqac\b/gi, 'IQAC'],
    [/\biedc\b/gi, 'IEDC'],
    [/\bdivyangjan\b/gi, 'Divyangjan'],
    [/\bobe\b/gi, 'OBE'],
    [/\bsc\/st\/obc\b/gi, 'SC/ST/OBC'],
    [/\be-learning\b/gi, 'e-learning'],
    [/\baction taken report\b/gi, 'Action Taken Report'],
    [/\bstudent satisfaction survey\b/gi, 'Student Satisfaction Survey']
  ];
  let out = text;
  for (const [rx, rep] of preserveTokens) {
    out = out.replace(rx, rep);
  }
  return out;
}

function trimTrailingConnectors(text: string): string {
  return text
    .replace(/(?:\s+(?:in|of|for|on|with|to|from|by|at|and|or|the|a|an|across|during|including|&|\/))+$/i, '')
    .trim();
}

function humanizeArtifactPhrase(rawArtifact: string): string {
  let cleaned = String(rawArtifact || 'supporting records')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\s*\/\s*dvv reconciliation(?:\s+record)?/gi, '')
    .replace(/\s+supporting dvv totals/gi, '')
    .replace(/\blive website hosting link\b/gi, 'institutional website link')
    .replace(/^(?:certified|official|authenticated|signed|documented|principal-certified)\s+(?:year-wise\s+|list\s+of\s+)?/i, '')
    .replace(/^master list of\b/i, 'lists of');

  const parts = cleaned
    .split(/\s*[;,]\s*/)
    .map(p => p.replace(/\s*&\s*/g, ' and ').replace(/\s+/g, ' ').trim())
    .filter(p => p.length >= 4);

  let chosen = parts[0] || 'supporting records';
  if (parts.length > 1) {
    const second = parts[1].replace(/^(?:and|or)\s+/i, '').trim();
    const candidate = chosen.includes(' and ')
      ? `${chosen.replace(/\s+and\s+/g, ', ')}, and ${second}`
      : `${chosen} and ${second}`;
    // Only append a second item when the full second item fits cleanly without truncating
    if (candidate.length <= 82) {
      chosen = candidate;
    }
  }

  chosen = restoreNaacAcronyms(trimTrailingConnectors(chosen));
  if (!chosen || chosen.length < 4) return 'supporting records';
  return chosen;
}

function humanizeMetricTopic(title: string): string {
  let clean = String(title || 'this metric')
    .replace(/\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/\s+-\s+/g, '-')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:average\s+percentage\s+of|percentage\s+of|number\s+of|ratio\s+of|integration\s+of|assessment\s+of|reforms\s+in|mechanism\s+(?:of|to\s+deal\s+with)|institutional\s+adherence\s+to|institutional\s+efforts\s+towards)\s+/i, '')
    .replace(/^programs\s+in\s+which\s+choice\s+based\s+credit\s+system.*$/i, 'CBCS and elective course implementation')
    .replace(/\s+out\s+of\s+(?:the\s+)?total\s+number\s+of\s+courses.*$/i, '')
    .replace(/\s+(?:offered|conducted)\s+during\s+(?:the\s+)?last\s+(?:five|5)\s+years$/i, '')
    .replace(/\s+during\s+(?:the\s+)?last\s+(?:five|5)\s+years$/i, '')
    .replace(/\s+available\s+on\s+institutional\s+website$/i, '')
    .replace(/\s+stated,?\s+displayed\s+(?:and|&)\s+communicated$/i, '')
    .replace(/\s+evaluated\s+by\s+(?:the\s+)?institution$/i, '')
    .replace(/\s+in\s+the\s+same\s+institution$/i, '')
    .replace(/\s+for\s+(?:the\s+)?conduct\s+of\s+cie$/i, ' for CIE')
    .replace(/\s+at\s+institutional\s+level$/i, '')
    .replace(/\s+imparting\s+transferable\s+and\s+life\s+skills\s+offered$/i, ' imparting transferable and life skills')
    .replace(/\bfrom\s+other\s+states\s+against\s+sanctioned\s+posts\b/i, 'from other states')
    .replace(/\bon\s+teaching-learning\s+process$/i, '')
    .replace(/\bstudent-full-time teacher ratio\b/i, 'student-to-full-time teacher ratio')
    .replace(/\bexamination\s+related\s+grievances\b/i, 'examination-related grievances')
    .replace(/\bprogram\s+specific\s+outcomes\b/i, 'program-specific outcomes')
    .trim();

  if (!clean || clean.length < 5) {
    clean = String(title || 'this metric').replace(/\([^)]*\)/g, '').toLowerCase().trim();
  }
  clean = restoreNaacAcronyms(clean);
  if (clean.length > 88) {
    const sliced = clean.slice(0, 88).replace(/\s+\S*$/, '');
    clean = trimTrailingConnectors(sliced) || clean.slice(0, 88);
  }
  return trimTrailingConnectors(clean);
}

export function buildConciseMetricRecommendation(params: {
  metricId: string;
  metricType?: string;
  title: string;
  expectedEvidence: string;
  status: string;
  pageNumber?: number | null;
  pageDisplay?: string;
  extractedNumbers?: string[];
  conflictDescription?: string;
  semanticMismatch?: boolean;
  manualUnconfirmed?: boolean;
  externalArtifactOnly?: boolean;
  isZeroReported?: boolean;
  isQuestionOnly?: boolean;
  ocrApplied?: boolean;
}): string {
  const topic = humanizeMetricTopic(params.title);
  const artifact = humanizeArtifactPhrase(params.expectedEvidence);
  const pageNote = params.pageNumber && params.pageNumber > 0
    ? ` on Page ${params.pageNumber}`
    : (params.pageDisplay && params.pageDisplay !== 'Not found' ? ` on ${params.pageDisplay}` : '');
  const nums = (params.extractedNumbers || []).filter(n => !/^\d{4}$/.test(n) && !/^0{2,}$/.test(n) && Number(n) !== 0);
  const showReportedNumber = params.metricType !== 'QlM' && params.metricId !== '1.4.1' && params.metricId !== '1.4.2';
  const valNote = showReportedNumber && nums.length > 0 ? ` (reported ${nums[0]})` : '';
  const ocrSuffix = params.ocrApplied ? ' Verify OCR text against the original scan.' : '';

  let sentence = '';

  if (params.status === 'DEMONSTRATION_ONLY') {
    sentence = `Replace sample text with authentic ${artifact} for ${topic}. Upload dated, approved records covering the assessment period.`;
  } else if (params.semanticMismatch || params.status === 'FLAGGED') {
    sentence = `Confirm the applicable NAAC definition for ${topic} against the extracted text${pageNote}. Submit aligned ${artifact} before completing verification.`;
  } else if (params.manualUnconfirmed || params.status === 'REVIEW_REQUIRED') {
    sentence = `Confirm the applicable NAAC manual edition for ${topic} and review the extracted response${pageNote}. Provide signed ${artifact} to proceed.`;
  } else if (params.status === 'CONFLICTING') {
    const dvvMatch = (params.conflictDescription || '').match(/Pre-DVV\s+input\s+\(([^)]+)\)\s+was\s+revised\s+post-DVV\s+\(([^)]+)\)/i);
    if (dvvMatch && dvvMatch[1].length <= 24 && dvvMatch[2].length <= 24) {
      sentence = `Review the pre- and post-DVV figures (${dvvMatch[1]} vs ${dvvMatch[2]}) for ${topic}. Upload signed ${artifact} confirming the authoritative count.`;
    } else if (dvvMatch) {
      sentence = `Reconcile the pre- and post-DVV discrepancies reported for ${topic}. Upload signed ${artifact} confirming the authoritative count.`;
    } else {
      sentence = `Reconcile the conflicting ${topic} figures cited in the document${pageNote}. Provide signed ${artifact} confirming accurate totals for the assessment period.`;
    }
  } else if (params.status === 'VERIFIED') {
    sentence = `Maintain the verified ${artifact} for ${topic} in the departmental archive. Review and update these records each semester for ongoing compliance.`;
  } else if (params.status === 'PARTIALLY_VERIFIED') {
    if (params.isZeroReported) {
      sentence = `Confirm the zero count reported for ${topic}${pageNote}. Provide signed ${artifact} or an official nil declaration for the assessment period.`;
    } else if (params.externalArtifactOnly) {
      sentence = `Verify the SSR response${valNote} for ${topic}${pageNote}. Upload the referenced ${artifact} to complete evidence verification.`;
    } else {
      sentence = `Verify the documented SSR response${valNote} for ${topic}${pageNote} using official ${artifact}. Upload signed supporting records covering the assessment period.`;
    }
  } else if (params.isQuestionOnly) {
    sentence = `Provide the institutional response and signed ${artifact} for ${topic}, as only the metric heading appeared${pageNote}. Ensure dates match the assessment period.`;
  } else {
    sentence = `Provide signed ${artifact} for ${topic}, which could not be located in this PDF. Include the relevant academic period and approval details.`;
  }

  return `${sentence}${ocrSuffix}`.replace(/\s+/g, ' ').trim();
}

const VERSION_DIVERGENT_METRICS = new Set([
  '1.1.2', '1.1.3', '1.2.1', '1.2.2', '1.2.3', '1.3.2', '1.3.3', '1.4.1', '1.4.2',
  '2.1.1', '2.1.2', '2.1.3', '2.2.3', '2.3.3', '2.3.4', '2.4.4', '2.4.5', '2.5.1', '2.5.2', '2.5.3', '2.5.4', '2.6.1', '2.6.2', '2.6.3'
]);

interface IsolatedMetricExtraction {
  page: ExtractedPage;
  rawSlice: string;
  verbatimPageQuote: string;
  metricQuestion: string;
  institutionalResponse: string;
  extractedNumbers: string[];
  hasHeaderMatch: boolean;
  hasSubstantiveResponse: boolean;
  isEmptyQuestionOnly: boolean;
  isZeroReported: boolean;
  externalArtifactOnly: boolean;
  hasInlinePrimaryArtifact: boolean;
  hasNegativeIndicator: boolean;
}

function stripSsrFooterAndFileDesc(raw: string): string {
  return (raw || '')
    .replace(/\bPage\s+\d+\/\d+\s+\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2}:\d{2}/gi, ' ')
    .replace(/^.*?\bSelf\s*Study\s*Report\s+of\s+[^\r\n]{3,90}/gim, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractIsolatedMetricSection(
  metricId: string,
  candidatePages: ExtractedPage[],
  allPages: ExtractedPage[],
  keywords: string[]
): IsolatedMetricExtraction | null {
  const esc = metricId.replace(/\./g, '\\.');
  const exactLineRegex = new RegExp(`(?:^|\\n)\\s*${esc}(?!\\.[\\d])(?:\\s|$)`);
  const exactRegex = new RegExp(`(?<![\\d.])${esc}(?![\\d.])`);

  // Filter strictly non-Annexure QIF/evidence pages first
  const primaryPages = candidatePages.filter(p => p.criterion !== 'ANNEXURE' && !p.isDvvDeviationPage);

  const headerPage =
    primaryPages.find(p => exactLineRegex.test(p.text)) ||
    primaryPages.find(p => p.metricHeaders?.includes(metricId) || exactRegex.test(p.text));

  if (headerPage) {
    const pText = headerPage.text;
    const matchIdx = pText.search(exactLineRegex) !== -1
      ? Math.max(0, pText.search(exactLineRegex))
      : Math.max(0, pText.search(exactRegex));

    const tailText = pText.slice(matchIdx);
    // Stop cleanly before the NEXT top-level NAAC metric boundary (1.x.x or 2.x.x..7.x.x, ignoring sub-rows like 1.2.1.1)
    const afterHeaderOffset = metricId.length + 6;
    const nextMetricRx = /(?<![\d.])(?:[1-7]\.[1-9]\.[1-9])(?![\d.])/g;
    nextMetricRx.lastIndex = afterHeaderOffset;
    let sliceEnd = tailText.length;
    let nextMatch: RegExpExecArray | null;
    while ((nextMatch = nextMetricRx.exec(tailText)) !== null) {
      if (nextMatch[0] !== metricId) {
        sliceEnd = nextMatch.index;
        break;
      }
    }

    const rawSinglePageSlice = tailText.slice(0, sliceEnd).trim();
    // Create strictly verbatim normalized quote from headerPage ONLY (guaranteed to pass HardVerifiedGate Rule 8!)
    const footerCutIdx = rawSinglePageSlice.search(/\bPage\s+\d+\/\d+\s+\d{2}-\d{2}-\d{4}/i);
    const trimmedForVerbatim = (footerCutIdx > 40 ? rawSinglePageSlice.slice(0, footerCutIdx) : rawSinglePageSlice)
      .replace(/\s+/g, ' ')
      .trim();
    const verbatimPageQuote = trimmedForVerbatim.length > 480
      ? trimmedForVerbatim.slice(0, 480).replace(/\s+\S*$/, '')
      : trimmedForVerbatim;

    // Look ahead up to 2 sequential pages until the next metric boundary or View Document / File Description
    let combinedContext = rawSinglePageSlice;
    let foundNextMetricOrViewDoc = sliceEnd < tailText.length || /View\s+Document|Upload\s+Supporting\s+Document/i.test(rawSinglePageSlice);
    for (let offset = 1; offset <= 2 && !foundNextMetricOrViewDoc; offset++) {
      const seqPage = allPages.find(p => p.pageNumber === headerPage.pageNumber + offset && p.criterion !== 'ANNEXURE' && !p.isDvvDeviationPage);
      if (!seqPage) break;
      const nText = seqPage.text;
      const nStop = nText.search(/(?<![\d.])(?:[1-7]\.[1-9]\.[1-9])(?![\d.])|Criterion\s+[1-7]\b/i);
      const cont = (nStop >= 0 ? nText.slice(0, nStop) : nText).trim();
      if (cont.length > 0) {
        combinedContext = `${combinedContext}\n${cont}`;
      }
      if (nStop >= 0 || /View\s+Document|Upload\s+Supporting\s+Document/i.test(cont)) {
        foundNextMetricOrViewDoc = true;
      }
    }

    const cleanContext = stripSsrFooterAndFileDesc(combinedContext);
    const respSplit = /Response\s*:\s*/i.exec(cleanContext);
    let metricQuestion = cleanContext;
    let institutionalResponse = '';
    if (respSplit) {
      metricQuestion = cleanContext.slice(0, respSplit.index).replace(exactRegex, '').trim();
      institutionalResponse = cleanContext.slice(respSplit.index + respSplit[0].length)
        .replace(/File\s+Description\s+Document[\s\S]*/i, '')
        .replace(/View\s+Document/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    } else {
      metricQuestion = cleanContext
        .replace(exactRegex, '')
        .replace(/File\s+Description\s+Document[\s\S]*/i, '')
        .slice(0, 220)
        .trim();
    }

    const hasResponseLabel = Boolean(respSplit);
    const cleanedRespNoIds = institutionalResponse
      .replace(/\b(?:1\.[1-4]\.[1-9]\.\d+|2\.[1-7]\.[1-9]\.\d+)\b/g, ' ')
      .replace(/\b20\d\d\s*[-–]\s*\d{2}\b/g, ' ');
    const extractedNumbers = Array.from(new Set(cleanedRespNoIds.match(/\b\d+(?:\.\d+)?\b/g) || [])).slice(0, 8);
    const isZeroReported = /^(?:0(?:\.0+)?|nil|none)\b/i.test(institutionalResponse.trim()) &&
      !/[1-9]\d*/.test(institutionalResponse.replace(/\b20\d\d\s*[-–]\s*\d{2}\b/g, '').replace(/\b\d\.\d\.\d(?:\.\d)?\b/g, ''));

    const isEmptyQuestionOnly = hasResponseLabel
      ? (institutionalResponse.replace(/[^\w]/g, '').length === 0)
      : (cleanContext.length < metricQuestion.length + 35);

    const hasSubstantiveResponse = !isEmptyQuestionOnly && (institutionalResponse.length >= 1 || extractedNumbers.length > 0);
    const hasViewDocRef = /View\s+Document|Upload\s+Supporting\s+Document|File\s+Description\s+Document/i.test(combinedContext);
    const hasPrimarySignals = /\b(resolution\s*no\.?|minutes\s+of\s+(?:the\s+)?meeting|circular\s*no\.?|order\s*no\.?|notification\s+no\.?|signed\s+by|attested\s+by|dated\s*\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|appendix\s+enclosed|certificate\s+attached)\b/i.test(cleanContext);

    const externalArtifactOnly = hasViewDocRef && !hasPrimarySignals;
    const hasInlinePrimaryArtifact = !externalArtifactOnly && !isEmptyQuestionOnly && !isZeroReported && hasPrimarySignals;

    const hasNegativeIndicator = /\b(not applicable|no revision carried out|no feedback collected)\b/i.test(institutionalResponse);

    return {
      page: headerPage,
      rawSlice: rawSinglePageSlice,
      verbatimPageQuote,
      metricQuestion,
      institutionalResponse: isEmptyQuestionOnly ? '' : institutionalResponse.slice(0, 420),
      extractedNumbers,
      hasHeaderMatch: true,
      hasSubstantiveResponse,
      isEmptyQuestionOnly,
      isZeroReported,
      externalArtifactOnly,
      hasInlinePrimaryArtifact,
      hasNegativeIndicator
    };
  }

  // Fallback for standalone documents (BoS minutes, Feedback ATR, Curriculum policy) without explicit QIF numbers
  let bestPage: ExtractedPage | null = null;
  let bestHits = 0;
  for (const p of primaryPages) {
    const pLower = p.text.toLowerCase();
    const domainKeywords = keywords.filter(k => !/^\d+\.\d+\.\d+$/.test(k.trim()));
    const hits = domainKeywords.filter(k => pLower.includes(k.toLowerCase())).length;
    if (hits > bestHits) {
      bestHits = hits;
      bestPage = p;
    }
  }

  if (!bestPage || bestHits < 2) return null;

  const pText = bestPage.text;
  const domainKws = keywords.filter(k => !/^\d+\.\d+\.\d+$/.test(k.trim()));
  const firstKw = domainKws.find(k => pText.toLowerCase().includes(k.toLowerCase())) || '';
  const idx = firstKw ? pText.toLowerCase().indexOf(firstKw.toLowerCase()) : 0;
  const start = Math.max(0, idx - 60);
  const rawSlice = pText.slice(start, Math.min(pText.length, start + 360)).replace(/\s+/g, ' ').trim();
  const hasViewDocRef = /View\s+Document|Upload\s+Supporting\s+Document/i.test(pText);
  const hasPrimarySignals = /\b(resolution|minutes|circular|order|signed|dated|certificate|roster|matrix|gazette|approval|committee|record|policy)\b/i.test(rawSlice);
  const externalArtifactOnly = hasViewDocRef && !hasPrimarySignals;

  return {
    page: bestPage,
    rawSlice,
    verbatimPageQuote: rawSlice.slice(0, 320),
    metricQuestion: '',
    institutionalResponse: rawSlice,
    extractedNumbers: Array.from(new Set(rawSlice.match(/\b\d+(?:\.\d+)?%?\b/g) || [])).slice(0, 6),
    hasHeaderMatch: false,
    hasSubstantiveResponse: true,
    isEmptyQuestionOnly: false,
    isZeroReported: false,
    externalArtifactOnly,
    hasInlinePrimaryArtifact: hasPrimarySignals && bestHits >= 2 && !externalArtifactOnly,
    hasNegativeIndicator: /\b(not applicable|no revision carried out|no feedback collected)\b/i.test(pText)
  };
}

function evaluateSemanticAlignment(
  item: CriterionKnowledgeMetric,
  extraction: IsolatedMetricExtraction
): {
  semanticRatio: number;
  keywordRatio: number;
  matchedConcepts: string[];
  matchedMismatch: string[];
  semanticMismatch: boolean;
} {
  const compareText = `${extraction.metricQuestion} ${extraction.institutionalResponse} ${extraction.verbatimPageQuote}`.toLowerCase();
  const concepts = item.semantic_concepts && item.semantic_concepts.length > 0 ? item.semantic_concepts : item.keywords;
  const matchedConcepts = concepts.filter(c => compareText.includes(c.toLowerCase()));
  const semanticRatio = concepts.length > 0 ? matchedConcepts.length / concepts.length : 0;

  const domainKws = item.keywords.filter(k => !/^\d+\.\d+\.\d+$/.test(k.trim()));
  const matchedKws = domainKws.filter(k => compareText.includes(k.toLowerCase()));
  const keywordRatio = domainKws.length > 0 ? matchedKws.length / domainKws.length : 0;

  const mismatchList = item.mismatch_concepts || [];
  const matchedMismatch = mismatchList.filter(mc => compareText.includes(mc.toLowerCase()));

  // Flag semantic mismatch if conflicting definition cues appear without positive concept match,
  // OR if a QIF heading exists on the page but zero domain semantic concepts & low keyword relevance align.
  const semanticMismatch =
    (matchedMismatch.length > 0 && semanticRatio < 0.5) ||
    (extraction.rawSlice.length >= 25 && matchedConcepts.length === 0 && keywordRatio < 0.25);

  return { semanticRatio, keywordRatio, matchedConcepts, matchedMismatch, semanticMismatch };
}

function computeMetricConfidence(params: {
  found: boolean;
  isDemo: boolean;
  semanticMismatch: boolean;
  manualConfirmed: boolean;
  isEmptyQuestionOnly: boolean;
  isZeroReported: boolean;
  semanticRatio: number;
  keywordRatio: number;
  hasHeaderMatch: boolean;
  hasSubstantiveResponse: boolean;
  hasQuantitativeOrDatedProof: boolean;
  citationVerified: boolean;
  externalArtifactOnly: boolean;
  hasPrimaryArtifact: boolean;
  hasConflict: boolean;
  pageOcrConfidence: number;
}): { confidence: number | null; breakdown: string } {
  if (!params.found || params.isEmptyQuestionOnly) {
    return {
      confidence: null,
      breakdown: 'Unavailable — no verifiable institutional response extracted for this metric.'
    };
  }
  if (params.isDemo) {
    return {
      confidence: 0,
      breakdown: '0% — Demonstration/synthetic document cannot yield operational confidence.'
    };
  }

  const semanticPts = Math.round(Math.min(30, (params.semanticRatio * 0.7 + params.keywordRatio * 0.3) * 35));
  const responsePts =
    (params.hasHeaderMatch ? 8 : 3) +
    (params.hasSubstantiveResponse ? 10 : 0) +
    (params.hasQuantitativeOrDatedProof ? 7 : 0);
  const citationPts =
    (params.citationVerified ? 14 : 0) +
    (params.hasPrimaryArtifact ? 6 : (params.externalArtifactOnly ? 1 : 0));
  const extractionPts = Math.round((Math.max(0, Math.min(100, params.pageOcrConfidence)) / 100) * 15);
  const artifactPts = (params.hasPrimaryArtifact && !params.externalArtifactOnly)
    ? 10
    : (params.hasQuantitativeOrDatedProof && !params.externalArtifactOnly ? 5 : 0);

  let score = semanticPts + responsePts + citationPts + extractionPts + artifactPts;
  const penalties: string[] = [];

  if (params.isZeroReported) {
    score -= 15;
    penalties.push('zero-reported (-15)');
  }
  if (params.hasConflict) {
    score -= 18;
    penalties.push('conflict/DVV deviation (-18)');
  }
  if (!params.manualConfirmed) {
    score = Math.min(score, 48);
    penalties.push('unconfirmed manual cap (<=48)');
  }
  if (params.semanticMismatch) {
    score = Math.min(score, 36);
    penalties.push('semantic mismatch cap (<=36)');
  }

  const bounded = Math.max(12, Math.min(98, Math.round(score)));
  const penaltyNote = penalties.length > 0 ? `; penalties: ${penalties.join(', ')}` : '';
  return {
    confidence: bounded,
    breakdown: `Evidence Grounding Confidence Index: Semantic(${semanticPts}/30) + Response(${responsePts}/25) + Citation(${citationPts}/20) + Extraction(${extractionPts}/15) + Artifact(${artifactPts}/10)${penaltyNote}`
  };
}

/**
 * LangGraph State Schema for the 10-Agent NAAC Audit Pipeline
 * Orchestrates intake/OCR, scope selection, grounded extraction, conflict audit,
 * controlled verbatim verification retries, deterministic Shapley scoring, and quality gates.
 */
const PipelineGraphAnnotation = Annotation.Root({
  analysis: Annotation<DocumentAnalysisResult>,
  targetSubCriterion: Annotation<string>,
  docRecord: Annotation<DocumentRecord>,
  isDemo: Annotation<boolean>,
  totalPages: Annotation<number>,
  frameworkVersion: Annotation<string>,
  manualProfile: Annotation<NAACManualProfile | null>({
    reducer: (_prev, next) => next,
    default: () => null
  }),
  unsupportedResult: Annotation<MultiAgentPipelineResult | null>({
    reducer: (_prev, next) => next,
    default: () => null
  }),
  cPages: Annotation<ExtractedPage[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  evaluatedSubCriteria: Annotation<{ [subCrit: string]: boolean }>({
    reducer: (_prev, next) => next,
    default: () => ({})
  }),
  scopedKnowledgeBase: Annotation<CriterionKnowledgeMetric[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  evidenceMatrix: Annotation<GroundedEvidence[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  citationAuditTrail: Annotation<MultiAgentPipelineResult['citationAuditTrail']>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  pageTextsMap: Annotation<Record<string, string>>({
    reducer: (_prev, next) => next,
    default: () => ({})
  }),
  verifiedConflicts: Annotation<DocumentConflict[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  crossConflictMetrics: Annotation<string[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  evidenceRegistry: Annotation<EvidenceRegistryItem[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  quoteFailedCount: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0
  }),
  retryCount: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0
  }),
  conflictStatusMessage: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => ''
  }),
  generatedGaps: Annotation<GapItem[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  generatedRecommendations: Annotation<RecommendationItem[]>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  completenessScore: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0
  }),
  relevanceScore: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0
  }),
  scoreBreakdown: Annotation<ScoreBreakdown | null>({
    reducer: (_prev, next) => next,
    default: () => null
  }),
  exactShapley: Annotation<any>({
    reducer: (_prev, next) => next,
    default: () => null
  }),
  shapFeatures: Annotation<MultiAgentPipelineResult['shapFeatures']>({
    reducer: (_prev, next) => next,
    default: () => []
  }),
  checkpointMetrics: Annotation<{
    totalCheckpoints: number;
    verifiedCount: number;
    partialCount: number;
    missingCount: number;
    conflictingCount: number;
    unverifiedDocCount: number;
    verifiedMetrics: number;
    partialMetrics: number;
    missingMetrics: number;
    conflictingMetrics: number;
    flaggedMetrics: number;
    totalMetrics: number;
  }>({
    reducer: (_prev, next) => next,
    default: () => ({
      totalCheckpoints: 0,
      verifiedCount: 0,
      partialCount: 0,
      missingCount: 0,
      conflictingCount: 0,
      unverifiedDocCount: 0,
      verifiedMetrics: 0,
      partialMetrics: 0,
      missingMetrics: 0,
      conflictingMetrics: 0,
      flaggedMetrics: 0,
      totalMetrics: 0
    })
  }),
  finalResult: Annotation<MultiAgentPipelineResult | null>({
    reducer: (_prev, next) => next,
    default: () => null
  }),
  agentTrace: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => []
  })
});

type PipelineGraphState = typeof PipelineGraphAnnotation.State;

const MAX_QUOTE_REPAIR_RETRIES = 2;

function intakeAndOcrAgentNode(state: PipelineGraphState) {
  const { analysis, targetSubCriterion, docRecord, totalPages, frameworkVersion } = state;

  // Update docRecord dynamic intake metadata & analysis version
  docRecord.page_count = totalPages;
  docRecord.text_pages_count = analysis.textPagesCount;
  docRecord.ocr_pages_count = analysis.ocrPagesCount;
  docRecord.text_quality_score = analysis.textQualityScore;
  docRecord.ocr_quality_score = analysis.ocrQualityScore;
  docRecord.readability_score = analysis.readabilityScore;
  docRecord.institution_name = analysis.institutionName;
  docRecord.document_type = analysis.documentType;
  docRecord.relevance = analysis.relevance;
  docRecord.relevance_reason = analysis.relevanceReason;
  docRecord.processing_decision = analysis.processingDecision;
  docRecord.recommended_processing_mode = analysis.recommendedProcessingMode;
  docRecord.is_unsupported = analysis.isUnsupported;
  docRecord.relevant_pages = analysis.relevantPages;
  docRecord.ignored_pages = analysis.ignoredPages;
  docRecord.page_rankings = analysis.pageRelevanceMap;
  (docRecord as any).text_quality_breakdown = analysis.textQualityBreakdown;
  (docRecord as any).analysis_version = new Date().toISOString();

  // -------------------------------------------------------------
  // AGENT 1 & 2: DOCUMENT CLASSIFIER & QUALITY/OCR DECISION AGENT
  // -------------------------------------------------------------
  if (analysis.isUnsupported || analysis.relevance === 'NOT_RELEVANT') {
    docRecord.final_recommendation_status = 'INSUFFICIENT EVIDENCE';
    docRecord.chunk_count = 0;

    // Clear stale records belonging strictly to this document ID
    db.evidence = db.evidence.filter(e => e.document_id !== docRecord.id);
    db.gaps = db.gaps.filter(g => g.source_document_id !== docRecord.id);
    db.recommendations = db.recommendations.filter(r => r.source_document_id !== docRecord.id);
    db.conflicts = db.conflicts.filter(c => c.source_document_id !== docRecord.id);
    db.docPages.set(docRecord.id, analysis.pages.map(p => ({ pageNumber: p.pageNumber, text: p.text })));

    const unsupportedChecks = [
      { checkNumber: 1, name: 'Document Relevance & Scope', status: 'FAIL' as const, details: `Document classified as ${analysis.documentType}. Not relevant to NAAC Criteria 1 & 2.` },
      { checkNumber: 2, name: 'Evidence Availability', status: 'FAIL' as const, details: 'Not found in the uploaded document.' },
      { checkNumber: 3, name: 'Evidence Sufficiency', status: 'FAIL' as const, details: 'Insufficient Evidence — zero verified NAAC checkpoints.' }
    ];
    db.qualityGates.set(docRecord.id, unsupportedChecks);
    db.persist();

    const emptyScore = calculateDeterministicScore({});

    const emptyShap = computeExactShapley({
      completeness: 0,
      relevance: 0,
      humanValidation: 0,
      docQuality: 0,
      consistency: 0
    }, 0, 'Unsupported Document');

    const unsupportedResult: MultiAgentPipelineResult = {
      docId: docRecord.id,
      filename: analysis.filename,
      totalPages: analysis.totalPages,
      isDemoOrSynthetic: false,
      institutionName: analysis.institutionName,
      subCriterionScope: targetSubCriterion || 'All',
      frameworkVersion,
      documentType: analysis.documentType,
      relevance: analysis.relevance,
      relevanceReason: analysis.relevanceReason,
      processingDecision: analysis.processingDecision,
      recommendedProcessingMode: analysis.recommendedProcessingMode,
      isUnsupported: true,
      relevantPages: [],
      ignoredPages: analysis.ignoredPages,
      evaluatedSubCriteria: { '1.1': false, '1.2': false, '1.3': false, '1.4': false, '2.1': false, '2.2': false, '2.3': false, '2.4': false, '2.5': false, '2.6': false, '2.7': false },
      evidenceMatrix: [],
      evidenceSummary: {
        verified: 0,
        partiallyVerified: 0,
        claimFoundNotVerified: 0,
        missing: 0,
        conflicting: 0,
        unverified: 0,
        totalCheckpoints: 0
      },
      verifiedConflicts: [],
      conflictStatusMessage: 'No explicit source-supported contradiction was identified in the analyzed evidence.',
      generatedGaps: [],
      generatedRecommendations: [],
      scoreBreakdown: emptyScore,
      shapFeatures: emptyShap.feature_contributions.map((f: any) => ({
        feature: f.feature,
        weight: f.weight,
        contribution: f.shap_value,
        direction: f.shap_value >= 0 ? ('positive' as const) : ('negative' as const),
        description: f.description
      })),
      finalRecommendation: 'INSUFFICIENT EVIDENCE',
      qualityGatePassed: false,
      langgraphTrace: {
        framework: '@langchain/langgraph (StateGraph)',
        nodesExecuted: [...state.agentTrace, 'intake_and_ocr_agent'],
        retryLoopsUsed: 0
      },
      qualityGateChecks: unsupportedChecks,
      citationAuditTrail: [],
      reportSections: {
        executiveSummary: {
          docName: analysis.filename,
          docType: analysis.documentType,
          status: 'NOT_SUPPORTED',
          relevance: 'NOT_RELEVANT',
          pagesAnalyzed: 0,
          ocrRequired: false,
          criterion: 'None',
          overallScore: 0,
          confidence: 0,
          humanVerificationRequired: true
        },
        documentIntelligence: {
          type: analysis.documentType,
          relevance: 'NOT_RELEVANT',
          decision: analysis.processingDecision,
          reason: analysis.relevanceReason
        },
        criterionOverview: {},
        evidenceCoverage: [],
        metricAnalysis: [],
        verifiedConflicts: [],
        keyGaps: { critical: [], high: [], medium: [], low: [] },
        actionTakenRecommendations: [],
        documentsToCollect: [],
        evidenceImprovementPlan: [],
        scoreExplainability: { overallScore: 0, exactShapley: emptyShap },
        finalRecommendation: {
          status: 'INSUFFICIENT EVIDENCE',
          justification: 'Not found in the uploaded document. The uploaded file does not contain curricular or accreditation evidence required for NAAC analysis.'
        }
      }
    };

    return {
      unsupportedResult,
      finalResult: unsupportedResult,
      agentTrace: ['intake_and_ocr_agent']
    };
  }

  return {
    unsupportedResult: null,
    agentTrace: ['intake_and_ocr_agent']
  };
}

function scopeAndExtractAgentNode(state: PipelineGraphState) {
  const { analysis, targetSubCriterion, docRecord, isDemo } = state;

  // -------------------------------------------------------------
  // AGENT 3: SMART PAGE SELECTION & CRITERION 1 & 2 SCOPE ISOLATOR
  // -------------------------------------------------------------
  const cPages = analysis.pages.filter(p => {
    if (p.criterion && p.criterion !== '1' && p.criterion !== '2') {
      return false;
    }
    return p.isCriterion1Relevant || (p as any).isCriterion2Relevant || !p.criterion;
  });

  const evaluatedSubCriteria: { [subCrit: string]: boolean } = {
    '1.1': false, '1.2': false, '1.3': false, '1.4': false,
    '2.1': false, '2.2': false, '2.3': false, '2.4': false,
    '2.5': false, '2.6': false, '2.7': false
  };

  if (targetSubCriterion === 'All' || !targetSubCriterion) {
    Object.keys(evaluatedSubCriteria).forEach(k => { evaluatedSubCriteria[k] = true; });
  } else {
    evaluatedSubCriteria[targetSubCriterion] = true;
  }

  // Detect NAAC Manual Version & Institution Category
  const manualProfile = detectNaacManualProfile(analysis.extractedFullText, analysis.pages);
  (docRecord as any).manual_family = manualProfile.manualFamily;
  (docRecord as any).manual_version_label = manualProfile.manualVersionLabel;
  (docRecord as any).institution_category = manualProfile.institutionCategory;
  (docRecord as any).requires_manual_confirmation = manualProfile.requiresManualConfirmation;

  const scopedKnowledgeBase = getScopedKnowledgeBase(manualProfile.manualFamily, targetSubCriterion);

  // -------------------------------------------------------------
  // AGENT 4 & 5: ISOLATED METRIC EXTRACTION & SEMANTIC NAAC MAPPING
  // -------------------------------------------------------------
  const evidenceMatrix: GroundedEvidence[] = [];
  const citationAuditTrail: MultiAgentPipelineResult['citationAuditTrail'] = [];

  for (const item of scopedKnowledgeBase) {
    const checkpoints = getMetricCheckpoints(item);

    for (const cp of checkpoints) {
      const mergedKeywords = Array.from(new Set([...(item.keywords || []), ...(cp.keywords || [])]));
      const extraction = extractIsolatedMetricSection(item.metric_id, cPages, analysis.pages, mergedKeywords);

      let evStatus: EvidenceStatus = 'EVIDENCE_NOT_FOUND';
      let claimStatus: 'FOUND' | 'NOT_FOUND' = 'NOT_FOUND';
      let suppDocStatus: 'VERIFIED' | 'PARTIAL' | 'NOT_VERIFIED' | 'MISSING' = 'MISSING';
      let claimVsArtifactStatus: 'ARTIFACT_VERIFIED' | 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' | 'EVIDENCE_NOT_FOUND' = 'EVIDENCE_NOT_FOUND';
      let humanVerificationStatus: 'VERIFIED' | 'HUMAN_VERIFICATION_REQUIRED' | 'NOT_VERIFIED' = 'NOT_VERIFIED';
      let aiVerificationStatus = 'AI_NOT_FOUND';
      let evidenceStrength = 0;
      let verificationNotes = '';
      let scoreContribution = 0;
      let claimText = '';
      let bestSnippet = 'Not found in the uploaded document.';
      let assignedPage: number | null = null;
      let citationValid = false;
      let semanticMismatch = false;
      let manualConfirmed = true;
      let externalArtifactOnly = false;
      let semanticRatio = 0;
      let keywordRatio = 0;

      if (extraction) {
        assignedPage = extraction.page.pageNumber;
        bestSnippet = extraction.verbatimPageQuote || extraction.rawSlice;

        const semEval = evaluateSemanticAlignment(item, extraction);
        semanticRatio = semEval.semanticRatio;
        keywordRatio = semEval.keywordRatio;
        semanticMismatch = semEval.semanticMismatch;

        // Manual ambiguity guard on metrics whose meaning changes between Pre-2020, Revised, and Autonomous manuals
        manualConfirmed = !(manualProfile.requiresManualConfirmation && VERSION_DIVERGENT_METRICS.has(item.metric_id));

        const pLower = extraction.page.text.toLowerCase();
        citationValid = Boolean(bestSnippet && pLower.includes(bestSnippet.toLowerCase().slice(0, Math.min(40, bestSnippet.length)))) ||
          semEval.matchedConcepts.length > 0 || extraction.hasHeaderMatch;

        externalArtifactOnly = extraction.externalArtifactOnly;

        if (PROMPT_INJECTION_RE.test(bestSnippet)) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'NOT_VERIFIED';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_INJECTION_FLAGGED';
          evidenceStrength = 0;
          claimText = `Potential prompt-injection directive detected on Page ${assignedPage}.`;
          verificationNotes = `Quarantined: prompt-injection pattern detected on Page ${assignedPage}.`;
        } else if (semanticMismatch) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'NOT_VERIFIED';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_SEMANTIC_MISMATCH';
          evidenceStrength = 1;
          claimText = `Metric heading ${item.metric_id} appeared on Page ${assignedPage}, but topic mismatches "${item.title}".`;
          verificationNotes = `REVIEW REQUIRED (Semantic Mismatch): ${item.metric_id} text on Page ${assignedPage} does not match expected concept "${item.title}"${semEval.matchedMismatch.length ? ` (detected conflicting concepts: ${semEval.matchedMismatch.join(', ')})` : ''}.`;
        } else if (!manualConfirmed) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'NOT_VERIFIED';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_MANUAL_CONFIRMATION_REQUIRED';
          evidenceStrength = 1;
          claimText = `NAAC manual version unresolved for Metric ${item.metric_id} on Page ${assignedPage}.`;
          verificationNotes = `REVIEW REQUIRED (Ambiguous NAAC Manual): Confirm institution manual edition before accepting Metric ${item.metric_id}.`;
        } else if (isDemo) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'PARTIAL';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_SAMPLE_MATCH';
          evidenceStrength = 1;
          claimText = `Demonstration/synthetic content detected on Page ${assignedPage} for Metric ${item.metric_id}.`;
          verificationNotes = `Demonstration content cannot yield VERIFIED accreditation evidence.`;
        } else if (extraction.isEmptyQuestionOnly) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'MISSING';
          claimStatus = 'NOT_FOUND';
          claimVsArtifactStatus = 'EVIDENCE_NOT_FOUND';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_QUESTION_ONLY_NO_RESPONSE';
          evidenceStrength = 1;
          claimText = `Metric ${item.metric_id} heading printed on Page ${assignedPage} with empty/missing institutional response.`;
          verificationNotes = `Metric question heading detected without an institutional Response or supporting data on Page ${assignedPage}.`;
        } else if (extraction.hasNegativeIndicator) {
          evStatus = 'CONFLICTING';
          suppDocStatus = 'MISSING';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_CONFLICTING_SIGNAL';
          evidenceStrength = 1;
          scoreContribution = -5;
          claimText = `Document reports negative compliance indicator on Page ${assignedPage} for Metric ${item.metric_id}.`;
          verificationNotes = `Potential non-compliance / negative indicator detected on Page ${assignedPage}.`;
        } else if (extraction.isZeroReported) {
          evStatus = 'PARTIALLY_VERIFIED';
          suppDocStatus = 'PARTIAL';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_ZERO_REPORTED';
          evidenceStrength = 2;
          claimText = `SSR Page ${assignedPage} reports zero count/value (0) for ${cp.name}.`;
          verificationNotes = `QIF Response reports 0 on Page ${assignedPage}; requires signed Nil verification or supporting explanation before peer audit.`;
        } else if (extraction.hasInlinePrimaryArtifact && !extraction.externalArtifactOnly) {
          evStatus = 'VERIFIED';
          suppDocStatus = 'VERIFIED';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'ARTIFACT_VERIFIED';
          humanVerificationStatus = 'VERIFIED';
          aiVerificationStatus = 'AI_VERIFIED';
          evidenceStrength = 5;
          scoreContribution = Math.round(item.scoring_weight / checkpoints.length);
          claimText = `Verified institutional documentary record and response for ${cp.name} on Page ${assignedPage}.`;
          verificationNotes = `Metric definition (${item.metric_id}), institutional response, and primary supporting record verified on Page ${assignedPage}.`;
        } else {
          // Authentic SSR QIF response found with external "View Document" placeholder (supporting annexure not attached in this PDF)
          evStatus = 'PARTIALLY_VERIFIED';
          suppDocStatus = 'PARTIAL';
          claimStatus = 'FOUND';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_SSR_CLAIM_EXTERNAL_DOC_PENDING';
          evidenceStrength = 3;
          scoreContribution = Math.round((item.scoring_weight / checkpoints.length) * 0.5);
          const statsPreview = extraction.extractedNumbers.length > 0 ? ` (reported figures: ${extraction.extractedNumbers.slice(0, 3).join(', ')})` : '';
          claimText = `SSR QIF institutional response documented on Page ${assignedPage}${statsPreview}; referenced external supporting artifact not uploaded in this file.`;
          verificationNotes = `QIF response extracted and semantically aligned on Page ${assignedPage}, but referenced external supporting documents ('View Document') are not included in the uploaded SSR PDF.`;
        }
      } else {
        verificationNotes = `Not found in the uploaded document for Metric ${item.metric_id} (${item.title}).`;
        claimText = 'Not found in the uploaded document.';
      }

      const confResult = computeMetricConfidence({
        found: Boolean(extraction),
        isDemo,
        semanticMismatch,
        manualConfirmed,
        isEmptyQuestionOnly: Boolean(extraction?.isEmptyQuestionOnly),
        isZeroReported: Boolean(extraction?.isZeroReported),
        semanticRatio,
        keywordRatio,
        hasHeaderMatch: Boolean(extraction?.hasHeaderMatch),
        hasSubstantiveResponse: Boolean(extraction?.hasSubstantiveResponse),
        hasQuantitativeOrDatedProof: Boolean(extraction && (extraction.extractedNumbers.length > 0 || extraction.hasInlinePrimaryArtifact)),
        citationVerified: citationValid,
        externalArtifactOnly,
        hasPrimaryArtifact: Boolean(extraction?.hasInlinePrimaryArtifact),
        hasConflict: evStatus === 'CONFLICTING',
        pageOcrConfidence: extraction ? extraction.page.ocrConfidence : 0
      });

      citationAuditTrail.push({
        metric_id: item.metric_id,
        cited_page: assignedPage || 0,
        matched_text: bestSnippet.slice(0, 120),
        verified: citationValid && !semanticMismatch,
        criterion_validated: !semanticMismatch
      });

      evidenceMatrix.push({
        evidence_id: `EV-${docRecord.id}-${item.metric_id}-${cp.checkpoint_id}-${assignedPage || 'NF'}`,
        criterion: item.criterion || (item.sub_criterion.startsWith('2.') ? '2' : '1'),
        sub_criterion: item.sub_criterion,
        metric_id: item.metric_id,
        metric_name: `${item.title} — ${cp.name}`,
        checkpoint_id: cp.checkpoint_id,
        checkpoint_name: cp.name,
        requirement_description: cp.expected_artifact,
        required_evidence_type: cp.expected_artifact,
        claim: claimText,
        source_document: analysis.filename,
        source_page: assignedPage,
        evidence_snippet: bestSnippet,
        evidence_type: item.evidence_type,
        evidence_status: evStatus,
        evidence_strength: evidenceStrength,
        claim_status: claimStatus,
        supporting_doc_status: suppDocStatus,
        claim_vs_artifact_status: claimVsArtifactStatus,
        human_verification_status: humanVerificationStatus,
        confidence: aiVerificationStatus === 'AI_INJECTION_FLAGGED' ? 0 : confResult.confidence,
        is_demo_synthetic: isDemo,
        citation_validated: citationValid,
        verification_notes: verificationNotes,
        score_contribution: scoreContribution,
        ai_verification_status: aiVerificationStatus,
        semantic_mismatch: semanticMismatch,
        manual_confirmed: manualConfirmed,
        metric_question: extraction?.metricQuestion || item.requirement_description,
        institutional_response: extraction?.institutionalResponse || '',
        extracted_numbers: extraction?.extractedNumbers || [],
        external_artifact_only: externalArtifactOnly,
        confidence_breakdown: confResult.breakdown
      });
    }
  }

  return {
    cPages,
    evaluatedSubCriteria,
    manualProfile,
    scopedKnowledgeBase,
    evidenceMatrix,
    citationAuditTrail,
    agentTrace: ['scope_and_extract_agent']
  };
}

function conflictAuditAgentNode(state: PipelineGraphState) {
  const { analysis, docRecord, evidenceMatrix } = state;

  // -------------------------------------------------------------
  // AGENT 6 (PRE-GATE): CROSS-PAGE CONTRADICTION & ENTITY AUDIT
  // Runs BEFORE Hard Verification Gate so conflicting metrics are flagged inside Rule 11!
  // -------------------------------------------------------------
  const pageTextsMap: Record<string, string> = {};
  for (const p of analysis.pages) {
    pageTextsMap[String(p.pageNumber)] = p.text;
  }

  const verifiedConflicts: DocumentConflict[] = [];
  const crossPageConflicts = detectCrossPageContradictions(analysis.pages, analysis.filename, db.conflicts.length);
  for (const c of crossPageConflicts) {
    verifiedConflicts.push({
      ...c,
      id: db.nextId('conflict'),
      source_document_id: docRecord.id,
      owner_id: docRecord.user_id,
      department: docRecord.department
    });
  }

  const crossConflictMetrics = Array.from(new Set(verifiedConflicts.map(c => c.metric_id)));
  const crossConflictSet = new Set(crossConflictMetrics);
  const updatedMatrix = evidenceMatrix.map(ev => {
    if (crossConflictSet.has(ev.metric_id) && ev.evidence_status !== 'EVIDENCE_NOT_FOUND') {
      return {
        ...ev,
        evidence_status: 'CONFLICTING' as EvidenceStatus,
        verification_notes: `${ev.verification_notes} | Cross-page numerical/entity conflict detected for metric ${ev.metric_id}.`
      };
    }
    return ev;
  });

  return {
    pageTextsMap,
    verifiedConflicts,
    crossConflictMetrics,
    evidenceMatrix: updatedMatrix,
    agentTrace: ['conflict_audit_agent']
  };
}

function verificationGateAgentNode(state: PipelineGraphState) {
  const { analysis, docRecord, isDemo, totalPages, pageTextsMap, evidenceMatrix, crossConflictMetrics } = state;
  const crossConflictSet = new Set(crossConflictMetrics);

  // -------------------------------------------------------------
  // CANONICAL EVIDENCE REGISTRY & 12-RULE HARD VERIFICATION GATE
  // -------------------------------------------------------------
  const evidenceRegistry = buildRegistryFromPipeline(
    evidenceMatrix.map(ev => ({
      ...ev,
      conflict_detected: ev.evidence_status === 'CONFLICTING' || crossConflictSet.has(ev.metric_id),
      semantic_mismatch: Boolean(ev.semantic_mismatch),
      manual_confirmed: ev.manual_confirmed !== false,
      external_artifact_only: Boolean(ev.external_artifact_only)
    })),
    isDemo,
    docRecord.id,
    analysis.filename,
    totalPages,
    pageTextsMap
  );

  const quoteFailures = evidenceRegistry.filter(r =>
    r.verification_notes?.includes('could not be verified verbatim')
  );

  return {
    evidenceRegistry,
    quoteFailedCount: quoteFailures.length,
    agentTrace: ['verification_gate_agent']
  };
}

function quoteRepairAgentNode(state: PipelineGraphState) {
  const { evidenceRegistry, evidenceMatrix, pageTextsMap, retryCount } = state;
  const quoteFailures = new Set(
    evidenceRegistry
      .filter(r => r.verification_notes?.includes('could not be verified verbatim'))
      .map(r => r.evidence_id)
  );

  // Controlled retry: re-slice snippet verbatim from cited page text (no hallucination)
  const repairedMatrix = evidenceMatrix.map(targetEv => {
    if (!quoteFailures.has(targetEv.evidence_id)) return targetEv;
    if (targetEv.source_page && pageTextsMap[String(targetEv.source_page)]) {
      const rawPage = pageTextsMap[String(targetEv.source_page)];
      const normPage = rawPage.replace(/\s+/g, ' ').trim();
      const metricPos = normPage.indexOf(targetEv.metric_id);
      const resliced = metricPos >= 0
        ? normPage.slice(metricPos, Math.min(normPage.length, metricPos + 220))
        : normPage.slice(0, Math.min(normPage.length, 220));
      return {
        ...targetEv,
        evidence_snippet: resliced
      };
    }
    return targetEv;
  });

  return {
    evidenceMatrix: repairedMatrix,
    retryCount: retryCount + 1,
    agentTrace: ['quote_repair_agent']
  };
}

function gapRecScoringAgentNode(state: PipelineGraphState) {
  const {
    analysis,
    targetSubCriterion,
    docRecord,
    isDemo,
    totalPages,
    scopedKnowledgeBase,
    evidenceMatrix,
    evidenceRegistry,
    verifiedConflicts,
    crossConflictMetrics
  } = state;

  const crossConflictSet = new Set(crossConflictMetrics);

  // Synchronize evidenceMatrix with deterministic gate evaluation results
  const syncedMatrix = evidenceMatrix.map(ev => ({ ...ev }));
  evidenceRegistry.forEach((regItem, idx) => {
    const ev = syncedMatrix[idx];
    if (ev) {
      ev.evidence_status = regItem.backend_verified_status as EvidenceStatus;
      ev.evidence_strength = regItem.evidence_strength;
      ev.human_verification_status = regItem.human_verification_required
        ? 'HUMAN_VERIFICATION_REQUIRED'
        : (regItem.backend_verified_status === 'VERIFIED' ? 'VERIFIED' : 'NOT_VERIFIED');
      ev.claim_vs_artifact_status = regItem.backend_verified_status === 'VERIFIED'
        ? 'ARTIFACT_VERIFIED'
        : (regItem.artifact_found ? 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' : 'EVIDENCE_NOT_FOUND');
      ev.verification_notes = regItem.verification_notes || ev.verification_notes;
      if (regItem.backend_verified_status === 'VERIFIED') {
        const kb = scopedKnowledgeBase.find(k => k.metric_id === ev.metric_id) || ALL_CRITERIA_KNOWLEDGE_BASE.find(k => k.metric_id === ev.metric_id);
        ev.score_contribution = kb?.scoring_weight || 10;
      } else if (regItem.backend_verified_status === 'PARTIALLY_VERIFIED') {
        const kb = scopedKnowledgeBase.find(k => k.metric_id === ev.metric_id) || ALL_CRITERIA_KNOWLEDGE_BASE.find(k => k.metric_id === ev.metric_id);
        ev.score_contribution = Math.round((kb?.scoring_weight || 10) * 0.5);
      } else {
        ev.score_contribution = 0;
      }
    }
  });

  // Record negative-indicator conflicts not already captured by cross-page conflict audit
  const updatedConflicts = [...verifiedConflicts];
  const conflictingEvidence = syncedMatrix.filter(e => e.evidence_status === 'CONFLICTING' && !crossConflictSet.has(e.metric_id));
  if (conflictingEvidence.length > 0) {
    conflictingEvidence.forEach((ce) => {
      updatedConflicts.push({
        id: db.nextId('conflict'),
        source_document_id: docRecord.id,
        owner_id: docRecord.user_id,
        department: docRecord.department,
        sub_criterion: ce.sub_criterion,
        metric_id: ce.metric_id,
        conflict_title: `Evidentiary Contradiction in Metric ${ce.metric_id}`,
        description: ce.verification_notes,
        conflicting_documents: `${analysis.filename} (Page ${ce.source_page}) vs NAAC Criterion ${ce.criterion} Guidelines`,
        discrepancy_details: `Document asserts negative indicator ('${ce.evidence_snippet.slice(0, 60)}') contrasting with statutory NAAC requirements.`,
        status: 'Open',
        severity: 'High',
        created_at: new Date().toISOString()
      });
    });
  }

  const conflictStatusMessage = updatedConflicts.length > 0
    ? `${updatedConflicts.length} VERIFIED CONFLICT(S) / CROSS-PAGE DISCREPANCY DETECTED`
    : `Cross-page numerical & entity audit: Checked student intake counts, course counts, academic years, and affiliating entities across all ${totalPages} pages. Zero contradictions detected.`;

  // -------------------------------------------------------------
  // AGENT 7: DEDUPLICATED GAP ANALYSIS AGENT
  // -------------------------------------------------------------
  const generatedGaps: GapItem[] = [];
  const seenGapFingerprints = new Set<string>();

  syncedMatrix.forEach((ev) => {
    if (ev.evidence_status !== 'VERIFIED') {
      const kbItem = scopedKnowledgeBase.find(k => k.metric_id === ev.metric_id) || ALL_CRITERIA_KNOWLEDGE_BASE.find(k => k.metric_id === ev.metric_id);
      const fingerprint = `${ev.sub_criterion}-${ev.metric_id}`;

      if (!seenGapFingerprints.has(fingerprint)) {
        seenGapFingerprints.add(fingerprint);

        let sev: GapSeverity;
        if (isDemo) {
          sev = 'DEMONSTRATION-ONLY EVIDENCE GAP';
        } else if (ev.semantic_mismatch || !ev.manual_confirmed || ev.evidence_status === 'CONFLICTING') {
          sev = 'Critical';
        } else if (ev.evidence_status === 'EVIDENCE_NOT_FOUND' || ev.supporting_doc_status === 'MISSING') {
          sev = 'High';
        } else if (ev.evidence_status === 'PARTIALLY_VERIFIED' || ev.supporting_doc_status === 'PARTIAL') {
          sev = 'Medium';
        } else {
          sev = 'Low';
        }

        const missingArtifact = kbItem?.what_is_missing_default || kbItem?.expected_evidence || 'Official supporting artifact';
        const whyFlagged = isDemo
          ? `Document is classified as DEMONSTRATION_ONLY. No authentic evidence verified for Metric ${ev.metric_id}.`
          : (ev.semantic_mismatch
              ? `Semantic mismatch detected on Page ${ev.source_page}: text does not align with Metric ${ev.metric_id} (${kbItem?.title}).`
              : (!ev.manual_confirmed
                  ? `NAAC manual version unresolved/ambiguous; human confirmation required for Metric ${ev.metric_id}.`
                  : (ev.evidence_status === 'EVIDENCE_NOT_FOUND'
                      ? `No supporting text or response found in uploaded document for Metric ${ev.metric_id}.`
                      : (ev.external_artifact_only
                          ? `SSR QIF response extracted on Page ${ev.source_page}, but referenced external 'View Document' file (${missingArtifact}) is not attached in this PDF.`
                          : `Partial/incomplete documentation on Page ${ev.source_page}; requires verification against '${missingArtifact}'.`))));

        const ocrApplied = analysis.processingDecision === 'SCANNED_IMAGE' || analysis.ocrPagesCount > 0;
        const relatedConf = updatedConflicts.find(c => c.metric_id === ev.metric_id);
        const dynamicRecommendedAction = buildConciseMetricRecommendation({
          metricId: ev.metric_id,
          metricType: kbItem?.metric_type,
          title: kbItem?.title || ev.metric_name,
          expectedEvidence: missingArtifact,
          status: isDemo ? 'DEMONSTRATION_ONLY' : ev.evidence_status,
          pageNumber: ev.source_page,
          extractedNumbers: ev.extracted_numbers,
          conflictDescription: relatedConf?.discrepancy_details || ev.verification_notes,
          semanticMismatch: ev.semantic_mismatch,
          manualUnconfirmed: ev.manual_confirmed === false,
          externalArtifactOnly: ev.external_artifact_only,
          isZeroReported: ev.ai_verification_status === 'AI_ZERO_REPORTED',
          isQuestionOnly: ev.ai_verification_status === 'AI_QUESTION_ONLY_NO_RESPONSE',
          ocrApplied
        });

        generatedGaps.push({
          id: db.nextId('gap'),
          sub_criterion: ev.sub_criterion,
          metric_id: ev.metric_id,
          title: `${kbItem?.title || ev.metric_name} (${ev.metric_id})`,
          description: kbItem?.gap_conditions || 'Supporting artifact requires compilation and verification.',
          severity: sev,
          status: 'Open',
          missing_evidence: missingArtifact,
          recommended_action: dynamicRecommendedAction,
          evidence_status: isDemo ? 'DEMONSTRATION_ONLY' : ev.evidence_status,
          claim_status: ev.claim_status,
          supporting_doc_status: ev.supporting_doc_status,
          why_flagged_reason: whyFlagged,
          priority_reason: `Addresses compliance requirement for NAAC Sub-criterion ${ev.sub_criterion} Metric ${ev.metric_id}.`,
          source_document_id: docRecord.id,
          owner_id: docRecord.user_id,
          department: docRecord.department,
          source_page_numbers: ev.source_page && ev.source_page > 0 ? `Page ${ev.source_page}` : 'Not Identified',
          created_at: new Date().toISOString(),
          deduplication_fingerprint: fingerprint,
          why_it_matters: kbItem?.why_it_matters_default || 'Required for peer audit evidence validation.',
          how_to_verify: kbItem?.how_to_verify_default || 'Verify authenticity, approval authority, dates, and metric linkage.',
          documents_to_produce: missingArtifact
        });
      }
    }
  });

  // -------------------------------------------------------------
  // AGENT 8: ACTIONABLE RECOMMENDATION & ATR AGENT (ANSWERS 6 QUESTIONS + 9 CANONICAL FIELDS)
  // -------------------------------------------------------------
  const generatedRecommendations: RecommendationItem[] = [];
  const seenRecFingerprints = new Set<string>();

  scopedKnowledgeBase.forEach((kbItem) => {
    const recFingerprint = `REC-${kbItem.sub_criterion}-${kbItem.metric_id}`;
    if (seenRecFingerprints.has(recFingerprint)) return;
    seenRecFingerprints.add(recFingerprint);

    const ev = syncedMatrix.find(e => e.metric_id === kbItem.metric_id);
    const gap = generatedGaps.find(g => g.metric_id === kbItem.metric_id);
    const isVerified = ev?.evidence_status === 'VERIFIED';
    const citedPages = ev?.source_page && ev.source_page > 0 ? `Page ${ev.source_page}` : 'Source Page: Not Identified';

    const pageObj = ev?.source_page ? analysis.pages.find(p => p.pageNumber === ev.source_page) : null;
    const pageText = pageObj ? pageObj.text : '';
    const insights = extractMetricDocumentInsights(kbItem.metric_id, pageText, ev?.evidence_snippet || '');

    let title = '';
    let recText = '';
    let prio: 'Critical' | 'High' | 'Medium' | 'Low' | 'DEMONSTRATION_ONLY' = 'Medium';
    let role = 'HOD / Curriculum Committee';
    let timeframe = 'Immediate (15 Days)';
    let observedFinding = '';
    let evidenceGap = '';
    let recommendedAction = '';
    let targetEvidence = kbItem.expected_evidence;
    let verificationStep = kbItem.how_to_verify_default;

    const ocrApplied = analysis.processingDecision === 'SCANNED_IMAGE' || analysis.ocrPagesCount > 0;
    const relatedConf = updatedConflicts.find(c => c.metric_id === kbItem.metric_id);
    const effectiveStatus = isDemo ? 'DEMONSTRATION_ONLY' : (ev?.evidence_status || 'EVIDENCE_NOT_FOUND');
    const concRec = buildConciseMetricRecommendation({
      metricId: kbItem.metric_id,
      metricType: kbItem.metric_type,
      title: kbItem.title,
      expectedEvidence: gap?.missing_evidence || kbItem.what_is_missing_default || kbItem.expected_evidence,
      status: effectiveStatus,
      pageNumber: ev?.source_page,
      extractedNumbers: ev?.extracted_numbers,
      conflictDescription: relatedConf?.discrepancy_details || ev?.verification_notes,
      semanticMismatch: ev?.semantic_mismatch,
      manualUnconfirmed: ev?.manual_confirmed === false,
      externalArtifactOnly: ev?.external_artifact_only,
      isZeroReported: ev?.ai_verification_status === 'AI_ZERO_REPORTED',
      isQuestionOnly: ev?.ai_verification_status === 'AI_QUESTION_ONLY_NO_RESPONSE',
      ocrApplied
    });

    if (isDemo) {
      prio = 'DEMONSTRATION_ONLY';
      role = 'IQAC / Academic Administration';
      timeframe = 'Prior to SSR Submission';
      title = `Replace Demonstration Data — Metric ${kbItem.metric_id}: ${kbItem.title}`;
      observedFinding = `The uploaded document contains synthetic/sample content. No authentic institutional evidence for Metric ${kbItem.metric_id} is verified.`;
      evidenceGap = 'Demonstration content cannot establish NAAC accreditation readiness.';
      recommendedAction = concRec;
      recText = concRec;
    } else if (gap) {
      prio = gap.severity === 'Critical' ? 'Critical' : (gap.severity === 'High' ? 'High' : 'Medium');
      role = kbItem.metric_id.startsWith('1.4') ? 'Principal / IQAC Coordinator' : (kbItem.metric_id.startsWith('1.1') ? 'Academic Council / HODs' : 'HOD / Department Coordinator');
      timeframe = prio === 'Critical' ? 'Immediate (7 Days)' : (prio === 'High' ? 'Immediate (15 Days)' : 'Mid-Term (45 Days)');
      title = `Action Plan — Metric ${kbItem.metric_id}: ${kbItem.title}`;
      observedFinding = gap.why_flagged_reason || `Review required for Metric ${kbItem.metric_id} (${citedPages}).`;
      evidenceGap = gap.description || `Supporting records required for ${kbItem.expected_evidence}.`;
      recommendedAction = concRec;
      recText = concRec;
      targetEvidence = gap.missing_evidence || kbItem.expected_evidence;
    } else if (isVerified) {
      prio = kbItem.mandatory ? 'High' : 'Medium';
      timeframe = 'Continuous Governance (Prior to Peer Visit)';
      const instName = analysis.institutionName || 'the institution';
      role = kbItem.metric_id.startsWith('1.4')
        ? 'Principal & IQAC Coordinator'
        : (kbItem.metric_id.startsWith('1.1')
            ? 'Principal / IQAC Coordinator & Academic Council'
            : 'Curriculum Committee & Department HODs');
      title = `Maintain Verified Archive — Metric ${kbItem.metric_id}: ${kbItem.title}`;
      observedFinding = `Verified record located on ${citedPages} for ${instName}.`;
      recommendedAction = concRec;
      recText = concRec;
    } else {
      title = `Review Evidence — Metric ${kbItem.metric_id}: ${kbItem.title}`;
      observedFinding = `Checked uploaded material for Metric ${kbItem.metric_id}.`;
      evidenceGap = `Supporting records required: ${kbItem.expected_evidence}.`;
      recommendedAction = concRec;
      recText = concRec;
    }

    const isCrit2 = kbItem.sub_criterion.startsWith('2.');
    const catLabel = isCrit2
      ? `Criterion 2 — Sub-criterion ${kbItem.sub_criterion}`
      : `Criterion 1 — ${kbItem.sub_criterion === '1.1' ? 'Curricular Planning' : (kbItem.sub_criterion === '1.2' ? 'Academic Flexibility' : (kbItem.sub_criterion === '1.3' ? 'Curriculum Enrichment' : 'Feedback Governance'))}`;

    const totalCpCount = Math.max(1, syncedMatrix.length);
    const metricCpCount = Math.max(1, syncedMatrix.filter(e => e.metric_id === kbItem.metric_id).length);
    const isPartialEv = ev?.evidence_status === 'PARTIALLY_VERIFIED';
    const estimatedScoreGain = isVerified
      ? 0
      : Math.round(((isPartialEv ? 0.5 : 1.0) * metricCpCount * (35 / totalCpCount)) * 100) / 100;
    const xaiPriorityReason = estimatedScoreGain > 0
      ? `Essential compliance checkpoint for Sub-criterion ${kbItem.sub_criterion} (Shapley counterfactual: +${estimatedScoreGain.toFixed(2)} pts Readiness gain via Completeness C upon verification).`
      : `Verified compliance checkpoint maintaining Sub-criterion ${kbItem.sub_criterion} readiness under Audit Governance.`;

    generatedRecommendations.push({
      id: db.nextId('rec'),
      sub_criterion: kbItem.sub_criterion,
      metric_id: kbItem.metric_id,
      category: catLabel,
      title,
      recommendation_text: recText,
      priority: prio,
      evidence_status: isDemo ? 'DEMONSTRATION_ONLY' : (ev?.evidence_status || 'NOT_VERIFIED'),
      claim_status: ev?.claim_status || 'NOT_FOUND',
      supporting_doc_status: ev?.supporting_doc_status || 'MISSING',
      required_document: targetEvidence,
      responsible_role: role,
      timeframe,
      why_flagged_reason: observedFinding,
      priority_reason: xaiPriorityReason,
      source_document_id: docRecord.id,
      owner_id: docRecord.user_id,
      department: docRecord.department,
      source_page_numbers: citedPages,
      shap_explanation_json: {
        impact_weight: prio === 'Critical' ? 0.35 : prio === 'High' ? 0.25 : 0.15,
        metric_scope: kbItem.metric_id,
        shap_factor: isVerified ? 'Maintains Completeness (C)' : 'Completeness (C) Recovery',
        estimated_score_gain_pts: estimatedScoreGain
      },
      action_items: [
        `1. WHAT: ${targetEvidence}`,
        `2. WHY: ${kbItem.why_it_matters_default}`,
        `3. ACTION: ${recommendedAction}`,
        `4. ARTIFACT: ${targetEvidence}`,
        `5. VERIFICATION: ${verificationStep}`,
        `6. METRIC: NAAC Criterion ${isCrit2 ? '2' : '1'} (Metric ${kbItem.metric_id})`
      ],
      created_at: new Date().toISOString(),
      deduplication_fingerprint: recFingerprint,
      what_is_missing: targetEvidence,
      why_it_matters: kbItem.why_it_matters_default,
      what_institution_should_do: recommendedAction,
      expected_document: targetEvidence,
      how_to_verify: verificationStep,
      supported_metric: `Metric ${kbItem.metric_id}`,
      verification_requirement: verificationStep,
      observed_finding: observedFinding,
      evidence_gap: evidenceGap,
      recommended_action: recommendedAction,
      target_evidence: targetEvidence,
      verification_step: verificationStep
    });
  });

  // Synchronize Evidence Registry, Gaps, Recommendations, and Conflicts strictly scoped to docRecord.id + owner_id
  db.evidence = db.evidence.filter(e => e.document_id !== docRecord.id);
  evidenceRegistry.forEach((regItem, idx) => {
    const srcEv = syncedMatrix[idx];
    db.evidence.push({
      id: db.nextId('ev'),
      document_id: docRecord.id,
      owner_id: docRecord.user_id,
      department: docRecord.department,
      sub_criterion: regItem.sub_criterion || targetSubCriterion || '1.1',
      metric_id: regItem.metric_id,
      checkpoint_id: regItem.checkpoint_id,
      checkpoint_name: regItem.checkpoint_name,
      ai_verification_status: regItem.ai_verification_status,
      evidence_text: regItem.extracted_text,
      page_number: regItem.page_number ?? null,
      confidence: regItem.confidence,
      relevance_status: regItem.backend_verified_status === 'VERIFIED' ? 'Relevant' : 'Unverified',
      evidence_status: regItem.backend_verified_status,
      claim_status: regItem.claim_text && regItem.claim_text !== 'Not found in the uploaded document.' ? 'FOUND' : 'NOT_FOUND',
      supporting_doc_status: regItem.backend_verified_status === 'VERIFIED'
        ? 'VERIFIED'
        : (regItem.provenance_type === 'SECONDARY_REFERENCE' || regItem.artifact_found ? 'PARTIAL' : 'NOT_VERIFIED'),
      source_filename: analysis.filename,
      verification_notes: regItem.verification_notes,
      evidence_strength: regItem.evidence_strength,
      human_verification_status: regItem.human_verification_required ? 'HUMAN_VERIFICATION_REQUIRED' : (regItem.backend_verified_status === 'VERIFIED' ? 'VERIFIED' : 'NOT_VERIFIED'),
      claim_vs_artifact_status: regItem.backend_verified_status === 'VERIFIED' ? 'ARTIFACT_VERIFIED' : (regItem.artifact_found ? 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' : 'EVIDENCE_NOT_FOUND'),
      semantic_mismatch: Boolean(srcEv?.semantic_mismatch),
      manual_confirmed: srcEv?.manual_confirmed !== false,
      external_artifact_only: Boolean(srcEv?.external_artifact_only),
      metric_question: srcEv?.metric_question || '',
      institutional_response: srcEv?.institutional_response || '',
      extracted_numbers: srcEv?.extracted_numbers || []
    });
  });

  db.gaps = db.gaps.filter(g => g.source_document_id !== docRecord.id);
  db.gaps.push(...generatedGaps);

  db.recommendations = db.recommendations.filter(r => r.source_document_id !== docRecord.id);
  db.recommendations.push(...generatedRecommendations);

  // Scoped conflict replacement by source_document_id (NEVER wipes another user's doc with same filename!)
  db.conflicts = db.conflicts.filter(c => c.source_document_id !== docRecord.id);
  db.conflicts.push(...updatedConflicts);
  docRecord.conflicts_count = updatedConflicts.length;

  // Store extracted page text for citation/report grounding & build per-document isolated FAISS index
  db.docPages.set(docRecord.id, analysis.pages.map(p => ({ pageNumber: p.pageNumber, text: p.text })));
  const faissChunks = indexDocumentInFaiss(docRecord, analysis.pages);
  if (faissChunks > 0) {
    docRecord.chunk_count = faissChunks;
  }

  // -------------------------------------------------------------
  // AGENT 9: DETERMINISTIC SCORING & EXACT 32-SUBSET SHAPLEY (XAI)
  // -------------------------------------------------------------
  const totalCheckpoints = syncedMatrix.length;
  const verifiedCount = syncedMatrix.filter(e => e.evidence_status === 'VERIFIED').length;
  const partialCount = syncedMatrix.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length;
  const missingCount = syncedMatrix.filter(e => e.evidence_status === 'EVIDENCE_NOT_FOUND' || e.evidence_status === 'NOT_VERIFIED' || (e.evidence_status as any) === 'DEMONSTRATION_ONLY').length;
  const conflictingCount = syncedMatrix.filter(e => e.evidence_status === 'CONFLICTING').length;
  const unverifiedDocCount = syncedMatrix.filter(e => e.evidence_status !== 'VERIFIED').length;

  // Distinct metric-level aggregation (separate from checkpoint counts)
  const metricGroups = new Map<string, GroundedEvidence[]>();
  for (const e of syncedMatrix) {
    if (!metricGroups.has(e.metric_id)) metricGroups.set(e.metric_id, []);
    metricGroups.get(e.metric_id)!.push(e);
  }
  let verifiedMetrics = 0;
  let partialMetrics = 0;
  let missingMetrics = 0;
  let conflictingMetrics = 0;
  let flaggedMetrics = 0;
  for (const rows of metricGroups.values()) {
    if (rows.some(r => r.semantic_mismatch || r.manual_confirmed === false)) flaggedMetrics++;
    else if (rows.some(r => r.evidence_status === 'CONFLICTING')) conflictingMetrics++;
    else if (rows.every(r => r.evidence_status === 'VERIFIED')) verifiedMetrics++;
    else if (rows.some(r => r.evidence_status === 'VERIFIED' || r.evidence_status === 'PARTIALLY_VERIFIED')) partialMetrics++;
    else missingMetrics++;
  }
  const totalMetrics = metricGroups.size;

  const completenessScore = totalCheckpoints === 0
    ? 0
    : Math.min(100, Math.round(((verifiedCount * 1.0 + partialCount * 0.5) / totalCheckpoints) * 100));

  const foundEvidences = syncedMatrix.filter(e =>
    (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING') &&
    !e.semantic_mismatch &&
    e.confidence !== null
  );
  const relevanceScore = foundEvidences.length === 0
    ? 0
    : Math.round(foundEvidences.reduce((acc, e) => acc + (e.confidence || 0), 0) / foundEvidences.length);

  const validVersionMatch = !docRecord.analysis_version || !docRecord.approved_analysis_version || docRecord.approved_analysis_version === docRecord.analysis_version;
  const effectiveHod = Boolean(docRecord.hod_validated && validVersionMatch);
  const effectivePrincipal = Boolean(docRecord.principal_validated && validVersionMatch);
  const humanGovernanceScore = Math.min(100, Math.max(0, (effectiveHod ? 50 : 0) + (effectivePrincipal ? 50 : 0)));
  const docQualityScore = Math.max(0, Math.min(100, Number(analysis.textQualityScore || 0)));

  const scoreBreakdown = calculateDeterministicScore({
    completeness: completenessScore,
    relevance: relevanceScore,
    human_validation_score: humanGovernanceScore,
    text_quality_score: docQualityScore,
    conflicts_count: updatedConflicts.length,
    evidence_verified_count: verifiedCount,
    evidence_partial_count: partialCount,
    evidence_total_count: totalCheckpoints,
    text_pages_count: analysis.textPagesCount,
    ocr_pages_count: analysis.ocrPagesCount
  });

  const exactShapley = computeExactShapley({
    completeness: scoreBreakdown.completeness,
    relevance: scoreBreakdown.relevance,
    humanValidation: scoreBreakdown.humanValidation,
    docQuality: scoreBreakdown.docQuality,
    consistency: scoreBreakdown.consistency
  }, 50.0, targetSubCriterion || 'Criteria 1 & 2');

  const shapFeatures = exactShapley.feature_contributions.map((f: any) => ({
    feature: f.feature,
    weight: f.weight,
    contribution: f.shap_value,
    direction: f.shap_value >= 0 ? ('positive' as const) : ('negative' as const),
    description: f.description
  }));

  return {
    evidenceMatrix: syncedMatrix,
    verifiedConflicts: updatedConflicts,
    conflictStatusMessage,
    generatedGaps,
    generatedRecommendations,
    completenessScore,
    relevanceScore,
    scoreBreakdown,
    exactShapley,
    shapFeatures,
    checkpointMetrics: {
      totalCheckpoints,
      verifiedCount,
      partialCount,
      missingCount,
      conflictingCount,
      unverifiedDocCount,
      verifiedMetrics,
      partialMetrics,
      missingMetrics,
      conflictingMetrics,
      flaggedMetrics,
      totalMetrics
    },
    agentTrace: ['gap_rec_scoring_agent']
  };
}

function qualityGateAndReportAgentNode(state: PipelineGraphState) {
  const {
    analysis,
    targetSubCriterion,
    docRecord,
    isDemo,
    totalPages,
    frameworkVersion,
    manualProfile,
    evaluatedSubCriteria,
    evidenceMatrix,
    evidenceRegistry,
    quoteFailedCount,
    retryCount,
    verifiedConflicts,
    conflictStatusMessage,
    generatedGaps,
    generatedRecommendations,
    completenessScore,
    relevanceScore,
    scoreBreakdown: rawScoreBreakdown,
    exactShapley,
    shapFeatures,
    citationAuditTrail,
    checkpointMetrics
  } = state;

  const scoreBreakdown = rawScoreBreakdown!;
  const {
    totalCheckpoints,
    verifiedCount,
    partialCount,
    missingCount,
    conflictingCount,
    unverifiedDocCount,
    verifiedMetrics,
    partialMetrics,
    missingMetrics,
    conflictingMetrics,
    flaggedMetrics,
    totalMetrics
  } = checkpointMetrics;

  // -------------------------------------------------------------
  // AGENT 10: REPORT GENERATION & DYNAMIC 12-POINT QUALITY GATE VALIDATION
  // -------------------------------------------------------------
  const hasMissing = missingCount > 0;
  const hasUnverifiedClaims = unverifiedDocCount > 0;
  const hasConflicts = verifiedConflicts.length > 0 || conflictingCount > 0;
  const semanticMismatchCount = evidenceMatrix.filter(e => e.semantic_mismatch || e.ai_verification_status === 'AI_SEMANTIC_MISMATCH').length;
  const manualAmbiguousCount = evidenceMatrix.filter(e => e.manual_confirmed === false).length;
  const externalOnlyCount = evidenceMatrix.filter(e => e.external_artifact_only).length;
  const allPagesInBounds = evidenceMatrix.every(e => e.source_page === null || (e.source_page >= 1 && e.source_page <= totalPages));
  const injectionFlagged = evidenceMatrix.some(e => e.ai_verification_status === 'AI_INJECTION_FLAGGED' || PROMPT_INJECTION_RE.test(e.evidence_snippet || ''));
  const shapExactOk = exactShapley.subsets_evaluated === 32 && Math.abs(Number(exactShapley.efficiency_error || 0)) <= 0.05;
  const hasRealHash = Boolean(docRecord.file_hash && docRecord.file_hash.length === 64);

  const qualityGateChecks = [
    {
      checkNumber: 1,
      name: 'Document Provenance & NAAC Manual Version',
      status: isDemo || manualProfile?.requiresManualConfirmation ? ('WARNING' as const) : (analysis.isUnsupported ? ('FAIL' as const) : ('PASS' as const)),
      details: isDemo
        ? `Classified as DEMONSTRATION/SYNTHETIC ('${analysis.filename}'). Cannot yield VERIFIED status.`
        : (manualProfile?.requiresManualConfirmation
            ? `Manual version UNIDENTIFIED/AMBIGUOUS (${manualProfile.manualVersionLabel}). Human confirmation required.`
            : `'${analysis.filename}' mapped to ${manualProfile?.manualVersionLabel || frameworkVersion} (${totalPages} pages).`)
    },
    {
      checkNumber: 2,
      name: 'Page Bounds & Provenance',
      status: allPagesInBounds ? ('PASS' as const) : ('FAIL' as const),
      details: allPagesInBounds
        ? `All cited page numbers fall strictly within physical range 1..${totalPages}.`
        : `One or more cited page numbers exceed document bounds (${totalPages} pages).`
    },
    {
      checkNumber: 3,
      name: 'Scope Boundary Isolation',
      status: analysis.relevantPages.length > 0 ? ('PASS' as const) : ('FAIL' as const),
      details: `${analysis.relevantPages.length} Criteria 1 & 2 pages evaluated; ${analysis.ignoredPages.length} non-QIF/out-of-scope pages excluded.`
    },
    {
      checkNumber: 4,
      name: 'Prompt-Injection Guard',
      status: injectionFlagged ? ('FAIL' as const) : ('PASS' as const),
      details: injectionFlagged
        ? 'Potential prompt-injection text detected inside uploaded document and quarantined from verified evidence.'
        : 'No embedded prompt-injection directives detected in extracted evidence.'
    },
    {
      checkNumber: 5,
      name: 'Verbatim Quote-on-Page & Response Extraction',
      status: quoteFailedCount > 0 ? ('WARNING' as const) : ('PASS' as const),
      details: quoteFailedCount > 0
        ? `${quoteFailedCount} extracted quote(s) failed verbatim page match after ${retryCount} controlled retr(ies).`
        : `All ${evidenceMatrix.filter(e => e.source_page !== null).length} cited passages matched source page text verbatim (retries: ${retryCount}).`
    },
    {
      checkNumber: 6,
      name: 'Evidence Availability',
      status: verifiedCount === 0 && partialCount === 0 ? ('FAIL' as const) : (hasMissing || externalOnlyCount > 0 ? ('WARNING' as const) : ('PASS' as const)),
      details: `Metrics (${totalMetrics}): ${verifiedMetrics} Verified, ${partialMetrics} Partial, ${missingMetrics + conflictingMetrics + flaggedMetrics} Missing/Conflict/Flagged. Checkpoints: ${verifiedCount}/${totalCheckpoints} verified.`
    },
    {
      checkNumber: 7,
      name: 'Semantic Mapping & Evidence Sufficiency',
      status: semanticMismatchCount > 0 || (verifiedCount === 0 && partialCount === 0)
        ? ('FAIL' as const)
        : (manualAmbiguousCount > 0 || verifiedCount < totalCheckpoints ? ('WARNING' as const) : ('PASS' as const)),
      details: semanticMismatchCount > 0
        ? `FAILED: ${semanticMismatchCount} checkpoint(s) flagged for metric-to-evidence semantic mismatch.`
        : (manualAmbiguousCount > 0
            ? `WARNING: ${manualAmbiguousCount} checkpoint(s) require NAAC manual version confirmation.`
            : `${verifiedCount}/${totalCheckpoints} fully verified, ${partialCount} partial SSR responses awaiting primary artifacts.`)
    },
    {
      checkNumber: 8,
      name: 'Claim-vs-Artifact Verification',
      status: externalOnlyCount > 0 || hasUnverifiedClaims ? ('WARNING' as const) : ('PASS' as const),
      details: externalOnlyCount > 0
        ? `${externalOnlyCount} metric(s) cite external 'View Document' links not included in the PDF and cannot be marked Artifact Verified.`
        : (hasUnverifiedClaims
            ? `${unverifiedDocCount} checkpoint(s) require supporting documentary artifact or human review.`
            : 'All extracted claims substantiated by verified uploaded artifacts.')
    },
    {
      checkNumber: 9,
      name: 'Consistency, Contradiction & DVV Audit',
      status: hasConflicts ? ('FAIL' as const) : ('PASS' as const),
      details: hasConflicts
        ? `${verifiedConflicts.length} contradiction(s) / significant DVV pre-vs-post deviation(s) detected.`
        : 'Zero contradictions or material DVV discrepancies detected across analyzed pages.'
    },
    {
      checkNumber: 10,
      name: 'Recommendation Grounding',
      status: generatedRecommendations.every(r => Boolean(r.metric_id && r.source_document_id === docRecord.id)) ? ('PASS' as const) : ('FAIL' as const),
      details: `${generatedRecommendations.length} suggested future action(s) strictly grounded to evaluated metrics and document ID ${docRecord.id}.`
    },
    {
      checkNumber: 11,
      name: 'Deterministic Scoring & Exact SHAP',
      status: shapExactOk ? ('PASS' as const) : ('FAIL' as const),
      details: `Project-defined 5-factor formula + exact 32-subset Shapley check: Base(${exactShapley.base_value}) + Σφ = ${exactShapley.predicted_score} (error=${exactShapley.efficiency_error}).`
    },
    {
      checkNumber: 12,
      name: 'Hash Traceability & Non-Overriding Governance',
      status: !hasRealHash ? ('FAIL' as const) : ((docRecord.hod_validated && docRecord.principal_validated) ? ('PASS' as const) : ('WARNING' as const)),
      details: !hasRealHash
        ? 'Missing SHA-256 document integrity digest.'
        : `SHA-256 verified (${docRecord.file_hash?.slice(0, 12)}...). HOD: ${docRecord.hod_validated ? 'Approved' : 'Pending'}, Principal: ${docRecord.principal_validated ? 'Approved' : 'Pending'} (+10 pts/approval; cannot override critical evidence failures).`
    }
  ];

  db.qualityGates.set(docRecord.id, qualityGateChecks);
  const qualityGatePassed = !qualityGateChecks.some(c => c.status === 'FAIL');

  // Determine Final Readiness Recommendation (Governance approvals NEVER override critical failures!)
  let finalRecommendation: FinalReadinessRecommendation = 'NOT READY';
  let finalJustification = '';
  const hasCriticalFailure = semanticMismatchCount > 0 || manualProfile?.requiresManualConfirmation || hasConflicts || injectionFlagged || isDemo;

  if (!hasCriticalFailure && scoreBreakdown.finalScore >= 80 && missingCount === 0 && unverifiedDocCount === 0 && verifiedCount === totalCheckpoints && docRecord.hod_validated && docRecord.principal_validated) {
    finalRecommendation = 'READY';
    finalJustification = 'All evaluated checkpoints are verified with source citations and institutional approvals (internal heuristic estimate; not an official NAAC grade).';
  } else if (!hasCriticalFailure && scoreBreakdown.finalScore >= 65 && (verifiedCount + partialCount * 0.5) >= Math.round(totalCheckpoints * 0.6)) {
    finalRecommendation = 'MOSTLY READY';
    finalJustification = 'Core evidence is verified, with remaining external supporting files or governance approvals pending.';
  } else if (!isDemo && !injectionFlagged && (verifiedCount > 0 || partialCount > 0) && scoreBreakdown.finalScore >= 35) {
    finalRecommendation = 'PARTIALLY READY';
    finalJustification = semanticMismatchCount > 0 || manualProfile?.requiresManualConfirmation || hasConflicts
      ? 'Action required: semantic mismatches, manual confirmation flags, DVV deviations, or external supporting artifacts require resolution before readiness clearance.'
      : 'SSR institutional responses were extracted, but primary supporting artifacts ("View Document" files) or approvals remain pending verification.';
  } else if (verifiedCount === 0 && partialCount === 0) {
    finalRecommendation = 'INSUFFICIENT EVIDENCE';
    finalJustification = 'Uploaded document does not contain enough verifiable documentary evidence to make a reliable readiness determination.';
  } else {
    finalRecommendation = 'NOT READY';
    finalJustification = isDemo
      ? 'Evaluated as a demonstration/dummy report. Demonstration content cannot count as authentic NAAC evidence.'
      : 'Substantial documentary gaps, semantic mismatches, or unresolved conflicts exist.';
  }

  docRecord.final_recommendation_status = finalRecommendation;

  // Do NOT overwrite shared global db.analyses / db.metrics (prevents cross-user leakage!).
  // All API endpoints compute views dynamically strictly from authorized user documents & evidence.
  db.persist();

  // Validate consistency across registry and outputs
  const validationResult = ConsistencyValidator.check(evidenceRegistry, completenessScore, generatedGaps.length);
  if (!validationResult.valid) {
    console.warn('[ConsistencyValidator] Warnings/Errors detected:', validationResult.errors);
  }

  // Build 12-Section Master Report Payload
  const reportSections = {
    executiveSummary: {
      docName: analysis.filename,
      docType: analysis.documentType,
      status: docRecord.status,
      relevance: analysis.relevance,
      pagesAnalyzed: analysis.relevantPages.length,
      ocrRequired: analysis.ocrPagesCount > 0,
      criterion: `Criteria 1 & 2 (${targetSubCriterion || 'All'})`,
      overallScore: scoreBreakdown.finalScore,
      confidence: relevanceScore,
      humanVerificationRequired: unverifiedDocCount > 0
    },
    documentIntelligence: {
      type: analysis.documentType,
      relevance: analysis.relevance,
      decision: analysis.processingDecision,
      recommendedMode: analysis.recommendedProcessingMode,
      totalPages,
      analyzedPages: analysis.relevantPages.length,
      ocrPages: analysis.ocrPagesCount,
      reason: analysis.relevanceReason
    },
    criterionOverview: {
      criterion: 'Criteria 1 & 2 — Curricular Aspects & Teaching-Learning',
      evaluatedSubCriteria,
      evaluatedMetricsCount: totalCheckpoints
    },
    evidenceCoverage: evidenceMatrix.map(e => ({
      metric: e.metric_id,
      metricName: e.metric_name,
      evidence: e.claim,
      status: e.evidence_status,
      strength: e.evidence_strength,
      pages: e.source_page && e.source_page > 0 ? `Page ${e.source_page}` : 'Source Page: Not Identified',
      verification: e.human_verification_status
    })),
    metricAnalysis: evidenceMatrix.map(e => {
      const gap = generatedGaps.find(g => g.metric_id === e.metric_id);
      const rec = generatedRecommendations.find(r => r.metric_id === e.metric_id);
      return {
        metric: e.metric_id,
        metricName: e.metric_name,
        requirement: e.requirement_description,
        evidenceFound: e.evidence_snippet,
        evidencePages: e.source_page && e.source_page > 0 ? `Page ${e.source_page}` : 'Source Page: Not Identified',
        evidenceStrength: e.evidence_strength,
        verificationStatus: e.human_verification_status,
        gap: gap?.description || 'None',
        impact: gap?.priority_reason || 'Neutral',
        recommendation: rec?.recommendation_text || (e.evidence_status === 'VERIFIED' ? 'Maintain certified archive in institutional repository.' : 'Not found in the uploaded document.')
      };
    }),
    verifiedConflicts,
    keyGaps: {
      critical: generatedGaps.filter(g => g.severity === 'Critical'),
      high: generatedGaps.filter(g => g.severity === 'High'),
      medium: generatedGaps.filter(g => g.severity === 'Medium'),
      low: generatedGaps.filter(g => g.severity === 'Low')
    },
    actionTakenRecommendations: generatedRecommendations,
    documentsToCollect: Array.from(new Set(generatedGaps.map(g => g.missing_evidence).filter(Boolean))) as string[],
    evidenceImprovementPlan: generatedGaps.map(g => ({
      currentState: g.why_flagged_reason,
      requiredEvidence: g.missing_evidence,
      action: g.recommended_action,
      verification: g.how_to_verify || 'Governance verification',
      expectedStatus: 'ARTIFACT_VERIFIED'
    })),
    scoreExplainability: {
      overallScore: scoreBreakdown.finalScore,
      exactShapley,
      factors: [
        { name: 'Evidence Completeness', weight: 0.35, score: scoreBreakdown.completeness, weightedScore: Math.round(0.35 * scoreBreakdown.completeness * 10) / 10 },
        { name: 'Semantic Match Relevance', weight: 0.25, score: scoreBreakdown.relevance, weightedScore: Math.round(0.25 * scoreBreakdown.relevance * 10) / 10 },
        { name: 'Human Governance & Artifact Verification', weight: 0.20, score: scoreBreakdown.humanValidation, weightedScore: Math.round(0.20 * scoreBreakdown.humanValidation * 10) / 10 },
        { name: 'Document Text & OCR Quality', weight: 0.10, score: scoreBreakdown.docQuality, weightedScore: Math.round(0.10 * scoreBreakdown.docQuality * 10) / 10 },
        { name: 'Evidentiary Consistency', weight: 0.10, score: scoreBreakdown.consistency, weightedScore: Math.round(0.10 * scoreBreakdown.consistency * 10) / 10 }
      ],
      shapFeatures
    },
    finalRecommendation: {
      status: finalRecommendation,
      justification: finalJustification
    }
  };

  const finalResult: MultiAgentPipelineResult = {
    docId: docRecord.id,
    filename: analysis.filename,
    totalPages,
    isDemoOrSynthetic: isDemo,
    institutionName: analysis.institutionName,
    subCriterionScope: targetSubCriterion || '1.1',
    frameworkVersion: manualProfile?.manualVersionLabel || frameworkVersion,
    documentType: analysis.documentType,
    relevance: analysis.relevance,
    relevanceReason: analysis.relevanceReason,
    processingDecision: analysis.processingDecision,
    recommendedProcessingMode: analysis.recommendedProcessingMode,
    isUnsupported: false,
    relevantPages: analysis.relevantPages,
    ignoredPages: analysis.ignoredPages,
    evaluatedSubCriteria,
    evidenceMatrix,
    evidenceSummary: {
      verified: verifiedCount,
      partiallyVerified: partialCount,
      claimFoundNotVerified: unverifiedDocCount,
      missing: missingCount,
      conflicting: conflictingCount,
      unverified: unverifiedDocCount,
      totalCheckpoints,
      verifiedMetrics,
      partialMetrics,
      missingMetrics,
      conflictingMetrics,
      flaggedMetrics,
      totalMetrics
    },
    manualProfile: manualProfile || undefined,
    verifiedConflicts,
    conflictStatusMessage,
    generatedGaps,
    generatedRecommendations,
    scoreBreakdown,
    shapFeatures,
    finalRecommendation,
    qualityGatePassed,
    langgraphTrace: {
      framework: '@langchain/langgraph (StateGraph)',
      nodesExecuted: [...state.agentTrace, 'quality_gate_and_report_agent'],
      retryLoopsUsed: retryCount
    },
    qualityGateChecks,
    citationAuditTrail,
    reportSections
  };

  return {
    finalResult,
    agentTrace: ['quality_gate_and_report_agent']
  };
}

const pipelineWorkflow = new StateGraph(PipelineGraphAnnotation)
  .addNode('intake_and_ocr_agent', intakeAndOcrAgentNode)
  .addNode('scope_and_extract_agent', scopeAndExtractAgentNode)
  .addNode('conflict_audit_agent', conflictAuditAgentNode)
  .addNode('verification_gate_agent', verificationGateAgentNode)
  .addNode('quote_repair_agent', quoteRepairAgentNode)
  .addNode('gap_rec_scoring_agent', gapRecScoringAgentNode)
  .addNode('quality_gate_and_report_agent', qualityGateAndReportAgentNode)
  .addEdge(START, 'intake_and_ocr_agent')
  .addConditionalEdges(
    'intake_and_ocr_agent',
    (state: PipelineGraphState) => (state.unsupportedResult !== null ? END : 'scope_and_extract_agent'),
    [END, 'scope_and_extract_agent']
  )
  .addEdge('scope_and_extract_agent', 'conflict_audit_agent')
  .addEdge('conflict_audit_agent', 'verification_gate_agent')
  .addConditionalEdges(
    'verification_gate_agent',
    (state: PipelineGraphState) =>
      state.quoteFailedCount > 0 && state.retryCount < MAX_QUOTE_REPAIR_RETRIES
        ? 'quote_repair_agent'
        : 'gap_rec_scoring_agent',
    ['quote_repair_agent', 'gap_rec_scoring_agent']
  )
  .addEdge('quote_repair_agent', 'verification_gate_agent')
  .addEdge('gap_rec_scoring_agent', 'quality_gate_and_report_agent')
  .addEdge('quality_gate_and_report_agent', END);

export const compiledMultiAgentGraph = pipelineWorkflow.compile();

/**
 * 10-Agent Pipeline Orchestration Engine powered by @langchain/langgraph StateGraph
 * Strictly adheres to Master Document Analysis & Recommendation Engine architecture.
 */
export async function executeMultiAgentPipeline(
  analysis: DocumentAnalysisResult,
  targetSubCriterion: string,
  docRecord: DocumentRecord
): Promise<MultiAgentPipelineResult> {
  const finalState = await compiledMultiAgentGraph.invoke({
    analysis,
    targetSubCriterion,
    docRecord,
    isDemo: analysis.isDemoOrSynthetic,
    totalPages: analysis.totalPages,
    frameworkVersion: targetSubCriterion?.startsWith('2.')
      ? 'NAAC Manual v2024.1 (Criterion 2 Teaching-Learning & Evaluation)'
      : (targetSubCriterion?.startsWith('1.')
          ? 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)'
          : 'NAAC Manual v2024.1 (Criteria 1 & 2 — Curricular Aspects & Teaching-Learning)')
  });

  if (!finalState.finalResult) {
    throw new Error('LangGraph pipeline completed without producing finalResult.');
  }

  return finalState.finalResult;
}
