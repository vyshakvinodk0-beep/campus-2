/**
 * CampusInsight AI - 10 Deterministic Regression Tests
 * Evidence Integrity & Anti-Hallucination Verification Suite
 */

import { HardVerifiedGate, ConsistencyValidator, EvidenceRegistryItem, buildRegistryFromPipeline } from './evidenceRegistry';
import { calculateDeterministicScore, db } from './db';
import { generateCsvReport, evaluateDocumentReport } from './reports';
import { detectNaacManualProfile, getScopedKnowledgeBase, computeExactShapley } from './agenticPipeline';

let passedCount = 0;
let totalCount = 0;

function assert(condition: boolean, testName: string, failureDetails?: string) {
  totalCount++;
  if (condition) {
    console.log(`[PASS] Test ${totalCount}: ${testName}`);
    passedCount++;
  } else {
    console.error(`[FAIL] Test ${totalCount}: ${testName}`);
    if (failureDetails) {
      console.error(`       Details: ${failureDetails}`);
    }
  }
}

console.log('===============================================================');
console.log(' CAMPUSINSIGHT AI — DETERMINISTIC REGRESSION TEST SUITE');
console.log('===============================================================\n');

// -----------------------------------------------------------------
// Test 1: Empty document / no matches
// -----------------------------------------------------------------
const item1: Partial<EvidenceRegistryItem> = {
  metric_id: '1.1.1',
  artifact_found: false,
  exact_page_exists: false,
  page_number: null,
  extracted_text: '',
  authenticity_status: 'GENUINE',
  evidence_strength: 0
};
const eval1 = HardVerifiedGate.evaluate(item1);
assert(
  eval1.final_status === 'NOT_VERIFIED' && !eval1.passes_gate,
  'Empty document / no matches yields NOT_VERIFIED',
  `Got: ${eval1.final_status}, passes_gate: ${eval1.passes_gate}`
);

// -----------------------------------------------------------------
// Test 2: Demo / synthetic document
// -----------------------------------------------------------------
const item2: Partial<EvidenceRegistryItem> = {
  metric_id: '1.1.2',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 4,
  extracted_text: 'Board of Studies meeting held on May 14, 2024. Resolution 1: Revised 24.3% of core syllabus.',
  authenticity_status: 'DEMONSTRATION',
  evidence_strength: 5,
  source_supports_claim: true,
  metric_link_exists: true
};
const eval2 = HardVerifiedGate.evaluate(item2);
assert(
  eval2.final_status === 'DEMONSTRATION_ONLY' && !eval2.passes_gate,
  'Demonstration document cannot produce VERIFIED evidence (returns DEMONSTRATION_ONLY)',
  `Got: ${eval2.final_status}`
);

// -----------------------------------------------------------------
// Test 3: Institutional claim without concrete documentary artifact
// -----------------------------------------------------------------
const item3: Partial<EvidenceRegistryItem> = {
  metric_id: '1.1.1',
  artifact_found: false,
  artifact_identifiable: false,
  exact_page_exists: true,
  page_number: 2,
  extracted_text: 'The institution has updated its curriculum to align with PO-CO outcomes across all programs.',
  authenticity_status: 'GENUINE',
  evidence_strength: 2,
  source_supports_claim: true,
  metric_link_exists: true
};
const eval3 = HardVerifiedGate.evaluate(item3);
assert(
  eval3.final_status === 'NOT_VERIFIED' && !eval3.passes_gate,
  'Institutional claim without documentary artifact returns NOT_VERIFIED',
  `Got: ${eval3.final_status}`
);

// -----------------------------------------------------------------
// Test 4: Missing or invalid source page number
// -----------------------------------------------------------------
const item4: Partial<EvidenceRegistryItem> = {
  metric_id: '1.2.1',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: false,
  page_number: null,
  extracted_text: 'Academic Council notification AC/2024/01 dated 12-06-2024 approving CBCS elective regulations.',
  authenticity_status: 'GENUINE',
  evidence_strength: 4,
  source_supports_claim: true,
  metric_link_exists: true
};
const eval4 = HardVerifiedGate.evaluate(item4);
assert(
  eval4.final_status === 'NOT_VERIFIED' && !eval4.passes_gate,
  'Missing page number returns NOT_VERIFIED',
  `Got: ${eval4.final_status}`
);

