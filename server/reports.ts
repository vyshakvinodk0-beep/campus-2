import PDFDocument from 'pdfkit';
import { db, DocumentRecord, calculateDeterministicScore, syncGovernanceQualityGate } from './db';
import { ALL_CRITERIA_KNOWLEDGE_BASE, detectNaacManualProfile, getScopedKnowledgeBase, computeExactShapley, buildConciseMetricRecommendation } from './agenticPipeline';

function pdfSafe(raw: string): string {
  return String(raw || '')
    .replace(/Σφ/g, 'sum(phi)')
    .replace(/Σ/g, 'sum')
    .replace(/φ/g, 'phi')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/≥/g, '>=')
    .replace(/≤/g, '<=')
    .replace(/×/g, 'x')
    .replace(/\s+/g, ' ')
    .trim();
}

function pdfSafeMultiline(raw: string): string {
  return String(raw || '')
    .split(/\r?\n/)
    .map(line => pdfSafe(line))
    .filter(Boolean)
    .join('\n');
}

function cleanExcerpt(raw: string, maxLen = 105): string {
  const cleaned = pdfSafe(raw);
  if (!cleaned || cleaned.length <= maxLen) return cleaned;
  const sliced = cleaned.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,:;.\-]+$/, '')}...`;
}

export type EvidenceVerificationTier =
  | 'MENTIONED_IN_SSR'
  | 'SUPPORTING_DOC_INSPECTED'
  | 'VERIFIED_BY_REVIEWER';

export interface GroundTruthMetric {
  metric_id: string;
  sub_criterion: string;
  metric_type: string;
  weightage: number;
  title: string;
  reading_summary?: string;
  requirement_description: string;
  claim_summary: string;
  evidence_status: string;
  verification_tier: EvidenceVerificationTier;
  tier_badge: string;
  supporting_doc_inspected: string;
  reviewer_authorization: string;
  source_to_claim_provenance: string;
  ai_confidence: string;
  evidence_strength: number;
  page_number_display: string;
  page_number: number | null;
  source_evidence_quote: string;
  campusinsight_analysis: string;
  recommendation: string;
  uploaded_files: string[];
  grade_point: number | null;
  internal_readiness_gp?: number;
  grade_point_basis?: string;
  metric_question?: string;
  institutional_response?: string;
  weighted_score: number;
}

export interface PreFlightCheckItem {
  check_name: string;
  category: 'CALCULATION' | 'EVIDENCE' | 'MAPPING' | 'CLAIMS' | 'CONTRADICTION';
  status: 'PASS' | 'FLAGGED';
  details: string;
}

export interface PreFlightValidationResult {
  passed: boolean;
  total_checks: number;
  checks_passed: number;
  checks: PreFlightCheckItem[];
  validation_timestamp: string;
  audit_certificate_id: string;
}

export interface EvaluatedReportData {
  institution: string;
  isSirt: boolean;
  documentId?: number;
  documentName: string;
  pageCount: number;
  textPages: number;
  ocrPages: number;
  frameworkVersion: string;
  universityAffiliation: string;
  integrityHash: string;
  isUnsupported: boolean;
  isDemo: boolean;
  hodValidated: boolean;
  hodValidatedBy: string | null;
  principalValidated: boolean;
  principalValidatedBy: string | null;
  metrics: GroundTruthMetric[];
  criterion1Metrics: GroundTruthMetric[];
  criterion2Metrics: GroundTruthMetric[];
  allMetrics: GroundTruthMetric[];
  criterionScope: '1' | '2' | 'ALL';
  criterion1Marks: number;
  criterion2Marks: number;
  combinedMarks: number;
  readinessIndex: number;
  crGpa: string;
  crGpaRaw: number;
  gradeEquivalent: string;
  readinessStatus: string;
  preFlightValidation: PreFlightValidationResult;
  factors: {
    name: string;
    weight: string;
    raw: string;
    pts: string;
    basis: string;
  }[];
  findingsCards: {
    heading: string;
    statusText: string;
    statusColor: string;
    source: string;
    analysis: string;
    recommendation: string;
  }[];
  contradictionBox: {
    status: 'PASS' | 'FLAGGED';
    headline: string;
    details: string;
    color: string;
  };
  reconciliationRows: {
    met: string;
    stat: string;
    bench: string;
    status: string;
  }[];
  gapCards: {
    priority: string;
    color: string;
    bg: string;
    border: string;
    title: string;
    reading?: string;
    source?: string;
    owner?: string;
    files?: string;
    rec: string;
    why: string;
  }[];
  atrs: {
    priority: string;
    title: string;
    role: string;
    impact: string;
  }[];
  checklist: { label: string; checked: boolean }[];
  limitations: string[];
  finalRecommendation: {
    status: string;
    justification: string;
  };
  scoreComponents: any[];
  exactShapley: any;
  extendedProfileReconciliation: any[];
  benchmarkComparisonData: any[];
  enrollmentTrendData: any[];
  keyIndicatorDistribution: any[];
  dvvVulnerabilityMatrix: any[];
  statutoryFrameworkExemptions: any[];
  qualityGateChecks: any[];
}

function getGradeLabel(gpa: number): string {
  if (gpa >= 3.40) return 'Internal Tier A++ (>=85)';
  if (gpa >= 3.00) return 'Internal Tier A (>=75)';
  if (gpa >= 2.60) return 'Internal Tier B++ (>=65)';
  if (gpa >= 2.20) return 'Internal Tier B+ (>=55)';
  if (gpa >= 1.80) return 'Internal Tier B (>=45)';
  if (gpa >= 1.40) return 'Internal Tier C (>=35)';
  return 'Internal Tier D / Needs Review';
}

function csvEscape(value: unknown): string {
  let s = String(value ?? '').replace(/\r?\n/g, ' ');
  // Guard against spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function buildKeyIndicatorsFromMetrics(metricsList: GroundTruthMetric[]) {
  const kiMeta: Record<string, { label: string; fill: string }> = {
    '1.1': { label: '1.1 Planning & Delivery', fill: '#3b82f6' },
    '1.2': { label: '1.2 Academic Flexibility', fill: '#10b981' },
    '1.3': { label: '1.3 Curriculum Enrichment', fill: '#8b5cf6' },
    '1.4': { label: '1.4 Feedback System', fill: '#f59e0b' },
    '2.1': { label: '2.1 Student Enrollment & Profile', fill: '#3b82f6' },
    '2.2': { label: '2.2 Catering to Student Diversity', fill: '#10b981' },
    '2.3': { label: '2.3 Teaching-Learning Process', fill: '#8b5cf6' },
    '2.4': { label: '2.4 Teacher Profile and Quality', fill: '#ec4899' },
    '2.5': { label: '2.5 Evaluation Process & Reforms', fill: '#f59e0b' },
    '2.6': { label: '2.6 Student Performance & Outcomes', fill: '#06b6d4' },
    '2.7': { label: '2.7 Student Satisfaction Survey', fill: '#84cc16' }
  };

  const groups: Record<string, GroundTruthMetric[]> = {};
  for (const m of metricsList) {
    const key = m.sub_criterion;
    if (!groups[key]) groups[key] = [];
    groups[key].push(m);
  }

  return Object.keys(groups).sort().map(key => {
    const items = groups[key];
    const totalWt = items.reduce((s, m) => s + m.weightage, 0);
    const weightedSum = items.reduce((s, m) => s + m.weightage * (m.grade_point !== null ? m.grade_point : (m.internal_readiness_gp || 0)), 0);
    const gp = totalWt > 0 ? Math.round((weightedSum / totalWt) * 100) / 100 : 0;
    const meta = kiMeta[key] || { label: `KI ${key}`, fill: '#3b82f6' };
    return {
      key,
      name: meta.label,
      metricIds: items.map(i => i.metric_id).join(', '),
      metricCount: items.length,
      marks: totalWt,
      gradePoint: gp,
      fill: meta.fill
    };
  });
}

function buildCoordinatorRecommendation(
  metricId: string,
  title: string,
  status: string,
  expectedArtifact: string,
  pageDisplay: string,
  conflictNote?: string,
  extractedNumbers?: string[],
  externalArtifactOnly?: boolean,
  ocrApplied?: boolean,
  metricType?: string
): string {
  return buildConciseMetricRecommendation({
    metricId,
    metricType,
    title,
    expectedEvidence: expectedArtifact,
    status,
    pageDisplay,
    extractedNumbers,
    conflictDescription: conflictNote,
    semanticMismatch: status === 'FLAGGED',
    manualUnconfirmed: status === 'REVIEW_REQUIRED',
    externalArtifactOnly,
    ocrApplied
  });
}

function extractAffiliationFromPages(doc?: DocumentRecord): string {
  if (!doc) return 'Not found in the uploaded document.';
  const pages = db.docPages.get(doc.id) || [];
  const combined = pages.map(p => p.text).join('\n');
  const match = combined.match(/(?:affiliated\s+to|affiliated\s+with|affiliating\s+university)\s*[:\-]?\s*([^\n\r.;,]{3,80})/i);
  if (match && match[1].trim().length > 2) {
    return match[1].trim();
  }
  return 'Not found in the uploaded document.';
}

export function evaluateDocumentReport(
  institution: string,
  docOrId?: DocumentRecord | number,
  explicitDoc?: DocumentRecord,
  criterionScope: '1' | '2' | 'ALL' = 'ALL'
): EvaluatedReportData {
  let targetDoc: DocumentRecord | undefined = explicitDoc;
  if (!targetDoc) {
    if (typeof docOrId === 'number') {
      targetDoc = db.documents.find(d => d.id === docOrId);
    } else if (docOrId && typeof docOrId === 'object') {
      targetDoc = docOrId;
    }
  }

  const effectiveScope: '1' | '2' | 'ALL' = criterionScope === '1' || criterionScope === '2' ? criterionScope : 'ALL';
  const effectiveInstitution = (targetDoc?.institution_name && targetDoc.institution_name !== 'Higher Education Institution')
    ? targetDoc.institution_name
    : (institution && institution !== 'Higher Education Institution' ? institution : 'Not found in the uploaded document.');

  // Empty state: no document selected or uploaded
  if (!targetDoc) {
    const emptyScore = calculateDeterministicScore({
      completeness: 0,
      relevance: 0,
      human_validation_score: 0,
      text_quality_score: 0,
      conflicts_count: 0
    });
    const emptyShap = computeExactShapley({ completeness: 0, relevance: 0, humanValidation: 0, docQuality: 0, consistency: 0 }, 0, 'No Document');
    return {
      institution: effectiveInstitution,
      isSirt: false,
      documentName: 'No document uploaded',
      pageCount: 0,
      textPages: 0,
      ocrPages: 0,
      frameworkVersion: 'NAAC Manual Framework (Criteria 1 & 2 Reference)',
      universityAffiliation: 'Not found in the uploaded document.',
      integrityHash: 'N/A — no document uploaded',
      isUnsupported: false,
      isDemo: false,
      hodValidated: false,
      hodValidatedBy: null,
      principalValidated: false,
      principalValidatedBy: null,
      metrics: [],
      criterion1Metrics: [],
      criterion2Metrics: [],
      allMetrics: [],
      criterionScope: effectiveScope,
      criterion1Marks: 0,
      criterion2Marks: 0,
      combinedMarks: 0,
      readinessIndex: 0,
      crGpa: '0.00',
      crGpaRaw: 0,
      gradeEquivalent: 'Insufficient Evidence',
      readinessStatus: 'NO DOCUMENT UPLOADED',
      preFlightValidation: {
        passed: false,
        total_checks: 1,
        checks_passed: 0,
        checks: [{
          check_name: 'Document Availability',
          category: 'EVIDENCE',
          status: 'FLAGGED',
          details: 'No authorized document is available for this account. Upload an SSR PDF first.'
        }],
        validation_timestamp: new Date().toISOString(),
        audit_certificate_id: 'PENDING-UPLOAD'
      },
      factors: emptyScore.components.map(c => ({
        name: c.name,
        weight: c.weightPercentage,
        raw: `${c.rawScore.toFixed(1)}%`,
        pts: `${c.weightedScore.toFixed(2)}`,
        basis: c.derivationDetails
      })),
      findingsCards: [],
      contradictionBox: {
        status: 'PASS',
        headline: 'No Document Uploaded',
        details: 'Upload a PDF document to run citation verification and cross-page contradiction checks.',
        color: '#64748b'
      },
      reconciliationRows: [],
      gapCards: [],
      atrs: [],
      checklist: [],
      limitations: [
        'No document has been uploaded or selected for this report.',
        'Internal Readiness Index (0-100) and Internal Readiness Equivalent (0-4.0) are deterministic estimates only and are NOT official NAAC accreditation scores or grades.'
      ],
      finalRecommendation: {
        status: 'INSUFFICIENT EVIDENCE',
        justification: 'Not found in the uploaded document. Upload a valid PDF document and complete analysis before generating an accreditation report.'
      },
      scoreComponents: emptyScore.components,
      exactShapley: emptyShap,
      extendedProfileReconciliation: [],
      benchmarkComparisonData: [],
      enrollmentTrendData: [],
      keyIndicatorDistribution: [],
      dvvVulnerabilityMatrix: [],
      statutoryFrameworkExemptions: [],
      qualityGateChecks: []
    };
  }

  const docEvidence = db.evidence.filter(e => e.document_id === targetDoc!.id);
  const docGaps = db.gaps.filter(g => g.source_document_id === targetDoc!.id);
  const docRecs = db.recommendations.filter(r => r.source_document_id === targetDoc!.id);
  const docConflicts = db.conflicts.filter(c => c.source_document_id === targetDoc!.id && c.status === 'Open');
  const docPages = db.docPages.get(targetDoc.id) || [];
  const fullText = docPages.map(p => p.text).join('\n');
  const isDemo = targetDoc.authenticity_classification === 'DEMONSTRATION_ONLY' || targetDoc.authenticity_classification === 'SYNTHETIC_SAMPLE';
  const isUnsupported = Boolean(targetDoc.is_unsupported);

  // Reconstruct lightweight page structures so detectNaacManualProfile runs accurately on real QIF headings (never empty []!)
  const mappedPages = docPages.map(p => ({
    pageNumber: p.pageNumber,
    text: p.text,
    isDemoOrSynthetic: isDemo,
    hasTables: false,
    rank: 'MEDIUM_RELEVANCE' as const,
    topic: '',
    isCriterion1Relevant: true,
    needsOcr: false,
    ocrConfidence: 98,
    isDvvDeviationPage: /metrics level deviations|answer before dvv/i.test(p.text),
    criterion: /metrics level deviations|6\.annexure/i.test(p.text) ? 'ANNEXURE' : undefined,
    metricHeaders: Array.from(new Set(p.text.match(/(?<![\d.])(?:1\.[1-4]\.[1-9]|2\.[1-7]\.[1-9])(?![\d.])/g) || []))
  }));

  const manualProfile = detectNaacManualProfile(fullText, mappedPages);
  const applicableKb = getScopedKnowledgeBase(manualProfile.manualFamily);

  const validVersionMatch = !targetDoc.analysis_version || !targetDoc.approved_analysis_version || targetDoc.approved_analysis_version === targetDoc.analysis_version;
  const effHodValidated = Boolean(targetDoc.hod_validated && validVersionMatch);
  const effPrincipalValidated = Boolean(targetDoc.principal_validated && validVersionMatch);

  const buildMetricRow = (kb: typeof ALL_CRITERIA_KNOWLEDGE_BASE[number]): GroundTruthMetric => {
    const evRows = docEvidence.filter(e => e.metric_id === kb.metric_id);
    const verifiedRows = evRows.filter(e => e.evidence_status === 'VERIFIED');
    const partialRows = evRows.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED');
    const conflictRows = evRows.filter(e => e.evidence_status === 'CONFLICTING');
    const flaggedMismatchRows = evRows.filter(e => e.semantic_mismatch || e.ai_verification_status === 'AI_SEMANTIC_MISMATCH');
    const manualReviewRows = evRows.filter(e => e.manual_confirmed === false || e.ai_verification_status === 'AI_MANUAL_CONFIRMATION_REQUIRED');
    const relatedConflict = docConflicts.find(c => c.metric_id === kb.metric_id);

    const bestEv = verifiedRows[0] || flaggedMismatchRows[0] || conflictRows[0] || partialRows[0] || evRows.find(e => e.page_number !== null && e.page_number > 0) || evRows[0];

    let status = 'MISSING';
    // Official NAAC Metric Grade Point is N/A when no validated NAAC QnM Key-Indicator benchmark matrix or inspected primary artifact exists (never hardcode 3.5/4.0!).
    const gp: number | null = null;
    let tier: EvidenceVerificationTier = 'MENTIONED_IN_SSR';
    let tierBadge = 'Insufficient Evidence';
    let reviewerAuth = 'Pending human review';

    if (isDemo) {
      status = 'DEMONSTRATION_ONLY';
      tierBadge = 'Demonstration Only — Not Valid Evidence';
    } else if (flaggedMismatchRows.length > 0) {
      status = 'FLAGGED';
      tierBadge = 'Review Required — Semantic Metric Mismatch';
    } else if (manualReviewRows.length > 0) {
      status = 'REVIEW_REQUIRED';
      tierBadge = 'Manual Version Confirmation Required';
    } else if (conflictRows.length > 0 || relatedConflict) {
      status = 'CONFLICTING';
      tierBadge = 'Conflict / DVV Deviation Flagged';
    } else if (verifiedRows.length > 0 && verifiedRows.length === evRows.length) {
      status = 'VERIFIED';
      tier = (effHodValidated && effPrincipalValidated) ? 'VERIFIED_BY_REVIEWER' : 'SUPPORTING_DOC_INSPECTED';
      tierBadge = (effHodValidated && effPrincipalValidated)
        ? 'Verified & Approved (HOD + Principal)'
        : 'Primary Artifact Verified — Pending Institutional Approval';
      reviewerAuth = effPrincipalValidated
        ? `Principal: ${targetDoc!.principal_validated_by || 'Approved'}`
        : (effHodValidated ? `HOD: ${targetDoc!.hod_validated_by || 'Approved'} (Pending Principal)` : 'Pending HOD & Principal Validation');
    } else if (verifiedRows.length > 0 || partialRows.length > 0) {
      status = 'PARTIALLY_VERIFIED';
      tier = 'MENTIONED_IN_SSR';
      tierBadge = bestEv?.external_artifact_only
        ? 'SSR Response Found — External Supporting File Not Uploaded'
        : 'Partially Verified — Supporting Proof Needed';
    }

    const pages = Array.from(new Set(
      evRows.filter(e => e.page_number !== null && e.page_number > 0).map(e => e.page_number as number)
    )).sort((a, b) => a - b);
    const pageDisplay = pages.length > 0
      ? (pages.length === 1 ? `Page ${pages[0]}` : `Pages ${pages.join(', ')}`)
      : 'Not found';

    const rawQuote = (bestEv?.evidence_text || '').trim();
    const quote = rawQuote && rawQuote.toLowerCase() !== 'not found in the uploaded document.'
      ? rawQuote.slice(0, 600)
      : 'Not found in the uploaded document.';

    const instResponse = (bestEv?.institutional_response || '').trim();
    const metricQuestion = (bestEv?.metric_question || kb.requirement_description || '').trim();

    const readingSummary = status === 'MISSING'
      ? 'Not found'
      : status === 'FLAGGED' || status === 'REVIEW_REQUIRED'
        ? `Review Required (${pageDisplay})`
        : status === 'CONFLICTING'
          ? `Conflict / DVV (${pageDisplay})`
          : status === 'DEMONSTRATION_ONLY'
            ? 'Demo data only'
            : (status === 'VERIFIED' ? `Verified (${pageDisplay})` : `SSR Claim Only (${pageDisplay})`);

    const confEligibleRows = evRows.filter(e =>
      e.confidence !== null &&
      e.confidence !== undefined &&
      (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING' || e.semantic_mismatch)
    );
    const meanConf = confEligibleRows.length > 0
      ? Math.round(confEligibleRows.reduce((s, e) => s + Number(e.confidence || 0), 0) / confEligibleRows.length)
      : null;
    const confStr = status === 'MISSING' || meanConf === null
      ? 'Unavailable'
      : (status === 'FLAGGED' || status === 'REVIEW_REQUIRED' ? `${meanConf}% (Review Req.)` : `${meanConf}%`);

    const internalReadinessGp = status === 'VERIFIED'
      ? Math.round(((meanConf ?? 85) / 100) * 4.0 * 100) / 100
      : (status === 'PARTIALLY_VERIFIED'
          ? Math.round(((meanConf ?? 55) / 200) * 4.0 * 100) / 100
          : 0.0);

    const metricRec = docRecs.find(r => r.metric_id === kb.metric_id);
    const recText = metricRec?.recommended_action
      ? metricRec.recommended_action.replace(/^Suggested future action:\s*/i, '').trim()
      : buildCoordinatorRecommendation(
          kb.metric_id,
          kb.title,
          status,
          kb.what_is_missing_default || kb.expected_evidence,
          pageDisplay,
          relatedConflict?.discrepancy_details || bestEv?.verification_notes,
          bestEv?.extracted_numbers,
          bestEv?.external_artifact_only,
          targetDoc!.ocr_pages_count > 0,
          kb.metric_type
        );

    const analysisSummary = status === 'MISSING'
      ? `Not found in uploaded document for Metric ${kb.metric_id} (${kb.title}).`
      : status === 'FLAGGED'
        ? `Flagged for review on ${pageDisplay}: passage does not semantically match Metric ${kb.metric_id} (${kb.title}).`
        : status === 'REVIEW_REQUIRED'
          ? `Manual confirmation required: NAAC edition ambiguous for Metric ${kb.metric_id} on ${pageDisplay}.`
          : status === 'CONFLICTING'
            ? `Contradiction / DVV deviation flagged for Metric ${kb.metric_id}: ${relatedConflict?.discrepancy_details || bestEv?.verification_notes || 'Requires reconciliation.'}`
            : status === 'DEMONSTRATION_ONLY'
              ? `Demonstration/sample content detected. Zero accreditation evidence credit.`
              : `Located ${verifiedRows.length} verified and ${partialRows.length} partial checkpoint(s) out of ${evRows.length} in '${targetDoc!.original_name}' (${pageDisplay}).`;

    return {
      metric_id: kb.metric_id,
      sub_criterion: kb.sub_criterion,
      metric_type: kb.metric_type || ((kb.metric_id.endsWith('.1') && !kb.metric_id.startsWith('1.2') && !kb.metric_id.startsWith('2.1') && !kb.metric_id.startsWith('2.4') && !kb.metric_id.startsWith('2.7')) ? 'QlM' : 'QnM'),
      weightage: kb.scoring_weight,
      title: kb.title,
      reading_summary: readingSummary,
      requirement_description: kb.requirement_description,
      claim_summary: quote === 'Not found in the uploaded document.'
        ? 'Not found in the uploaded document.'
        : (instResponse ? `Page ${pages[0] || ''}: Response: ${instResponse.slice(0, 180)}` : `Extracted from ${pageDisplay}: ${quote.slice(0, 180)}`),
      evidence_status: status,
      verification_tier: tier,
      tier_badge: tierBadge,
      supporting_doc_inspected: status === 'VERIFIED' ? `${targetDoc!.original_name} (${pageDisplay})` : 'External / primary artifact not verified in uploaded PDF',
      reviewer_authorization: reviewerAuth,
      source_to_claim_provenance: pages.length > 0 ? `Verbatim excerpt verified on '${targetDoc!.original_name}', ${pageDisplay}.` : 'Not found in the uploaded document.',
      ai_confidence: confStr,
      evidence_strength: bestEv?.evidence_strength ?? 0,
      page_number_display: pageDisplay,
      page_number: pages[0] ?? null,
      source_evidence_quote: quote,
      metric_question: metricQuestion,
      institutional_response: instResponse,
      campusinsight_analysis: analysisSummary,
      recommendation: recText,
      uploaded_files: pages.length > 0 ? [`${targetDoc!.original_name} (${pageDisplay})`] : [],
      grade_point: gp,
      internal_readiness_gp: internalReadinessGp,
      grade_point_basis: 'N/A — Official NAAC metric GP requires key-indicator benchmark norms & verified DVV annexures; see Internal Readiness Index.',
      weighted_score: Math.round(internalReadinessGp * kb.scoring_weight * 10) / 10
    };
  };

  const criterion1Metrics = applicableKb.filter(k => k.sub_criterion.startsWith('1.')).map(buildMetricRow);
  const criterion2Metrics = applicableKb.filter(k => k.sub_criterion.startsWith('2.')).map(buildMetricRow);
  const allMetrics = [...criterion1Metrics, ...criterion2Metrics];
  const scopedMetrics = effectiveScope === '1'
    ? criterion1Metrics
    : (effectiveScope === '2' ? criterion2Metrics : allMetrics);

  // Unified 5-Factor Readiness Score (IDENTICAL to db.ts, server.ts & agenticPipeline.ts!)
  const verifiedEvCount = docEvidence.filter(e => e.evidence_status === 'VERIFIED').length;
  const partialEvCount = docEvidence.filter(e => e.evidence_status === 'PARTIALLY_VERIFIED').length;
  const totalEvCount = docEvidence.length;
  const completenessScore = totalEvCount > 0 ? Math.min(100, Math.round(((verifiedEvCount + partialEvCount * 0.5) / totalEvCount) * 100)) : 0;
  const confRows = docEvidence.filter(e =>
    (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED' || e.evidence_status === 'CONFLICTING') &&
    !e.semantic_mismatch &&
    e.confidence !== null
  );
  const relevanceScore = confRows.length > 0
    ? Math.round(confRows.reduce((s, e) => s + Number(e.confidence || 0), 0) / confRows.length)
    : 0;
  const humanValScore = (effHodValidated ? 50 : 0) + (effPrincipalValidated ? 50 : 0);
  const docQualityScore = Math.max(0, Math.min(100, Number(targetDoc.text_quality_score || 0)));

  const scoreBreakdown = calculateDeterministicScore({
    completeness: completenessScore,
    relevance: relevanceScore,
    human_validation_score: humanValScore,
    text_quality_score: docQualityScore,
    conflicts_count: docConflicts.length,
    evidence_verified_count: verifiedEvCount,
    evidence_partial_count: partialEvCount,
    evidence_total_count: totalEvCount,
    text_pages_count: targetDoc.text_pages_count,
    ocr_pages_count: targetDoc.ocr_pages_count
  });

  const exactShapley = computeExactShapley({
    completeness: scoreBreakdown.completeness,
    relevance: scoreBreakdown.relevance,
    humanValidation: scoreBreakdown.humanValidation,
    docQuality: scoreBreakdown.docQuality,
    consistency: scoreBreakdown.consistency
  }, 50.0, targetDoc.original_name);

  // Build Sub-Criterion Grouped Findings Cards strictly from evaluated metrics
  const subGroups: Record<string, GroundTruthMetric[]> = {};
  for (const m of scopedMetrics) {
    if (!subGroups[m.sub_criterion]) subGroups[m.sub_criterion] = [];
    subGroups[m.sub_criterion].push(m);
  }
  const subTitles: Record<string, string> = {
    '1.1': 'Curricular Planning & Delivery',
    '1.2': 'Academic Flexibility & Value-Added Courses',
    '1.3': 'Curriculum Enrichment & Experiential Learning',
    '1.4': 'Feedback System & Action Taken Report',
    '2.1': 'Student Enrollment and Profile',
    '2.2': 'Catering to Student Diversity & Teacher Ratio',
    '2.3': 'Teaching-Learning Process & ICT Tools',
    '2.4': 'Teacher Profile and Quality',
    '2.5': 'Evaluation Process and Reforms',
    '2.6': 'Student Performance & Learning Outcomes',
    '2.7': 'Student Satisfaction Survey (SSS)'
  };

  const subActionAdvice: Record<string, string> = {
    '1.1': 'Compile signed department academic calendars, lesson plans, and Board of Studies syllabus approval minutes for Metric 1.1.1. Verify that Course and Programme Outcomes are printed and accessible to students before peer audit.',
    '1.2': 'Collect official brochures, approved syllabi, and Board notices for certificate/value-added courses (1.2.1) and CBCS elective programmes (1.2.2). Attach department-wise student enrolment and completion rosters signed by coordinators.',
    '1.3': 'Prepare a clear syllabus index showing course units covering Ethics, Gender, Environment, and Human Values (1.3.1). Gather approved student internship, project, and fieldwork completion certificates (1.3.2) into one file.',
    '1.4': 'Organize analyzed feedback summaries collected from students, teachers, employers, alumni, and parents alongside signed Action Taken Reports (1.4.1). Ensure the approved ATR summary is published on a working institutional website link.',
    '2.1': 'Compile university admission allotment lists alongside government sanctioned-intake approvals (2.1.1) and reserved-category enrolment rosters (2.1.2). Cross-check admitted headcount totals with official university nominal rolls.',
    '2.2': 'Keep entry-level diagnostic sheets identifying slow and advanced learners with scheduled remedial class attendance logs (2.2.1). Update and verify full-time faculty counts and student-teacher ratio registers (2.2.2).',
    '2.3': 'Collect department files showing experiential, participative, and problem-solving student activities (2.3.1) with sample work. Maintain ICT classroom timetables and LMS e-content upload logs by faculty (2.3.2).',
    '2.4': 'Archive sanctioned teaching post approvals (2.4.1), faculty Ph.D./NET/SET degree certificates (2.4.2), and service experience orders (2.4.3). Verify that faculty counts match institutional payroll and statutory records.',
    '2.5': 'Keep Continuous Internal Evaluation (CIE) schedules, mark distribution rubrics, and sample evaluated scripts (2.5.1). Maintain stamped examination grievance registers recording complaint dates and resolution actions (2.5.2).',
    '2.6': 'Publish verified Programme and Course Outcomes on the institutional website and department notice boards (2.6.1). Compile semester-wise CO-PO attainment sheets and final-year university pass gazettes (2.6.2) for review.',
    '2.7': 'Verify the student contact master roll (names, emails, and phone numbers) uploaded for the online Student Satisfaction Survey (2.7.1). Document key IQAC follow-up actions taken on student teaching-learning feedback.'
  };

  const findingsCards = Object.keys(subGroups).sort().map(sc => {
    const items = subGroups[sc];
    const wt = items.reduce((s, m) => s + m.weightage, 0);
    const avgReadinessGp = wt > 0
      ? items.reduce((s, m) => s + m.weightage * (m.internal_readiness_gp || 0), 0) / wt
      : 0;
    const vCount = items.filter(m => m.evidence_status === 'VERIFIED').length;
    const pCount = items.filter(m => m.evidence_status === 'PARTIALLY_VERIFIED').length;
    const mCount = items.filter(m => m.evidence_status === 'MISSING').length;
    const cCount = items.filter(m => m.evidence_status === 'CONFLICTING').length;
    const fCount = items.filter(m => m.evidence_status === 'FLAGGED' || m.evidence_status === 'REVIEW_REQUIRED').length;

    const srcSummary = items.map(m => {
      if (m.source_evidence_quote === 'Not found in the uploaded document.') {
        return `${m.metric_id}: Not found in uploaded document.`;
      }
      if (m.institutional_response && m.institutional_response.length >= 2) {
        return `${m.metric_id} (${m.page_number_display}) Response: "${cleanExcerpt(m.institutional_response, 110)}"`;
      }
      return `${m.metric_id} (${m.page_number_display}): "${cleanExcerpt(m.source_evidence_quote, 110)}"`;
    }).join('\n');

    const analysisSummary = `${vCount}/${items.length} verified | ${pCount} partial | ${cCount} conflicting | ${fCount} review/flagged | ${mCount} missing in '${cleanExcerpt(targetDoc!.original_name, 38)}' (Internal Equiv. ${avgReadinessGp.toFixed(2)}/4.00; NAAC GP: N/A).`;

    let recommendationText = '';
    if (isDemo) {
      recommendationText = `Replace demonstration text with authentic signed records for metrics ${items.map(m => m.metric_id).join(', ')}.`;
    } else {
      recommendationText = items.map(m => {
        const cleanRec = pdfSafe(m.recommendation.replace(/^Suggested future action:\s*/i, ''));
        return `${m.metric_id}: ${cleanRec}`;
      }).join('\n');
    }

    return {
      heading: `Sub-criterion ${sc}: ${subTitles[sc] || sc} (${wt} Marks | Internal Equiv. ${avgReadinessGp.toFixed(1)}/4.0)`,
      statusText: fCount > 0 ? `${fCount} REVIEW REQ.` : (cCount > 0 ? `${cCount} CONFLICT(S)` : (vCount === items.length && items.length > 0 ? 'VERIFIED' : (pCount > 0 || vCount > 0 ? 'PARTIAL' : 'MISSING'))),
      statusColor: fCount > 0 || cCount > 0 ? '#dc2626' : (vCount === items.length && items.length > 0 ? '#15803d' : (pCount > 0 || vCount > 0 ? '#d97706' : '#dc2626')),
      source: srcSummary,
      analysis: analysisSummary,
      recommendation: recommendationText
    };
  });

  // Gap Cards & ATRs strictly from real db.gaps / db.recommendations (no silent limit omitting metrics)
  const gapCards = docGaps.map(g => {
    const isHigh = g.severity === 'Critical' || g.severity === 'High';
    return {
      priority: g.severity.toUpperCase(),
      color: isHigh ? '#dc2626' : '#d97706',
      bg: isHigh ? '#fef2f2' : '#fffbeb',
      border: isHigh ? '#fecaca' : '#fde68a',
      title: g.title,
      reading: g.evidence_status,
      source: g.source_page_numbers || 'Not Identified',
      owner: 'Department Coordinator / HOD',
      files: g.missing_evidence || 'Official signed supporting artifact',
      rec: g.recommended_action || g.description,
      why: g.why_flagged_reason || g.description
    };
  });

  const atrs = docRecs.map(r => ({
    priority: r.timeframe || r.priority,
    title: r.title,
    role: r.responsible_role || 'HOD / IQAC',
    impact: r.supported_metric || `Metric ${r.metric_id}`
  }));

  // Checklist strictly reflects REAL verification status (checked ONLY when verified!)
  const checklist = scopedMetrics.map(m => ({
    label: `${m.metric_id}: ${m.title} — ${m.evidence_status === 'VERIFIED' ? `Verified (${m.page_number_display})` : 'Pending / Missing'}`,
    checked: m.evidence_status === 'VERIFIED' && !isDemo
  }));

  const storedGates: any[] = syncGovernanceQualityGate(targetDoc, db.qualityGates.get(targetDoc.id) || []);
  const preChecks: PreFlightCheckItem[] = storedGates.length > 0
    ? storedGates.map((g: any) => {
      const isGate11 = g.checkNumber === 11 || String(g.name || '').toLowerCase().includes('shap');
      const gateDetails = isGate11
        ? `5-factor formula + exact 32-subset Shapley check: Base(${exactShapley.base_value}) + sum(phi) = ${exactShapley.predicted_score} (error=${exactShapley.efficiency_error}).`
        : pdfSafe(g.details);
      return {
        check_name: pdfSafe(g.name),
        category: String(g.name || '').toLowerCase().includes('conflict') ? 'CONTRADICTION'
          : String(g.name || '').toLowerCase().includes('score') || String(g.name || '').toLowerCase().includes('shap') ? 'CALCULATION'
            : String(g.name || '').toLowerCase().includes('scope') || String(g.name || '').toLowerCase().includes('mapping') ? 'MAPPING'
              : 'EVIDENCE',
        status: g.status === 'PASS' ? 'PASS' : 'FLAGGED',
        details: gateDetails
      };
    })
    : [{
      check_name: 'Evidence Availability',
      category: 'EVIDENCE',
      status: verifiedEvCount > 0 ? 'PASS' : 'FLAGGED',
      details: verifiedEvCount > 0
        ? `${verifiedEvCount} verified checkpoint(s) found in '${targetDoc.original_name}'.`
        : 'Not found in the uploaded document.'
    }];

  const passedGates = preChecks.filter(c => c.status === 'PASS').length;
  const criterion1Marks = criterion1Metrics.reduce((s, m) => s + m.weightage, 0);
  const criterion2Marks = criterion2Metrics.reduce((s, m) => s + m.weightage, 0);

  const flaggedMetricsCount = allMetrics.filter(m => m.evidence_status === 'FLAGGED' || m.evidence_status === 'REVIEW_REQUIRED').length;
  const hasCriticalFailure = isDemo || isUnsupported || docConflicts.length > 0 || flaggedMetricsCount > 0 || manualProfile.requiresManualConfirmation || (verifiedEvCount === 0 && partialEvCount === 0);

  let finalStatus = 'INTERNAL ESTIMATE: NOT READY';
  let finalJustification = 'Substantial documentary gaps or unverified claims remain in the uploaded PDF.';
  if (isDemo) {
    finalStatus = 'DEMONSTRATION DATA — NOT FOR ACCREDITATION';
    finalJustification = 'Uploaded document contains demonstration/synthetic indicators. Replace with authentic signed institutional documents.';
  } else if (flaggedMetricsCount > 0 || manualProfile.requiresManualConfirmation) {
    finalStatus = 'REVIEW REQUIRED — MAPPING / MANUAL VERSION FLAGGED';
    finalJustification = manualProfile.requiresManualConfirmation
      ? `Manual version unresolved (${manualProfile.manualVersionLabel}). Confirm NAAC taxonomy before readiness sign-off.`
      : `${flaggedMetricsCount} metric(s) flagged for semantic metric-to-evidence mismatch; governance approvals cannot override mapping failures.`;
  } else if (docConflicts.length > 0) {
    finalStatus = 'ACTION REQUIRED — CONFLICTS / DVV DEVIATIONS DETECTED';
    finalJustification = `${docConflicts.length} contradiction(s) / significant DVV pre-vs-post deviation(s) detected. Governance approvals cannot override unresolved evidence conflicts.`;
  } else if (isUnsupported || (verifiedEvCount === 0 && partialEvCount === 0)) {
    finalStatus = 'INSUFFICIENT EVIDENCE';
    finalJustification = 'Not found in the uploaded document. Zero verifiable NAAC checkpoints could be confirmed in this file.';
  } else if (!hasCriticalFailure && scoreBreakdown.finalScore >= 80 && verifiedEvCount === totalEvCount && effHodValidated && effPrincipalValidated) {
    finalStatus = 'INTERNAL ESTIMATE: READY';
    finalJustification = 'All evaluated checkpoints verified against source pages with HOD and Principal approval. (Internal estimate only — NOT an official NAAC accreditation grade.)';
  } else if (!hasCriticalFailure && scoreBreakdown.finalScore >= 65 && verifiedEvCount >= Math.round(totalEvCount * 0.5)) {
    finalStatus = 'INTERNAL ESTIMATE: MOSTLY READY (PENDING APPROVALS/DOCS)';
    finalJustification = 'Core evidence found, but missing supporting artifacts or institutional sign-offs keep this from full readiness.';
  } else if (scoreBreakdown.finalScore >= 35 && (verifiedEvCount > 0 || partialEvCount > 0)) {
    finalStatus = 'INTERNAL ESTIMATE: PARTIALLY READY';
    finalJustification = 'SSR institutional responses extracted, but external supporting files ("View Document") or approvals remain pending verification.';
  }

  const reconciliationRows = scopedMetrics.map(m => ({
    met: `${m.metric_id} — ${m.title.slice(0, 42)}`,
    stat: m.reading_summary || m.evidence_status,
    bench: m.metric_type === 'QlM' ? 'Documented Narrative + Proofs' : 'Quantitative Data + Signed Annexures',
    status: m.evidence_status
  }));

  const limitations = [
    'All factual statements in this report are restricted strictly to the selected uploaded PDF document.',
    'Internal Evidence Readiness Index (0–100) and Internal Readiness Equivalent (0–4.0) use project-defined heuristic weights — NOT official NAAC accreditation grades or CGPA predictions.',
    'Recommendations are clearly labeled as suggested future actions, not existing institutional practices.',
    targetDoc.ocr_pages_count > 0
      ? `OCR was applied to ${targetDoc.ocr_pages_count} scanned/image page(s); verify extracted figures against original scans before official submission.`
      : 'All extracted text came from native PDF digital text streams; verify institutional signatures and linked external URLs separately.',
    `Institutional sign-off status — HOD: ${targetDoc.hod_validated ? `Approved (${targetDoc.hod_validated_by || 'Verified'})` : 'Pending'}, Principal: ${targetDoc.principal_validated ? `Approved (${targetDoc.principal_validated_by || 'Verified'})` : 'Pending'}.`
  ];

  const keyIndicatorDistribution = buildKeyIndicatorsFromMetrics(scopedMetrics);

  return {
    institution: effectiveInstitution,
    isSirt: false,
    documentId: targetDoc.id,
    documentName: targetDoc.original_name,
    pageCount: targetDoc.page_count,
    textPages: targetDoc.text_pages_count,
    ocrPages: targetDoc.ocr_pages_count,
    frameworkVersion: `${manualProfile.manualVersionLabel} — Criteria ${effectiveScope === 'ALL' ? '1 & 2' : effectiveScope}`,
    universityAffiliation: extractAffiliationFromPages(targetDoc),
    integrityHash: targetDoc.file_hash || 'Hash unavailable',
    isUnsupported,
    isDemo,
    hodValidated: effHodValidated,
    hodValidatedBy: effHodValidated ? (targetDoc.hod_validated_by || null) : null,
    principalValidated: effPrincipalValidated,
    principalValidatedBy: effPrincipalValidated ? (targetDoc.principal_validated_by || null) : null,
    metrics: scopedMetrics,
    criterion1Metrics,
    criterion2Metrics,
    allMetrics,
    criterionScope: effectiveScope,
    criterion1Marks,
    criterion2Marks,
    combinedMarks: criterion1Marks + criterion2Marks,
    readinessIndex: scoreBreakdown.finalScore,
    crGpa: scoreBreakdown.cgpa.toFixed(2),
    crGpaRaw: scoreBreakdown.cgpa,
    gradeEquivalent: getGradeLabel(scoreBreakdown.cgpa),
    readinessStatus: finalStatus,
    preFlightValidation: {
      passed: passedGates === preChecks.length && preChecks.length > 0,
      total_checks: preChecks.length,
      checks_passed: passedGates,
      checks: preChecks,
      validation_timestamp: new Date().toISOString(),
      audit_certificate_id: `DOC-${targetDoc.id}-${(targetDoc.file_hash || '00000000').slice(0, 8).toUpperCase()}`
    },
    factors: scoreBreakdown.components.map(c => ({
      name: c.name,
      weight: c.weightPercentage,
      raw: `${c.rawScore.toFixed(1)}%`,
      pts: `${c.weightedScore.toFixed(2)}`,
      basis: c.derivationDetails
    })),
    findingsCards,
    contradictionBox: docConflicts.length > 0
      ? {
        status: 'FLAGGED',
        headline: `${docConflicts.length} OPEN CONTRADICTION(S) DETECTED`,
        details: docConflicts.map(c => `${c.conflict_title}: ${c.discrepancy_details}`).join(' | '),
        color: '#dc2626'
      }
      : {
        status: 'PASS',
        headline: 'No Cross-Page Contradictions Detected',
        details: `Checked student counts, course counts, revision percentages, academic years, and governance claims across ${targetDoc.page_count} page(s). Zero conflicts flagged.`,
        color: '#16a34a'
      },
    reconciliationRows,
    gapCards,
    atrs,
    checklist,
    limitations,
    finalRecommendation: {
      status: finalStatus,
      justification: finalJustification
    },
    scoreComponents: scoreBreakdown.components,
    exactShapley,
    extendedProfileReconciliation: reconciliationRows,
    benchmarkComparisonData: keyIndicatorDistribution.map(k => ({
      name: k.name,
      score: Math.round((k.gradePoint / 4.0) * 100),
      benchmark: 75
    })),
    enrollmentTrendData: [],
    keyIndicatorDistribution,
    dvvVulnerabilityMatrix: docGaps.map(g => ({
      metric_id: g.metric_id,
      metric_title: g.title,
      dvv_risk: g.why_flagged_reason || g.description,
      severity: g.severity,
      required_artifact: g.missing_evidence || 'Official signed record'
    })),
    statutoryFrameworkExemptions: [],
    qualityGateChecks: storedGates
  };
}

export function runPreFlightValidation(institution: string, doc?: DocumentRecord): PreFlightValidationResult {
  return evaluateDocumentReport(institution, doc).preFlightValidation;
}

export function generateCsvReport(institution: string, documentId?: number, criterionScope: '1' | '2' | 'ALL' = 'ALL'): string {
  const targetDoc = documentId ? db.documents.find(d => d.id === documentId) : undefined;
  const data = evaluateDocumentReport(institution, targetDoc, undefined, criterionScope);

  const lines: string[] = [];
  lines.push('CAMPUSINSIGHT AI — DOCUMENT-GROUNDED NAAC READINESS REPORT (CSV)');
  lines.push(`Institution,${csvEscape(data.institution)}`);
  lines.push(`Target Document,${csvEscape(data.documentName)} (ID: ${data.documentId ?? 'None'}, Pages: ${data.pageCount})`);
  lines.push(`Affiliating University,${csvEscape(data.universityAffiliation)}`);
  lines.push(`Framework Scope,${csvEscape(data.frameworkVersion)}`);
  lines.push(`Generated At,${csvEscape(new Date().toISOString())}`);
  lines.push(`SHA-256 Hash,${csvEscape(data.integrityHash)}`);
  lines.push(`Disclaimer,${csvEscape('Internal Evidence Readiness Index (0-100) and Internal Readiness Equivalent (0-4.0) are project-defined heuristic estimates ONLY, NOT official NAAC accreditation scores or grades.')}`);
  lines.push('');

  lines.push('--- 1. EXECUTIVE SUMMARY ---');
  lines.push('Field,Value');
  lines.push(`Internal Readiness Index (0-100),${csvEscape(data.readinessIndex)}`);
  lines.push(`Internal Readiness Equivalent (0-4.0 Scale),${csvEscape(`${data.crGpa} (${data.gradeEquivalent})`)}`);
  lines.push(`Readiness Verdict,${csvEscape(data.readinessStatus)}`);
  lines.push(`HOD Validation,${csvEscape(data.hodValidated ? `Approved (${data.hodValidatedBy || 'Verified'})` : 'Pending')}`);
  lines.push(`Principal Validation,${csvEscape(data.principalValidated ? `Approved (${data.principalValidatedBy || 'Verified'})` : 'Pending')}`);
  lines.push(`Verified Metrics,${csvEscape(`${data.metrics.filter(m => m.evidence_status === 'VERIFIED').length} of ${data.metrics.length}`)}`);
  lines.push('');

  lines.push('--- 2. READINESS SCORE FORMULA (S = 0.35C + 0.25M + 0.20G + 0.10Q + 0.10K) ---');
  lines.push('Component,Weight,Raw Score,Weighted Points,Derivation');
  for (const f of data.factors) {
    lines.push([f.name, f.weight, f.raw, f.pts, f.basis].map(csvEscape).join(','));
  }
  lines.push('');

  lines.push('--- 3. METRIC-LEVEL VERIFIED EVIDENCE & SUGGESTED RECOMMENDATIONS ---');
  lines.push('Metric ID,Sub-Criterion,Type,Weightage,Status,Source Page,Est. NAAC GP,Evidence Confidence,Source Evidence (Verbatim Quote),AI Analysis,Suggested Future Action (Not Existing Practice)');
  for (const m of data.metrics) {
    lines.push([
      m.metric_id,
      m.sub_criterion,
      m.metric_type,
      m.weightage,
      m.evidence_status,
      m.page_number_display,
      m.grade_point !== null && m.grade_point !== undefined ? m.grade_point.toFixed(1) : 'N/A',
      m.ai_confidence,
      m.source_evidence_quote,
      m.campusinsight_analysis,
      m.recommendation
    ].map(csvEscape).join(','));
  }
  lines.push('');

  lines.push('--- 4. QUALITY GATE CHECKS ---');
  lines.push('Check Name,Category,Status,Details');
  for (const c of data.preFlightValidation.checks) {
    lines.push([c.check_name, c.category, c.status, c.details].map(csvEscape).join(','));
  }
  lines.push('');

  lines.push('--- 5. CONTRADICTION AUDIT ---');
  lines.push('Status,Headline,Details');
  lines.push([data.contradictionBox.status, data.contradictionBox.headline, data.contradictionBox.details].map(csvEscape).join(','));
  lines.push('');

  lines.push('--- 6. LIMITATIONS & DISCLAIMER ---');
  lines.push('Item,Description');
  data.limitations.forEach((lim, i) => lines.push(`${i + 1},${csvEscape(lim)}`));

  return lines.join('\n');
}

export function renderAccreditationPdf(data: EvaluatedReportData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const pdf = new PDFDocument({
        margin: 36,
        size: 'A4',
        autoFirstPage: true,
        bufferPages: true
      });
      const buffers: Buffer[] = [];
      pdf.on('data', chunk => buffers.push(chunk));
      pdf.on('end', () => resolve(Buffer.concat(buffers)));
      pdf.on('error', reject);

      const LEFT = 36;
      const WIDTH = 523;
      const BOTTOM = 770;
      let y = 36;

      const drawTopBar = (title: string, subtitle: string) => {
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(13).text(title, LEFT, 36, { width: WIDTH });
        pdf.fillColor('#475569').font('Helvetica').fontSize(7.5).text(subtitle, LEFT, pdf.y + 2, { width: WIDTH, lineGap: 1 });
        const lineY = pdf.y + 5;
        pdf.rect(LEFT, lineY, WIDTH, 2).fill('#1d4ed8');
        y = lineY + 10;
      };

      const ensureSpace = (needed: number, headerTitle = 'CampusInsight AI — Continued Analysis', headerSub?: string) => {
        if (y + needed > BOTTOM) {
          pdf.addPage();
          drawTopBar(headerTitle, headerSub || `${data.institution} | Document: ${data.documentName}`);
        }
      };

      // PAGE 1: Executive Header & Summary
      drawTopBar(
        'CampusInsight AI — Document-Grounded NAAC Readiness Report',
        `${data.institution}  |  Source PDF: ${data.documentName} (${data.pageCount} pages; ${data.textPages} digital, ${data.ocrPages} OCR)  |  Scope: Criteria ${data.criterionScope === 'ALL' ? '1 & 2' : data.criterionScope}`
      );

      // Disclaimer Banner
      pdf.rect(LEFT, y, WIDTH, 28).fillAndStroke('#fffbeb', '#fde68a');
      pdf.fillColor('#92400e').font('Helvetica-Bold').fontSize(6.5).text(
        'DISCLAIMER: Internal Evidence Readiness Index (0-100) and Internal Readiness Equivalent (0-4.0) use project-defined heuristic weights (0.35C+0.25M+0.20G+0.10Q+0.10K) and are NOT official NAAC grades or CGPA predictions. All facts below are strictly sourced from the uploaded document. Recommendations are suggested future actions.',
        LEFT + 8, y + 5, { width: WIDTH - 16, lineGap: 1.2 }
      );
      y += 35;

      // Summary KPI Boxes
      const kpiW = (WIDTH - 24) / 4;
      const kpis = [
        { label: 'INTERNAL READINESS', val: `${data.readinessIndex.toFixed(1)} / 100`, sub: data.gradeEquivalent, color: '#1d4ed8' },
        { label: 'INTERNAL READINESS EQ.', val: `${data.crGpa} / 4.00`, sub: '0-4 Scale (Not Official NAAC)', color: '#0f766e' },
        { label: 'VERIFIED METRICS', val: `${data.metrics.filter(m => m.evidence_status === 'VERIFIED').length} / ${data.metrics.length}`, sub: `${data.metrics.filter(m => m.evidence_status === 'PARTIALLY_VERIFIED').length} Partial | ${data.metrics.filter(m => m.evidence_status === 'CONFLICTING').length} Conflict | ${data.metrics.filter(m => m.evidence_status === 'MISSING').length} Missing`, color: '#15803d' },
        { label: 'QUALITY GATES', val: `${data.preFlightValidation.checks_passed} / ${data.preFlightValidation.total_checks}`, sub: data.preFlightValidation.passed ? 'All Passed' : 'Review Required', color: data.preFlightValidation.passed ? '#15803d' : '#b45309' }
      ];
      kpis.forEach((k, idx) => {
        const bx = LEFT + idx * (kpiW + 8);
        pdf.rect(bx, y, kpiW, 46).fillAndStroke('#f8fafc', '#cbd5e1');
        pdf.rect(bx, y, kpiW, 3).fill(k.color);
        pdf.fillColor('#64748b').font('Helvetica-Bold').fontSize(6).text(k.label, bx + 7, y + 8, { width: kpiW - 14 });
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(12).text(k.val, bx + 7, y + 18, { width: kpiW - 14 });
        pdf.fillColor('#475569').font('Helvetica').fontSize(6).text(k.sub, bx + 7, y + 34, { width: kpiW - 14 });
      });
      y += 56;

      // Verdict & Coordinator Key Takeaway Box
      const verdictBg = data.finalRecommendation.status.includes('READY') && !data.finalRecommendation.status.includes('NOT') && !data.finalRecommendation.status.includes('PARTIALLY')
        ? '#f0fdf4'
        : '#fef2f2';
      const verdictBorder = verdictBg === '#f0fdf4' ? '#86efac' : '#fecaca';
      pdf.rect(LEFT, y, WIDTH, 44).fillAndStroke(verdictBg, verdictBorder);
      pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.4).text(`VERDICT: ${pdfSafe(data.finalRecommendation.status)}`, LEFT + 10, y + 6, { width: WIDTH - 20 });
      pdf.fillColor('#334155').font('Helvetica').fontSize(7.0).text(pdfSafe(data.finalRecommendation.justification), LEFT + 10, y + 18, { width: WIDTH - 20, lineGap: 1.2 });
      pdf.fillColor('#64748b').font('Helvetica').fontSize(6.2).text(
        `SHA-256: ${data.integrityHash.slice(0, 24)}...  |  Affiliation: ${pdfSafe(data.universityAffiliation)}  |  Generated: ${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC`,
        LEFT + 10, y + 32, { width: WIDTH - 20, ellipsis: true }
      );
      y += 50;

      // Single-Read Executive Next-Step Callout
      const verifiedCount = data.metrics.filter(m => m.evidence_status === 'VERIFIED').length;
      const pendingApprovals = (!data.hodValidated ? ['HOD (+10 pts)'] : []).concat(!data.principalValidated ? ['Principal (+10 pts)'] : []);
      const nextActionSummary = data.gapCards.length > 0
        ? `Priority Gaps (${data.gapCards.length}): Fix ${data.gapCards.slice(0, 3).map(g => cleanExcerpt(g.title, 36)).join('; ')}${pendingApprovals.length ? ` | Governance: Awaiting ${pendingApprovals.join(' & ')}` : ''}.`
        : (pendingApprovals.length > 0
          ? `All ${verifiedCount}/${data.metrics.length} metrics verified in this PDF. Immediate Next Step: Complete ${pendingApprovals.join(' and ')} sign-off in Approval Workflow to remove the -${(!data.hodValidated && !data.principalValidated ? '20.0' : '10.0')} Governance gap and achieve READY status.`
          : `All ${verifiedCount}/${data.metrics.length} metrics verified and signed off by HOD & Principal. Keep cited registers ready for peer-team inspection.`);
      pdf.font('Helvetica').fontSize(6.8);
      const takeawayH = Math.max(26, pdf.heightOfString(nextActionSummary, { width: WIDTH - 20, lineGap: 1.2 }) + 16);
      pdf.rect(LEFT, y, WIDTH, takeawayH).fillAndStroke('#eff6ff', '#bfdbfe');
      pdf.fillColor('#1e40af').font('Helvetica-Bold').fontSize(6.8).text('WHAT TO DO NEXT (COORDINATOR SUMMARY):', LEFT + 10, y + 5, { width: WIDTH - 20 });
      pdf.fillColor('#1e293b').font('Helvetica').fontSize(6.8).text(nextActionSummary, LEFT + 10, y + 15, { width: WIDTH - 20, lineGap: 1.2 });
      y += takeawayH + 10;

      // Deterministic 5-Factor Scoring + Exact 32-Subset Shapley Table + Visual Diverging Bars
      pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('1. Readiness Score Breakdown & Exact 32-Subset Shapley Attribution', LEFT, y);
      y += 13;
      const baseVal = Number(data.exactShapley?.base_value ?? 50);
      const posBoost = Number(data.exactShapley?.total_positive_boost ?? 0);
      const negPen = Number(data.exactShapley?.total_negative_penalty ?? 0);
      const predScore = Number(data.exactShapley?.predicted_score ?? data.readinessIndex);
      const govMissingMax = (!data.hodValidated && !data.principalValidated) ? 20 : (!data.hodValidated || !data.principalValidated ? 10 : 0);
      const shapSubText = `Heuristic Formula: 0.35C+0.25M+0.20G+0.10Q+0.10K | SHAP: Base(${baseVal.toFixed(1)}) + Boost(+${posBoost.toFixed(2)}) - Gap(-${negPen.toFixed(2)}) = ${predScore.toFixed(1)} (32 subsets, err=${data.exactShapley?.efficiency_error ?? 0}) | Gov: ${govMissingMax} pts to max`;
      pdf.fillColor('#475569').font('Helvetica').fontSize(6.2);
      const shapSubH = pdf.heightOfString(shapSubText, { width: WIDTH, lineGap: 1 });
      pdf.text(shapSubText, LEFT, y, { width: WIDTH, lineGap: 1 });
      y += Math.max(12, shapSubH + 4);

      pdf.rect(LEFT, y, WIDTH, 15).fill('#0f172a');
      pdf.fillColor('#ffffff').font('Helvetica-Bold').fontSize(6.4);
      pdf.text('Readiness Factor', LEFT + 6, y + 4.5, { width: 155 });
      pdf.text('Wt.', LEFT + 162, y + 4.5, { width: 32, align: 'center' });
      pdf.text('Raw Score', LEFT + 196, y + 4.5, { width: 52, align: 'center' });
      pdf.text('Weighted', LEFT + 250, y + 4.5, { width: 50, align: 'center' });
      pdf.text(`Impact vs ${baseVal.toFixed(0)}% Base`, LEFT + 305, y + 4.5, { width: 135, align: 'center' });
      pdf.text('SHAP Pts', LEFT + 445, y + 4.5, { width: 72, align: 'right' });
      y += 15;

      const shapContribs: any[] = data.exactShapley?.feature_contributions || [];
      const maxAbsPhi = Math.max(20, ...shapContribs.map(sc => Math.abs(Number(sc?.shap_value || 0))));
      data.factors.forEach((f, idx) => {
        const sc = shapContribs[idx];
        const phiVal = sc ? Number(sc.shap_value || 0) : 0;
        const isPos = phiVal >= 0;
        pdf.rect(LEFT, y, WIDTH, 17).fillAndStroke(idx % 2 === 0 ? '#ffffff' : '#f8fafc', '#e2e8f0');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(6.6).text(pdfSafe(f.name), LEFT + 6, y + 5, { width: 155 });
        pdf.font('Helvetica').fillColor('#334155').text(f.weight, LEFT + 162, y + 5, { width: 32, align: 'center' });
        pdf.text(f.raw, LEFT + 196, y + 5, { width: 52, align: 'center' });
        pdf.text(f.pts, LEFT + 250, y + 5, { width: 50, align: 'center' });

        // Visual diverging bar centered at xCenter inside [LEFT + 312 .. LEFT + 432]
        const barCenter = LEFT + 372;
        const halfBarW = 54;
        const barY = y + 5;
        const barH = 7;
        pdf.rect(barCenter - halfBarW, barY, halfBarW * 2, barH).fill('#f1f5f9');
        const fillW = Math.min(halfBarW, (Math.abs(phiVal) / maxAbsPhi) * halfBarW);
        if (fillW > 0.5) {
          if (isPos) {
            pdf.rect(barCenter, barY, fillW, barH).fill('#10b981');
          } else {
            pdf.rect(barCenter - fillW, barY, fillW, barH).fill('#e11d48');
          }
        }
        pdf.rect(barCenter - 0.5, barY - 1, 1, barH + 2).fill('#475569');

        const phiStr = `${isPos ? '+' : ''}${phiVal.toFixed(2)} pts`;
        pdf.font('Helvetica-Bold').fillColor(isPos ? '#15803d' : '#dc2626').text(phiStr, LEFT + 445, y + 5, { width: 72, align: 'right' });
        y += 17;
      });
      y += 12;

      // Metric Overview Table
      if (data.metrics.length > 0) {
        ensureSpace(46, '2. Metric-Level Evidence Coverage Table');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('2. Metric-Level Evidence Coverage Matrix', LEFT, y);
        y += 14;
        pdf.rect(LEFT, y, WIDTH, 14).fill('#0f172a');
        pdf.fillColor('#ffffff').font('Helvetica-Bold').fontSize(6.2);
        pdf.text('Metric', LEFT + 4, y + 4, { width: 34 });
        pdf.text('Title', LEFT + 42, y + 4, { width: 205 });
        pdf.text('Source Page', LEFT + 252, y + 4, { width: 65 });
        pdf.text('Status', LEFT + 322, y + 4, { width: 95 });
        pdf.text('Conf.', LEFT + 420, y + 4, { width: 40, align: 'center' });
        pdf.text('Est. GP', LEFT + 465, y + 4, { width: 52, align: 'right' });
        y += 14;

        data.metrics.forEach((m, idx) => {
          ensureSpace(16, '2. Metric-Level Evidence Coverage Table (cont.)');
          const statusColor = m.evidence_status === 'VERIFIED' ? '#15803d'
            : (m.evidence_status === 'PARTIALLY_VERIFIED' ? '#b45309' : '#dc2626');
          pdf.rect(LEFT, y, WIDTH, 15).fillAndStroke(idx % 2 === 0 ? '#ffffff' : '#f8fafc', '#e2e8f0');
          pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(6.1).text(m.metric_id, LEFT + 4, y + 4, { width: 34 });
          pdf.font('Helvetica').fillColor('#1e293b').text(m.title, LEFT + 42, y + 4, { width: 205, height: 10, ellipsis: true });
          pdf.fillColor('#475569').text(m.page_number_display, LEFT + 252, y + 4, { width: 65, height: 10, ellipsis: true });
          pdf.font('Helvetica-Bold').fillColor(statusColor).text(m.evidence_status, LEFT + 322, y + 4, { width: 95, height: 10, ellipsis: true });
          pdf.font('Helvetica').fillColor('#334155').text(m.ai_confidence, LEFT + 420, y + 4, { width: 40, align: 'center' });
          pdf.font('Helvetica-Bold').fillColor('#0f172a').text(m.grade_point !== null && m.grade_point !== undefined ? `${m.grade_point.toFixed(1)}/4.0` : 'N/A', LEFT + 465, y + 4, { width: 52, align: 'right' });
          y += 15;
        });
        y += 14;
      }

      // Section 3: Coordinator-Friendly Stacked Evidence / Analysis / Recommendation Cards
      if (data.findingsCards.length > 0) {
        ensureSpace(155, 'CampusInsight AI — Sub-Criterion Evidence & Recommendations');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('3. Evidence Readings, Analysis & Coordinator Recommendations (Sub-Criterion View)', LEFT, y);
        y += 14;

        for (const card of data.findingsCards) {
          const srcText = pdfSafeMultiline(card.source || 'Not found in the uploaded document.');
          const anaText = pdfSafe(card.analysis || 'Insufficient Evidence.');
          const recText = pdfSafeMultiline(card.recommendation || 'Not found in the uploaded document.');

          pdf.font('Helvetica').fontSize(6.9);
          const hSrc = pdf.heightOfString(srcText, { width: WIDTH - 116, lineGap: 1.3 });
          const hAna = pdf.heightOfString(anaText, { width: WIDTH - 116, lineGap: 1.3 });
          const hRec = pdf.heightOfString(recText, { width: WIDTH - 116, lineGap: 1.35 });
          const cardH = 24 + hSrc + hAna + hRec + 28;

          ensureSpace(Math.min(cardH + 10, BOTTOM - 65), '3. Sub-Criterion Evidence & Recommendations (cont.)');
          const topY = y;
          pdf.rect(LEFT, topY, WIDTH, cardH).fillAndStroke('#ffffff', '#cbd5e1');
          pdf.rect(LEFT, topY, WIDTH, 19).fill('#f1f5f9');
          pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(7.6).text(pdfSafe(card.heading), LEFT + 8, topY + 5, { width: WIDTH - 130, height: 12, ellipsis: true });
          pdf.fillColor(card.statusColor).font('Helvetica-Bold').fontSize(6.8).text(card.statusText, LEFT + WIDTH - 120, topY + 5.5, { width: 112, align: 'right' });

          let ry = topY + 24;
          pdf.fillColor('#1d4ed8').font('Helvetica-Bold').fontSize(6.5).text('[SOURCE EVIDENCE]:', LEFT + 8, ry, { width: 98 });
          pdf.fillColor('#1e293b').font('Helvetica').fontSize(6.9).text(srcText, LEFT + 108, ry, { width: WIDTH - 116, lineGap: 1.3 });
          ry += hSrc + 6;

          pdf.fillColor('#475569').font('Helvetica-Bold').fontSize(6.5).text('[AI ANALYSIS]:', LEFT + 8, ry, { width: 98 });
          pdf.fillColor('#334155').font('Helvetica').fontSize(6.9).text(anaText, LEFT + 108, ry, { width: WIDTH - 116, lineGap: 1.3 });
          ry += hAna + 6;

          pdf.fillColor('#15803d').font('Helvetica-Bold').fontSize(6.5).text('[RECOMMENDATIONS]:', LEFT + 8, ry, { width: 98 });
          pdf.fillColor('#0f172a').font('Helvetica').fontSize(6.9).text(recText, LEFT + 108, ry, { width: WIDTH - 116, lineGap: 1.35 });

          y = topY + cardH + 8;
        }
      }

      // Section 4: Contradiction Audit & Quality Gates
      ensureSpace(90, '4. Contradiction Audit & Quality Gate Checks');
      pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('4. Contradiction Audit & Quality Gate Verification', LEFT, y);
      y += 14;
      pdf.rect(LEFT, y, WIDTH, 34).fillAndStroke(data.contradictionBox.status === 'PASS' ? '#f0fdf4' : '#fef2f2', data.contradictionBox.status === 'PASS' ? '#86efac' : '#fecaca');
      pdf.fillColor(data.contradictionBox.color).font('Helvetica-Bold').fontSize(7.2).text(data.contradictionBox.headline, LEFT + 8, y + 6, { width: WIDTH - 16 });
      pdf.fillColor('#334155').font('Helvetica').fontSize(6.3).text(data.contradictionBox.details, LEFT + 8, y + 17, { width: WIDTH - 16, height: 14, ellipsis: true });
      y += 42;

      for (const chk of data.preFlightValidation.checks) {
        ensureSpace(17, '4. Quality Gate Checks (cont.)');
        const cColor = chk.status === 'PASS' ? '#15803d' : '#b45309';
        pdf.rect(LEFT, y, WIDTH, 15.5).fillAndStroke('#ffffff', '#e2e8f0');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(6.5).text(pdfSafe(chk.check_name), LEFT + 6, y + 4.2, { width: 155, height: 10, ellipsis: true });
        pdf.fillColor(cColor).font('Helvetica-Bold').fontSize(6.4).text(chk.status, LEFT + 164, y + 4.2, { width: 42 });
        pdf.fillColor('#475569').font('Helvetica').fontSize(6.4).text(pdfSafe(chk.details), LEFT + 210, y + 4.2, { width: WIDTH - 216, height: 10, ellipsis: true });
        y += 16;
      }
      y += 12;

      // Section 5: Verification Checklist (checked ONLY if verified in document!)
      if (data.checklist.length > 0) {
        ensureSpace(60, '5. Evidence Binder Checklist');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('5. Evidence Binder Verification Checklist', LEFT, y);
        y += 13;
        for (const item of data.checklist) {
          ensureSpace(13, '5. Evidence Binder Verification Checklist (cont.)');
          pdf.rect(LEFT + 4, y + 1.5, 7, 7).stroke(item.checked ? '#16a34a' : '#94a3b8');
          if (item.checked) {
            pdf.save();
            pdf.moveTo(LEFT + 5.6, y + 5).lineTo(LEFT + 7.2, y + 7).lineTo(LEFT + 9.8, y + 2.8).lineWidth(1.1).stroke('#16a34a');
            pdf.restore();
          }
          pdf.fillColor(item.checked ? '#1e293b' : '#64748b').font('Helvetica').fontSize(6.3).text(item.label, LEFT + 16, y + 1, { width: WIDTH - 20 });
          y += 12;
        }
        y += 10;
      }

      // Section 6: Limitations & Real Institutional Sign-off Status
      ensureSpace(115, '6. Limitations & Sign-Off Status');
      pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text('6. Analysis Limitations & Approval Status', LEFT, y);
      y += 13;
      data.limitations.forEach((lim, idx) => {
        pdf.font('Helvetica').fontSize(6.4);
        const lh = pdf.heightOfString(`${idx + 1}. ${lim}`, { width: WIDTH - 10, lineGap: 1 });
        ensureSpace(lh + 4);
        pdf.fillColor('#334155').text(`${idx + 1}. ${lim}`, LEFT + 4, y, { width: WIDTH - 10, lineGap: 1 });
        y += lh + 3;
      });
      y += 10;

      const sigW = (WIDTH - 20) / 3;
      const signOffs = [
        { role: 'Faculty Uploader', status: data.documentId ? `Document #${data.documentId} Submitted` : 'Not Submitted', color: '#334155' },
        { role: 'Head of Department (HOD)', status: data.hodValidated ? `Approved: ${data.hodValidatedBy || 'HOD'}` : 'Pending HOD Validation', color: data.hodValidated ? '#15803d' : '#b45309' },
        { role: 'Principal / IQAC', status: data.principalValidated ? `Approved: ${data.principalValidatedBy || 'Principal'}` : 'Pending Principal Approval', color: data.principalValidated ? '#15803d' : '#b45309' }
      ];
      signOffs.forEach((s, idx) => {
        const sx = LEFT + idx * (sigW + 10);
        pdf.rect(sx, y, sigW, 46).fillAndStroke('#f8fafc', '#cbd5e1');
        pdf.fillColor('#0f172a').font('Helvetica-Bold').fontSize(7).text(s.role, sx + 8, y + 7, { width: sigW - 16 });
        pdf.fillColor(s.color).font('Helvetica-Bold').fontSize(6.2).text(s.status, sx + 8, y + 20, { width: sigW - 16 });
        pdf.fillColor('#94a3b8').font('Helvetica').fontSize(5.8).text('Signature: _____________________', sx + 8, y + 34, { width: sigW - 16 });
      });

      // Footers across all pages
      const range = pdf.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        pdf.switchToPage(i);
        const prevBottom = pdf.page.margins.bottom;
        pdf.page.margins.bottom = 0;
        pdf.rect(LEFT, 788, WIDTH, 0.75).fill('#e2e8f0');
        pdf.fontSize(6.6).font('Helvetica').fillColor('#64748b').text(
          `CampusInsight AI — Strictly Document-Grounded Internal Readiness Report  |  Page ${i + 1} of ${range.count}  |  Source Doc ID: ${data.documentId ?? 'N/A'}`,
          LEFT, 794, { align: 'center', width: WIDTH, lineBreak: false }
        );
        pdf.page.margins.bottom = prevBottom;
      }

      pdf.end();
    } catch (err) {
      reject(err);
    }
  });
}

export function generatePdfReport(
  institutionOrData: string | EvaluatedReportData,
  doc?: DocumentRecord,
  criterionScope: '1' | '2' | 'ALL' = 'ALL'
): Promise<Buffer> {
  const data: EvaluatedReportData = (typeof institutionOrData === 'object' && institutionOrData !== null && 'metrics' in institutionOrData)
    ? (institutionOrData as EvaluatedReportData)
    : evaluateDocumentReport(
      typeof institutionOrData === 'string' ? institutionOrData : 'Not found in the uploaded document.',
      doc,
      undefined,
      criterionScope
    );
  return renderAccreditationPdf(data);
}