// -----------------------------------------------------------------
// Test 5: Fully grounded, verified artifact with dates and resolution
// -----------------------------------------------------------------
const item5: Partial<EvidenceRegistryItem> = {
  metric_id: '1.1.2',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 4,
  extracted_text: 'Board of Studies meeting held on May 14, 2024. Resolution No. 2: Approved comparative syllabus delta matrix showing 24.3% revision.',
  authenticity_status: 'GENUINE',
  evidence_strength: 5,
  source_supports_claim: true,
  metric_link_exists: true,
  conflict_detected: false
};
const eval5 = HardVerifiedGate.evaluate(item5);
assert(
  eval5.final_status === 'VERIFIED' && eval5.passes_gate,
  'Grounded genuine artifact with resolution and valid page passes gate as VERIFIED',
  `Got: ${eval5.final_status}`
);

// -----------------------------------------------------------------
// Test 6: Contradictory evidence (conflict flagged)
// -----------------------------------------------------------------
const item6: Partial<EvidenceRegistryItem> = {
  metric_id: '1.1.2',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 5,
  extracted_text: 'Official notice states no revision was carried out during academic year 2023-24.',
  authenticity_status: 'GENUINE',
  evidence_strength: 4,
  source_supports_claim: true,
  metric_link_exists: true,
  conflict_detected: true
};
const eval6 = HardVerifiedGate.evaluate(item6);
assert(
  eval6.final_status === 'CONFLICTING' && !eval6.passes_gate,
  'Conflicting evidence is flagged as CONFLICTING and blocked from VERIFIED',
  `Got: ${eval6.final_status}`
);

// -----------------------------------------------------------------
// Test 7: Weak evidence (strength <= 1)
// -----------------------------------------------------------------
const item7: Partial<EvidenceRegistryItem> = {
  metric_id: '1.3.1',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 3,
  extracted_text: 'Brief casual mention of environmental studies seminar in department newsletter dated 2024.',
  authenticity_status: 'GENUINE',
  evidence_strength: 1,
  source_supports_claim: true,
  metric_link_exists: true
};
const eval7 = HardVerifiedGate.evaluate(item7);
assert(
  eval7.final_status === 'NOT_VERIFIED' && !eval7.passes_gate,
  'Weak evidence (strength <= 1) returns NOT_VERIFIED',
  `Got: ${eval7.final_status}`
);

// -----------------------------------------------------------------
// Test 8: Moderate evidence (strength = 2 or 3)
// -----------------------------------------------------------------
const item8: Partial<EvidenceRegistryItem> = {
  metric_id: '1.3.2',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 6,
  extracted_text: 'Circular dated 10-01-2024 listing value-added course offerings, but attendance register is pending signature.',
  authenticity_status: 'GENUINE',
  evidence_strength: 3,
  source_supports_claim: true,
  metric_link_exists: true
};
const eval8 = HardVerifiedGate.evaluate(item8);
assert(
  eval8.final_status === 'PARTIALLY_VERIFIED' && !eval8.passes_gate,
  'Moderate evidence (strength 2-3) returns PARTIALLY_VERIFIED',
  `Got: ${eval8.final_status}`
);

// -----------------------------------------------------------------
// Test 9: ConsistencyValidator detects invalid page on VERIFIED item
// -----------------------------------------------------------------
const badRegistryItem: EvidenceRegistryItem = {
  evidence_id: 'EV-TEST-1',
  document_id: 1,
  document_name: 'test.pdf',
  page_number: 0, // Invalid!
  metric_id: '1.1.1',
  artifact_type: 'BOS Minutes',
  expected_artifact: 'BOS Minutes',
  found_artifact: 'BOS Minutes',
  claim_text: 'Claim',
  extracted_text: 'Extracted text',
  artifact_found: true,
  artifact_identifiable: true,
  source_supports_claim: true,
  authenticity_status: 'GENUINE',
  exact_page_exists: false,
  metric_link_exists: true,
  conflict_detected: false,
  confidence: 90,
  llm_proposed_status: 'VERIFIED',
  backend_verified_status: 'VERIFIED', // Improperly marked VERIFIED with invalid page 0
  human_verification_required: false,
  evidence_strength: 5,
  provenance_type: 'PRIMARY_ARTIFACT'
};
const validatorCheck = ConsistencyValidator.check([badRegistryItem], 50, 1);
assert(
  !validatorCheck.valid && validatorCheck.errors.length > 0,
  'ConsistencyValidator catches invalid page on VERIFIED item',
  `Expected errors, got: ${JSON.stringify(validatorCheck.errors)}`
);

// -----------------------------------------------------------------
// Test 10: Score calculation default params return 0.0, NOT 82.0
// -----------------------------------------------------------------
const emptyScoreBreakdown = calculateDeterministicScore({});
assert(
  emptyScoreBreakdown.completeness === 0.0 && emptyScoreBreakdown.relevance === 0.0 && emptyScoreBreakdown.finalScore === 0.0,
  'calculateDeterministicScore({}) defaults to 0.0 completeness and 0.0 final score',
  `Got completeness: ${emptyScoreBreakdown.completeness}, relevance: ${emptyScoreBreakdown.relevance}, finalScore: ${emptyScoreBreakdown.finalScore}`
);

// -----------------------------------------------------------------
// Test 11: Zero Induced False Data in Generated Reports
// -----------------------------------------------------------------
const csvOutput = generateCsvReport('Test Engineering Institute');
const containsFakeNumbers = csvOutput.includes('536 students') || csvOutput.includes('Option C');
const containsMockInstitute = csvOutput.includes('Buniadpur Mahavidyalaya') || csvOutput.includes('Sagar Institute');
assert(
  !containsFakeNumbers && !containsMockInstitute,
  'Generated report contains zero induced false data or hardcoded mock names',
  `Found fake numbers: ${containsFakeNumbers}, found mock institute: ${containsMockInstitute}`
);

// -----------------------------------------------------------------
// Test 12: reverifyDocumentGrounding produces honest score, not 100%
// -----------------------------------------------------------------
const auditResult = db.reverifyDocumentGrounding();
assert(
  auditResult.overall_readiness_pct <= 50,
  'reverifyDocumentGrounding evaluates honest scores from actual evidence without false 100% inflation',
  `Got readiness index: ${auditResult.overall_readiness_pct}%`
);

// -----------------------------------------------------------------
// Test 13: NAAC Manual Detection differentiates Pre-2020 Affiliated, Revised Affiliated, Autonomous & Ambiguous
// -----------------------------------------------------------------
const pre2020Profile = detectNaacManualProfile(
  'Affiliated to APJ Abdul Kalam Technological University (KTU). 1.1.2 Number of certificate/diploma program introduced. 1.2.1 Percentage of new Courses introduced. 1.2.2 Percentage of programs in which Choice Based Credit System (CBCS). 1.3.2 Number of value added courses. 2.1.1 Average percentage of students from other States and Countries. 2.1.2 Average Enrollment percentage. 2.6.2 Attainment of program outcomes. 2.6.3 Average pass percentage of Students.'
);
const revisedAffProfile = detectNaacManualProfile(
  'Affiliated to Anna University. 1.2.1 Number of certificate/value added courses offered. 1.2.2 Percentage of students enrolled in certificate courses. 1.3.2 Percentage of students undertaking project work. 2.1.1 Enrolment percentage. 2.1.2 Percentage of seats filled against seats reserved. 2.6.2 Pass percentage of final year students.'
);
const autoProfile = detectNaacManualProfile(
  'XYZ Autonomous College is an autonomous college. 1.1.2 Percentage of programmes where syllabus revision was carried out. 1.1.3 Average percentage of courses having focus on employability entrepreneurship. 1.2.2 Choice Based Credit System.'
);
const ambigProfile = detectNaacManualProfile('This short general campus policy handbook describes student discipline rules only.');
assert(
  pre2020Profile.manualFamily === 'AFFILIATED_PRE2020_RAF' &&
  !pre2020Profile.requiresManualConfirmation &&
  revisedAffProfile.manualFamily === 'AFFILIATED_REVISED_RAF' &&
  autoProfile.manualFamily === 'AUTONOMOUS_COLLEGE_UNIVERSITY' &&
  ambigProfile.manualFamily === 'UNIDENTIFIED_MANUAL' &&
  ambigProfile.requiresManualConfirmation &&
  getScopedKnowledgeBase('AFFILIATED_PRE2020_RAF').length === 34 &&
  getScopedKnowledgeBase('AFFILIATED_REVISED_RAF').length === 20,
  'detectNaacManualProfile & getScopedKnowledgeBase distinguish all 3 manual families + ambiguous confirmation flag',
  `Got pre=${pre2020Profile.manualFamily}, rev=${revisedAffProfile.manualFamily}, auto=${autoProfile.manualFamily}, ambig=${ambigProfile.manualFamily}`
);

// -----------------------------------------------------------------
// Test 14: Semantic mismatch & unconfirmed manual block VERIFIED
// -----------------------------------------------------------------
const semEval = HardVerifiedGate.evaluate({
  metric_id: '1.2.1',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 20,
  total_pages: 105,
  extracted_text: '1.2.1 Percentage of new Courses introduced Response: 52.92',
  authenticity_status: 'GENUINE',
  evidence_strength: 5,
  source_supports_claim: true,
  metric_link_exists: false,
  semantic_mismatch: true
});
const unconfEval = HardVerifiedGate.evaluate({
  metric_id: '1.2.2',
  artifact_found: true,
  artifact_identifiable: true,
  exact_page_exists: true,
  page_number: 20,
  total_pages: 105,
  extracted_text: '1.2.2 Choice Based Credit System Response: 100',
  authenticity_status: 'GENUINE',
  evidence_strength: 5,
  source_supports_claim: true,
  metric_link_exists: true,
  manual_confirmed: false
});
assert(
  semEval.final_status === 'NOT_VERIFIED' && !semEval.passes_gate &&
  unconfEval.final_status === 'NOT_VERIFIED' && !unconfEval.passes_gate,
  'Semantic mismatch & unresolved manual version block VERIFIED',
  `sem=${semEval.final_status}, unconf=${unconfEval.final_status}`
);

// -----------------------------------------------------------------
// Test 15: Unattached 'View Document' SSR claim caps at PARTIALLY_VERIFIED
// -----------------------------------------------------------------
const partialReg = buildRegistryFromPipeline(
  [{
    metric_id: '1.2.1',
    sub_criterion: '1.2',
    claim: 'SSR claim only; View Document pending',
    source_page: 20,
    evidence_snippet: '1.2.1 Percentage of new Courses introduced Response: 52.92 File Description View Document',
    claim_status: 'FOUND',
    supporting_doc_status: 'PARTIAL',
    external_artifact_only: true,
    confidence: 80,
    evidence_strength: 3
  }],
  false, 999, 'test_ssr.pdf', 105,
  { '20': '1.2.1 Percentage of new Courses introduced Response: 52.92 File Description View Document' }
);
assert(
  partialReg.length === 1 && partialReg[0].backend_verified_status === 'PARTIALLY_VERIFIED' && partialReg[0].provenance_type === 'SECONDARY_REFERENCE',
  'External View Document SSR claim never falsely passes as VERIFIED',
  `Got: ${partialReg[0]?.backend_verified_status}`
);

// -----------------------------------------------------------------
// Test 16: Score clamping & exact 32-subset SHAP 50.0 baseline consistency
// -----------------------------------------------------------------
const clampedScore = calculateDeterministicScore({
  completeness: 150,
  relevance: -20,
  human_validation_score: 120,
  text_quality_score: 105,
  conflicts_count: 0,
  evidence_verified_count: 10,
  evidence_total_count: 10
});
const shap50 = computeExactShapley({
  completeness: 45,
  relevance: 75,
  humanValidation: 0,
  docQuality: 96,
  consistency: 40
}, 50.0, 'Regression');
const govFeature = shap50.feature_contributions.find((f: any) => String(f.feature).includes('Governance'));
assert(
  clampedScore.completeness === 100 && clampedScore.relevance === 0 && clampedScore.humanValidation === 100 && clampedScore.finalScore <= 100 &&
  shap50.subsets_evaluated === 32 && Math.abs((govFeature?.shap_value || 0) - (-10.0)) < 0.05 && Math.abs(shap50.efficiency_error) < 0.01,
  'Factor scores clamp cleanly to [0,100] and 50.0-baseline SHAP matches exact -10.0 Governance delta',
  `clamped=${clampedScore.finalScore}, govShap=${govFeature?.shap_value}, err=${shap50.efficiency_error}`
);

// -----------------------------------------------------------------
// Test 17: Honest N/A grade points & Internal Readiness Equiv. terminology in report & CSV
// -----------------------------------------------------------------
const reportEmpty = evaluateDocumentReport('Unit Test HEI');
const hasFakeGp35 = reportEmpty.metrics.some(m => m.grade_point === 3.5 || m.grade_point === 4.0);
assert(
  !hasFakeGp35 && !csvOutput.includes('3.5/4.0') && !csvOutput.includes('CrGPA'),
  'Reports never fabricate 3.5/4.0 grade points or CrGPA terminology',
  `hasFakeGp=${hasFakeGp35}`
);

console.log('\n===============================================================');
console.log(` RESULT: ${passedCount}/${totalCount} tests passed.`);
console.log('===============================================================');

if (passedCount === totalCount) {
  console.log('ALL REGRESSION TESTS PASSED CLEANLY.');
  process.exit(0);
} else {
  console.error('SOME REGRESSION TESTS FAILED.');
  process.exit(1);
}
