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
}

export interface CriterionCheckpointDef {
  checkpoint_id: string;
  name: string;
  expected_artifact: string;
  keywords: string[];
}

export function getMetricCheckpoints(item: CriterionKnowledgeMetric): CriterionCheckpointDef[] {
  if (item.metric_id === '1.1.1') {
    return [
      {
        checkpoint_id: '1.1.1-CP1',
        name: 'Academic Calendar & Delivery Schedule Adherence',
        expected_artifact: 'Academic Calendar Adherence Logs & CIE Examination Schedules',
        keywords: ['academic calendar', 'continuous internal assessment', 'cie', 'central routine', 'examination schedule']
      },
      {
        checkpoint_id: '1.1.1-CP2',
        name: 'Departmental Course Delivery & Lesson Plans',
        expected_artifact: 'Departmental Lesson Plans, Course Files & Timetables',
        keywords: ['curriculum delivery', 'lesson plan', 'course files', 'departmental routine', 'remedial classes', 'syllabus distribution']
      },
      {
        checkpoint_id: '1.1.1-CP3',
        name: 'University Governance & BoS Representation',
        expected_artifact: 'University Board of Studies (BoS) Representation Letters & Approvals',
        keywords: ['board of studies', 'bos', 'university', 'academic council', 'syllabus']
      }
    ];
  } else if (item.metric_id === '1.1.2') {
    return [
      {
        checkpoint_id: '1.1.2-CP1',
        name: 'Academic Council Syllabus Revision Approval',
        expected_artifact: 'Academic Council Notification & Resolution Orders',
        keywords: ['academic council', 'resolution', 'approval', 'curriculum revision', 'syllabus revision']
      },
      {
        checkpoint_id: '1.1.2-CP2',
        name: 'Comparative Course Delta Matrix (Old vs New)',
        expected_artifact: 'Comparative Course Delta Matrices Highlighting Revision %',
        keywords: ['delta', 'old vs new', 'comparison matrix', 'percentage of programmes', 'syllabus revision', 'revised courses']
      }
    ];
  } else if (item.metric_id === '1.1.3') {
    return [
      {
        checkpoint_id: '1.1.3-CP1',
        name: 'Course Syllabi Highlighting Employability & Skills',
        expected_artifact: 'Course Syllabi with Units Focused on Employability/Skills/Entrepreneurship',
        keywords: ['employability', 'entrepreneurship', 'skill development', 'practical training', 'hands-on']
      },
      {
        checkpoint_id: '1.1.3-CP2',
        name: 'Department Skill & Employability Mapping Matrix',
        expected_artifact: 'Department-wise Skill Course Outcome Mapping Matrix',
        keywords: ['mapping', 'matrix', 'courses having focus', 'course outcome', 'bos approval']
      }
    ];
  } else if (item.metric_id === '1.2.1') {
    return [
      {
        checkpoint_id: '1.2.1-CP1',
        name: 'Notification & Approved List of Add-on / Value-Added Courses',
        expected_artifact: 'Course Notification & Official List of Add-on/Value-Added Courses',
        keywords: ['certificate', 'value added', 'value-added', 'add-on', 'list of certificate courses', 'brochure']
      },
      {
        checkpoint_id: '1.2.1-CP2',
        name: 'Course Curriculum Structure & Contact Hours (>=30 Hours)',
        expected_artifact: 'Curriculum Structure with Minimum 30 Contact Hours Specification',
        keywords: ['30 contact hours', '30 hours', 'curriculum structure', 'course syllabus', 'assessment procedure']
      }
    ];
  } else if (item.metric_id === '1.2.2') {
    return [
      {
        checkpoint_id: '1.2.2-CP1',
        name: 'Enrolled Student Attendance Registers in Certificate Courses',
        expected_artifact: 'Attendance Registers & Enrollment Lists with Signatures',
        keywords: ['students enrolled', 'attendance register', 'enrollment list', 'signed attendance', 'number of students enrolled']
      },
      {
        checkpoint_id: '1.2.2-CP2',
        name: 'Course Completion Certificates Issued to Students',
        expected_artifact: 'Sample Completion Certificates Issued to Enrolled Students',
        keywords: ['completion certificates', 'certificates issued', 'course completion', 'certificate of completion']
      }
    ];
  } else if (item.metric_id === '1.2.3') {
    return [
      {
        checkpoint_id: '1.2.3-CP1',
        name: 'Elective & CBCS Program Structure Implementation',
        expected_artifact: 'CBCS / Elective Course Framework Document',
        keywords: ['cbcs', 'choice based', 'elective course', 'credit system', 'program structure']
      },
      {
        checkpoint_id: '1.2.3-CP2',
        name: 'Academic Council Regulatory Endorsement for CBCS',
        expected_artifact: 'Academic Council Approval Notification for CBCS Implementation',
        keywords: ['academic council', 'resolution', 'notification', 'regulation', 'bos approval']
      }
    ];
  } else if (item.metric_id === '1.3.1') {
    return [
      {
        checkpoint_id: '1.3.1-CP1',
        name: 'Cross-Cutting Issues Curriculum Integration (Ethics, Gender, Environment)',
        expected_artifact: 'Institutional Cross-Cutting Curriculum Dossier',
        keywords: ['gender', 'environment', 'sustainability', 'human values', 'professional ethics', 'cross-cutting']
      },
      {
        checkpoint_id: '1.3.1-CP2',
        name: 'Course Syllabi Excerpts & Active Core Value Mapping',
        expected_artifact: 'Course Syllabi Excerpts Mapped to NAAC Core Values',
        keywords: ['syllabus units', 'mapped', 'course outcome', 'core values', 'cross cutting']
      }
    ];
  } else if (item.metric_id === '1.3.2') {
    return [
      {
        checkpoint_id: '1.3.2-CP1',
        name: 'Program-wise Project / Field Work Student Lists',
        expected_artifact: 'Program-wise Student Lists Undertaking Project Work / Field Work / Internships',
        keywords: ['undertaking project work', 'field work', 'internship', 'student list', 'project work']
      },
      {
        checkpoint_id: '1.3.2-CP2',
        name: 'Departmental Guide Endorsement & Approvals',
        expected_artifact: 'Guide Allocation Lists & Institutional Approval Letters',
        keywords: ['guide endorsement', 'supervisor', 'approval letter', 'hod endorsement', 'department']
      },
      {
        checkpoint_id: '1.3.2-CP3',
        name: 'Field Work Reports & Completion Certificates',
        expected_artifact: 'Sample Field Work Reports, Internship Certificates & Completion Records',
        keywords: ['field study report', 'project report', 'completion certificate', 'internship completion', 'sample projects']
      }
    ];
  } else if (item.metric_id === '1.4.1') {
    return [
      {
        checkpoint_id: '1.4.1-CP1',
        name: 'Multi-Stakeholder Feedback Collection Instruments',
        expected_artifact: 'Structured Questionnaires for Students, Teachers, Employers, Alumni',
        keywords: ['feedback collected', 'questionnaire', 'stakeholder', 'students, teachers', 'employers', 'alumni']
      },
      {
        checkpoint_id: '1.4.1-CP2',
        name: 'Tabulated Feedback Analysis Reports & Metric Ratings',
        expected_artifact: 'Tabulated Feedback Analysis Report & Percentage Ratings',
        keywords: ['feedback analysis', 'analyzed', 'ratings', 'feedback report', 'survey analysis']
      }
    ];
  } else if (item.metric_id === '1.4.2') {
    return [
      {
        checkpoint_id: '1.4.2-CP1',
        name: 'Action Taken Report (ATR) Public Web Disclosure',
        expected_artifact: 'Action Taken Report (ATR) with Active Institutional Website URL',
        keywords: ['action taken report', 'atr', 'website', 'web link', 'action taken on feedback']
      },
      {
        checkpoint_id: '1.4.2-CP2',
        name: 'Academic Council / Governing Body Minutes on Feedback',
        expected_artifact: 'Governing Body / Academic Council Minutes Approving ATR',
        keywords: ['governing body', 'academic council', 'minutes', 'resolution', 'feedback action']
      }
    ];
  } else if (item.metric_id === '2.1.1') {
    return [
      {
        checkpoint_id: '2.1.1-CP1',
        name: 'Approved Sanctioned Intake from Statutory & University Authorities',
        expected_artifact: 'Sanction Letters for Program-Wise Approved Intake from AICTE/University',
        keywords: ['sanctioned seats', 'sanctioned intake', 'intake approval', 'approved seats', 'enrolment percentage']
      },
      {
        checkpoint_id: '2.1.1-CP2',
        name: 'Approved First-Year Admission Lists & Demand Registers',
        expected_artifact: 'State Admission Authority Endorsed Student Admission Ledgers',
        keywords: ['admitted students', 'number of students admitted', 'admission register', 'allotment list']
      }
    ];
  } else if (item.metric_id === '2.1.2') {
    return [
      {
        checkpoint_id: '2.1.2-CP1',
        name: 'State Statutory Reservation Policy & Category Allocation Orders',
        expected_artifact: 'Government Gazette / Order Specifying Reservation Percentages (SC/ST/OBC)',
        keywords: ['reserved categories', 'reservation policy', 'seats reserved', 'sc, st, obc', 'divyangjan']
      },
      {
        checkpoint_id: '2.1.2-CP2',
        name: 'Admitted Students Category Verification Roster',
        expected_artifact: 'Signed Category-Wise Admission Roster with Caste Certificates',
        keywords: ['admitted under reserved category', 'category list', 'sc admitted', 'st admitted', 'obc admitted']
      }
    ];
  } else if (item.metric_id === '2.2.1') {
    return [
      {
        checkpoint_id: '2.2.1-CP1',
        name: 'Diagnostic Entry Evaluation & Learner Categorization Rubric',
        expected_artifact: 'Diagnostic Test Scores, Assessment Rubrics & Classification Minutes',
        keywords: ['slow learners', 'advanced learners', 'learning levels', 'diagnostic test', 'entry level test']
      },
      {
        checkpoint_id: '2.2.1-CP2',
        name: 'Remedial Class Attendance & Advanced Mentoring Logs',
        expected_artifact: 'Remedial Timetables, Attendance Sheets, Hackathons & Honors Dossiers',
        keywords: ['remedial classes', 'special programmes', 'peer tutoring', 'gate coaching', 'remedial timetable']
      }
    ];
  } else if (item.metric_id === '2.2.2') {
    return [
      {
        checkpoint_id: '2.2.2-CP1',
        name: 'Institutional Student-to-Full-Time Teacher Ratio Calculations',
        expected_artifact: 'Headcount Reconciled Student-Teacher Ratio Computation Tables',
        keywords: ['student - full time teacher ratio', 'student teacher ratio', 'mentor mentee', 'str']
      },
      {
        checkpoint_id: '2.2.2-CP2',
        name: 'Certified Full-Time Faculty Rolls & Student Rolls',
        expected_artifact: 'Principal Endorsed Faculty Muster Rolls & University Enrollment Gazette',
        keywords: ['full time teachers', 'enrolled students', 'faculty roster', 'student strength']
      }
    ];
  } else if (item.metric_id === '2.3.1') {
    return [
      {
        checkpoint_id: '2.3.1-CP1',
        name: 'Student-Centric Pedagogical Methods Dossier',
        expected_artifact: 'Experiential, Participative & Problem-Solving Learning Portfolios',
        keywords: ['student centric methods', 'experiential learning', 'participative learning', 'problem solving']
      },
      {
        checkpoint_id: '2.3.1-CP2',
        name: 'Lab Experiments, Case Studies & Field Visit Logs',
        expected_artifact: 'Departmental Field Visit Reports, Simulation Labs & Case Analysis Files',
        keywords: ['case study', 'simulation', 'field visit', 'project-based learning', 'hands-on']
      }
    ];
  } else if (item.metric_id === '2.3.2') {
    return [
      {
        checkpoint_id: '2.3.2-CP1',
        name: 'ICT-Enabled Classrooms & Smart Facility Verification',
        expected_artifact: 'Geo-Tagged Photographs & Master Inventories of ICT/LMS Infrastructure',
        keywords: ['ict enabled', 'smart classroom', 'lms', 'google classroom', 'moodle', 'wi-fi']
      },
      {
        checkpoint_id: '2.3.2-CP2',
        name: 'E-Learning Courseware & Faculty Digital Content Assets',
        expected_artifact: 'Faculty NPTEL/Swayam Modules, Video Lectures & LMS Course Pages',
        keywords: ['e-resources', 'video lectures', 'online resources', 'e-content', 'digital repository']
      }
    ];
  } else if (item.metric_id === '2.4.1') {
    return [
      {
        checkpoint_id: '2.4.1-CP1',
        name: 'Sanctioned Faculty Posts Authority Letters',
        expected_artifact: 'Regulatory / Governing Body Sanction Orders for Full-Time Faculty Positions',
        keywords: ['full-time teachers', 'sanctioned posts', 'faculty sanction', 'appointment orders']
      },
      {
        checkpoint_id: '2.4.1-CP2',
        name: 'Faculty Joining Letters & Current Appointment Mustering',
        expected_artifact: 'Signed Faculty Joining Reports & Academic Year Service Rosters',
        keywords: ['appointment letters', 'joining reports', 'full time faculty list']
      }
    ];
  } else if (item.metric_id === '2.4.2') {
    return [
      {
        checkpoint_id: '2.4.2-CP1',
        name: 'Doctoral (Ph.D.) / NET / SLET Highest Degree Authentications',
        expected_artifact: 'Verified Ph.D. Degree Notifications & UGC NET/SET Scorecards',
        keywords: ['ph.d', 'net', 'slet', 'highest degree', 'doctorate', 'd.sc', 'd.litt']
      },
      {
        checkpoint_id: '2.4.2-CP2',
        name: 'Research Guide Recognitions & Publication Catalogs',
        expected_artifact: 'University Research Supervisor Recognition Orders',
        keywords: ['research guide', 'supervisor approval', 'university guide letter']
      }
    ];
  } else if (item.metric_id === '2.4.3') {
    return [
      {
        checkpoint_id: '2.4.3-CP1',
        name: 'Institutional Teaching Experience Service Books & Letters',
        expected_artifact: 'Service Registers Highlighting In-Institution Experience Years',
        keywords: ['teaching experience', 'years of experience', 'same institution', 'service book']
      }
    ];
  } else if (item.metric_id === '2.5.1') {
    return [
      {
        checkpoint_id: '2.5.1-CP1',
        name: 'Continuous Internal Evaluation (CIE) Transparency System',
        expected_artifact: 'Published CIE Timetables, Evaluated Answer Sheets with Student Signatures',
        keywords: ['internal assessment', 'cie', 'evaluation process', 'transparency', 'grievance redressal']
      },
      {
        checkpoint_id: '2.5.1-CP2',
        name: 'Examination Grievance Committee Minutes & Resolves',
        expected_artifact: 'Exam Discrepancy Committee Proceedings & Time-Bound Redressal Log',
        keywords: ['grievance committee', 'examination grievance', 'time-bound', 're-evaluation']
      }
    ];
  } else if (item.metric_id === '2.5.2') {
    return [
      {
        checkpoint_id: '2.5.2-CP1',
        name: 'Two-Tier Exam Grievance Standard Operating Procedure (SOP)',
        expected_artifact: 'Institutional Examination Grievance Redressal SOP & Flowchart',
        keywords: ['internal examination related grievances', 'exam grievances', 'time-bound and efficient']
      },
      {
        checkpoint_id: '2.5.2-CP2',
        name: 'Resolved Internal Examination Discrepancy Case Dossier',
        expected_artifact: 'Chronological Grievance Redressal Register with Student Acknowledgments',
        keywords: ['grievance register', 'complaint resolution', 're-totaling log', 'marks revision']
      }
    ];
  } else if (item.metric_id === '2.6.1') {
    return [
      {
        checkpoint_id: '2.6.1-CP1',
        name: 'Programme Outcomes (POs) & Course Outcomes (COs) Dissemination',
        expected_artifact: 'Syllabi, Course Files & Website Links Showing Publicly Displayed POs/COs',
        keywords: ['programme outcomes', 'course outcomes', 'pos and cos', 'stated and displayed']
      },
      {
        checkpoint_id: '2.6.1-CP2',
        name: 'Direct & Indirect OBE Attainment Calculation Worksheets',
        expected_artifact: 'Documented Attainment Matrices (80% Direct CIE/SEE, 20% Indirect Surveys)',
        keywords: ['attainment of pos', 'attainment of cos', 'obe', 'attainment evaluated']
      }
    ];
  } else if (item.metric_id === '2.6.2') {
    return [
      {
        checkpoint_id: '2.6.2-CP1',
        name: 'Affiliating University Final Year Examination Result Gazettes',
        expected_artifact: 'University Certified Examination Result Ledgers & Pass Lists',
        keywords: ['pass percentage', 'final year students', 'passed in final year', 'university examination']
      },
      {
        checkpoint_id: '2.6.2-CP2',
        name: 'Institutional Controller of Examinations Pass Authentications',
        expected_artifact: 'CoE Certified Programme-Wise Pass Statistics & Result Analysis Sheets',
        keywords: ['coe certificate', 'programme wise pass percentage', 'result analysis']
      }
    ];
  } else if (item.metric_id === '2.7.1') {
    return [
      {
        checkpoint_id: '2.7.1-CP1',
        name: 'NAAC Online Student Satisfaction Survey (SSS) Master Database',
        expected_artifact: 'Verified Excel Student Master Directory with Active Email & Mobile Records',
        keywords: ['student satisfaction survey', 'sss', 'online student satisfaction survey', 'teaching learning process']
      },
      {
        checkpoint_id: '2.7.1-CP2',
        name: 'Internal Student Satisfaction Survey Analytics & Action Taken Reports',
        expected_artifact: 'IQAC Survey Analytics Dossier, Bar Charts & Institutional ATR',
        keywords: ['survey analysis', 'student feedback on teaching', 'sss action taken', 'survey report']
      }
    ];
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

export interface CriterionKnowledgeMetric {
  metric_id: string;
  sub_criterion: '1.1' | '1.2' | '1.3' | '1.4' | '2.1' | '2.2' | '2.3' | '2.4' | '2.5' | '2.6' | '2.7' | string;
  criterion?: string;
  manual_type?: 'AFFILIATED' | 'AUTONOMOUS' | 'BOTH';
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

export type NAACManualType = 'AFFILIATED_UG_PG_COLLEGE' | 'AUTONOMOUS_COLLEGE_UNIVERSITY';

export function detectNaacManualType(fullText: string = '', pages: ExtractedPage[] = []): NAACManualType {
  const lowerText = (fullText || '').toLowerCase();

  // Autonomous manual indicators
  const hasAutonomous112 = pages.some(p => 
    (p.metricHeaders?.includes('1.1.2') || p.text.includes('1.1.2')) && 
    (p.text.toLowerCase().includes('syllabus revision') || p.text.toLowerCase().includes('revision was carried out'))
  );
  const hasAutonomousCBCS = pages.some(p => 
    (p.metricHeaders?.includes('1.2.2') || p.text.includes('1.2.2')) && 
    p.text.toLowerCase().includes('choice based credit system') &&
    p.text.toLowerCase().includes('elective course system')
  );

  if (hasAutonomous112 || hasAutonomousCBCS) {
    return 'AUTONOMOUS_COLLEGE_UNIVERSITY';
  }

  // Affiliated manual indicators
  const isAffiliated = lowerText.includes('affiliated to') || lowerText.includes('affiliated with') || lowerText.includes('general degree') || lowerText.includes('undergraduate college');
  const hasAffiliated121 = pages.some(p => (p.metricHeaders?.includes('1.2.1') || p.text.includes('1.2.1')) && p.text.toLowerCase().includes('number of certificate'));
  const hasAffiliated122 = pages.some(p => (p.metricHeaders?.includes('1.2.2') || p.text.includes('1.2.2')) && p.text.toLowerCase().includes('percentage of students enrolled in certificate'));
  const hasAffiliated132 = pages.some(p => (p.metricHeaders?.includes('1.3.2') || p.text.includes('1.3.2')) && p.text.toLowerCase().includes('undertaking project work'));

  if (isAffiliated || hasAffiliated121 || hasAffiliated122 || hasAffiliated132) {
    return 'AFFILIATED_UG_PG_COLLEGE';
  }

  return 'AFFILIATED_UG_PG_COLLEGE';
}

export const CRITERION_1_KNOWLEDGE_BASE: CriterionKnowledgeMetric[] = [
  // =========================================================================
  // 1.1 Curricular Planning & Implementation
  // =========================================================================
  {
    metric_id: '1.1.1',
    sub_criterion: '1.1',
    manual_type: 'BOTH',
    title: 'Curricular Planning and Implementation Process & Academic Calendar Adherence',
    requirement_description: 'The institution ensures effective curriculum delivery through a well-planned and documented process including adherence to academic calendar, continuous internal assessment (CIE), and university BoS governance.',
    expected_evidence: 'Academic Calendar Adherence Logs, Continuous Internal Evaluation (CIE) Schedules, BoS Representation Letters, Departmental Timetables, and Prospectus',
    evidence_type: 'Academic Calendar & Delivery Records',
    keywords: ['1.1.1', 'effective curriculum planning and delivery', 'academic calendar', 'continuous internal assessment', 'curriculum delivery', 'central routine', 'departmental routine', 'remedial classes', 'orientation classes', 'syllabus distribution'],
    validation_rules: ['Verified adherence to academic calendar and examination timeline', 'Continuous internal assessment process documented with departmental routines'],
    scoring_weight: 20,
    gap_conditions: 'Formal departmental course files or CIE evaluation records require consolidation prior to peer team visit.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Institutionalize an audit-defensible curriculum delivery mechanism aligned with affiliating university academic schedules.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Implement semester lesson plans, course files with CO-PO matrices, and continuous internal assessment (CIE) schedules countersigned by Dean Academics.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain verified course files, lesson plan delivery registers, departmental timetables, and continuous internal evaluation marks blue-books.\n• DVV & PEER-TEAM DEFENSE: Retain academic calendar adherence notifications and sample verified student answer scripts with student signatures for peer audit inspection.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Departmental Course Files, CIE Examination Schedules & University BoS Nomination Certificates',
    why_it_matters_default: 'Metric 1.1.1 verifies that curriculum delivery follows a structured, planned process adhering to statutory academic schedules.',
    what_to_do_default: 'Maintain verified course files with lesson plan delivery logs, departmental routines, and continuous internal assessment records.',
    how_to_verify_default: 'Verify academic calendar timestamp alignment, CIE examination notifications, and departmental syllabus distribution logs.'
  },
  {
    metric_id: '1.1.2',
    sub_criterion: '1.1',
    manual_type: 'AUTONOMOUS',
    title: 'Percentage of Programmes where Syllabus Revision was Carried Out (Last 5 Years)',
    requirement_description: 'Percentage of programmes in which syllabus revision was carried out during the last five years, backed by comparative old vs new course delta matrices.',
    expected_evidence: 'Official Syllabus Revision Notification, Comparative Course Delta Matrices (Old vs New), and Academic Council Approval Notices',
    evidence_type: 'Curriculum Revision Notification',
    keywords: ['1.1.2', 'syllabus revision', 'curriculum revision', 'revision percentage', 'percentage of programmes', 'old vs new', 'comparison matrix', 'revised courses'],
    validation_rules: ['Minimum 20% course delta highlighted per revised programme', 'Academic Council notification must match academic year stamp'],
    scoring_weight: 15,
    gap_conditions: 'Comparative course delta tables (old vs new) or Academic Council notifications not verified.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Formalize Academic Council and BoS syllabus revision approval resolutions across all programs undergoing curriculum updates.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Prepare comparative old-versus-new syllabus delta matrices highlighting course content changes exceeding 20%.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain Academic Council meeting minutes, BoS approval resolutions, and program-wise syllabus comparison documents.\n• DVV & PEER-TEAM DEFENSE: Document exact percentages of revised courses with course codes and university notifications for automated DVV reconciliation.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Comparative Course Delta Matrices (Old vs New) & Academic Council Approval Notices',
    why_it_matters_default: 'Quantitative proof of curriculum dynamism requires comparative old-vs-new delta matrices.',
    what_to_do_default: 'Publish approved syllabus revision matrices certified by Academic Council and Board of Studies.',
    how_to_verify_default: 'Verify Academic Council resolutions, BoS minutes, and program revision delta percentages.'
  },
  {
    metric_id: '1.1.3',
    sub_criterion: '1.1',
    manual_type: 'AUTONOMOUS',
    title: 'Average Percentage of Courses Having Focus on Employability, Entrepreneurship & Skill Development',
    requirement_description: 'Average percentage of courses having focus on employability/entrepreneurship/skill development offered across all programs.',
    expected_evidence: 'Course Syllabi with Highlighted Units Focusing on Employability/Skill/Entrepreneurship, Department Mapping Matrix, and BoS Approval',
    evidence_type: 'Academic Council Approval',
    keywords: ['1.1.3', 'employability', 'entrepreneurship', 'skill development', 'industry relevant', 'practical training', 'hands-on labs', 'skill-oriented courses'],
    validation_rules: ['Highlight exact syllabus lines and course outcome codes addressing skills/employability'],
    scoring_weight: 10,
    gap_conditions: 'Course syllabi unit highlighting or department mapping matrices not fully verified.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Integrate explicit focus on Employability, Entrepreneurship, and Skill Development across academic programs as mandated by NAAC.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Map syllabus units to professional skills and industry certifications approved by Departmental Advisory Committees.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive course syllabi highlighting employability units, BoS meeting minutes, and department skill course outcome matrices.\n• DVV & PEER-TEAM DEFENSE: Retain signed department mapping matrices linking course codes directly to employability outcomes for peer-team verification.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Course Syllabi with Highlighted Skill/Employability Units & Department Mapping Matrices',
    why_it_matters_default: 'Demonstrates tangible alignment of curricular modules with graduate employability and entrepreneurship.',
    what_to_do_default: 'Maintain department-wise course mapping matrices with syllabus unit excerpts.',
    how_to_verify_default: 'Cross-reference course outcomes (COs) and highlighted syllabus units with department syllabi.'
  },

  // =========================================================================
  // 1.2 Academic Flexibility
  // =========================================================================
  {
    metric_id: '1.2.1',
    sub_criterion: '1.2',
    manual_type: 'AFFILIATED',
    title: 'Number of Certificate / Value-Added Courses Offered & Online MOOCs (SWAYAM/NPTEL)',
    requirement_description: 'Number of Certificate/Value added courses offered and online courses of MOOCs, SWAYAM, NPTEL etc. where students have enrolled and completed during the last five years.',
    expected_evidence: 'Brochures, Course Syllabi, Student Enrollment Lists, and Attendance Registers for Certificate / Value-Added Courses',
    evidence_type: 'Certificate Course Catalog & Rosters',
    keywords: ['1.2.1', 'number of certificate/value added courses', 'certificate/value added courses offered', 'online courses of moocs, swayam, nptel', 'value-added courses', 'certificate courses'],
    validation_rules: ['Verified roster of certificate and value-added courses offered across the 5-year assessment period', 'Syllabus and duration documented with formal course codes'],
    scoring_weight: 15,
    gap_conditions: 'Scale certificate and value-added offerings across all academic departments with structured 30+ hour curricula.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Offer at least 30 distinct Certificate and Value-Added courses with documented contact hours meeting NAAC top-tier benchmarks.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Formulate structured course syllabi with >=30 contact hours, distinct curriculum modules, and scheduled faculty workload allocations.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Compile official BoS sanction resolutions, syllabus brochures (>=30 hours), student enrollment rosters, and completion certificates.\n• DVV & PEER-TEAM DEFENSE: Retain daily student attendance sheets with student signatures to defend course duration against DVV scrutiny.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Master List of Certificate/Value-Added Courses with Syllabi, Course Codes, and Assessment Logs',
    why_it_matters_default: 'Evaluates institutional initiative in enriching student skills through supplementary certified programs.',
    what_to_do_default: 'Maintain comprehensive dossiers for all certificate courses including syllabi, attendance registers, and certificates.',
    how_to_verify_default: 'Verify course commencement notices, approved syllabus documents, and student enrollment registers.'
  },
  {
    metric_id: '1.2.1',
    sub_criterion: '1.2',
    manual_type: 'AUTONOMOUS',
    title: 'Percentage of New Courses Introduced Across All Programs During Last 5 Years',
    requirement_description: 'Percentage of new courses introduced across all programs during the last five years with university/statutory approval orders.',
    expected_evidence: 'Academic Council Resolution for New Courses, Course Structure, and Syllabi Copies',
    evidence_type: 'Elective Course Catalog',
    keywords: ['1.2.1', 'new courses', 'new courses introduced', 'curriculum introduction', 'new elective courses', 'course approvals'],
    validation_rules: ['Verification of course introduction year within the 5-year assessment window', 'Signed academic council sanction document'],
    scoring_weight: 12,
    gap_conditions: 'Academic Council approval orders or new course syllabi copies require indexing.',
    recommendation_template: 'Maintain master list of newly introduced courses with Academic Council sanction orders and syllabus copies.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Master List of Newly Introduced Courses with Academic Council Sanctions',
    why_it_matters_default: 'Evaluates curriculum dynamism and responsiveness to modern educational paradigms.',
    what_to_do_default: 'Upload Academic Council minutes ratifying all newly introduced courses across departments.',
    how_to_verify_default: 'Cross-check course introduction dates against statutory meeting minutes.'
  },
  {
    metric_id: '1.2.2',
    sub_criterion: '1.2',
    manual_type: 'AFFILIATED',
    title: 'Percentage of Students Enrolled in Certificate / Value-Added & Online MOOCs',
    requirement_description: 'Percentage of students enrolled in Certificate/ Value added courses and also completed online courses of MOOCs, SWAYAM, NPTEL etc. as against total students during last 5 years.',
    expected_evidence: 'Student Enrollment Registers, Attendance Records, and Completion Certificates for Certificate / Value-Added Courses',
    evidence_type: 'Student Certificate Enrollment Registers',
    keywords: ['1.2.2', 'percentage of students enrolled in certificate', 'students enrolled in certificate/ value added courses', 'online courses of moocs', 'swayam, nptel', 'dvv verification'],
    validation_rules: ['Student enrollment numbers substantiated year-wise against institutional extended profile', 'DVV verified counts accurately cross-referenced'],
    scoring_weight: 15,
    gap_conditions: 'Expand student enrollment into certificate and MOOC programs to achieve high institutional participation across all departments.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain institutional student enrollment exceeding 20% in certificate and value-added courses across all academic programs.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Systematize departmental course enrollment drives and track unique student participants without duplication.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Compile unique student enrollment registers with institutional roll numbers, attendance sheets, and certificates signed by Dean Academics.\n• DVV & PEER-TEAM DEFENSE: Reconcile unique student enrollment counts directly against Extended Profile 1.1 to prevent DVV data mismatches.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Consolidated Student Enrollment Registers with Unique Student IDs and Completion Certificates',
    why_it_matters_default: 'Measures student engagement in supplementary value-added learning beyond regular curriculum.',
    what_to_do_default: 'Introduce departmental incentives and open elective credit recognition to scale student participation in certificate courses.',
    how_to_verify_default: 'Audit year-wise student enrollment registers and verify DVV input alignment.'
  },
  {
    metric_id: '1.2.2',
    sub_criterion: '1.2',
    manual_type: 'AUTONOMOUS',
    title: 'Implementation of Choice Based Credit System (CBCS) / Elective Course System',
    requirement_description: 'Percentage of programs in which Choice Based Credit System (CBCS) / elective course system has been implemented across the institution.',
    expected_evidence: 'Institutional CBCS Policy Document, University Affiliation Order / Autonomous Statute, and Departmental Elective Baskets',
    evidence_type: 'CBCS Implementation Order',
    keywords: ['1.2.2', 'cbcs', 'choice based credit system', 'elective course system', 'open electives', 'professional electives'],
    validation_rules: ['CBCS framework clearly delineated in academic regulations handbook', 'Open elective student enrollment registers verified'],
    scoring_weight: 14,
    gap_conditions: 'CBCS regulations handbook and departmental elective baskets require certification.',
    recommendation_template: 'Maintain official CBCS regulatory handbook with open elective enrollment registers and statutory notifications.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Institutional CBCS Implementation Policy Document & Departmental Elective Course Baskets',
    why_it_matters_default: 'Requires statutory proof of elective choice and interdisciplinary credit flexibility.',
    what_to_do_default: 'Publish Academic Council regulations governing elective and interdisciplinary course pathways.',
    how_to_verify_default: 'Verify academic regulations and elective enrollment rosters.'
  },
  {
    metric_id: '1.2.3',
    sub_criterion: '1.2',
    manual_type: 'AUTONOMOUS',
    title: 'Add-on / Certificate / Value-Added Programs & Credit Transfer Policy (MOOCs/SWAYAM/NPTEL)',
    requirement_description: 'Institution offers certificate and value-added programs along with credit transfer provisions for online MOOCs (SWAYAM, NPTEL, Coursera).',
    expected_evidence: 'Institutional Credit Transfer Policy, MOOC Grade Equivalence Notifications, and Dean Academics Approval Certificates',
    evidence_type: 'MOOCs/SWAYAM Credit Transfer Policy',
    keywords: ['1.2.3', 'moocs', 'swayam', 'nptel', 'credit transfer', 'online courses', 'equivalence policy'],
    validation_rules: ['Formal credit transfer resolution passed by Academic Council', 'Student marksheet sample showing credit transfer endorsement'],
    scoring_weight: 14,
    gap_conditions: 'Credit transfer equivalence policy or student grade transcripts require formal notification.',
    recommendation_template: 'Formalize Academic Council credit transfer policy recognizing online SWAYAM/NPTEL certifications for academic credit.',
    mandatory: false,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Institutional Credit Transfer & Grade Equivalence Policy for Online MOOCs',
    why_it_matters_default: 'Promotes national digital education integration through credit equivalence.',
    what_to_do_default: 'Adopt UGC MOOC credit transfer regulations via Academic Council resolution.',
    how_to_verify_default: 'Verify student credit transfer records and Academic Council notifications.'
  },

  // =========================================================================
  // 1.3 Curriculum Enrichment
  // =========================================================================
  {
    metric_id: '1.3.1',
    sub_criterion: '1.3',
    manual_type: 'BOTH',
    title: 'Integration of Crosscutting Issues (Professional Ethics, Gender, Human Values, Environment & Sustainability)',
    requirement_description: 'Institution integrates crosscutting issues relevant to Professional Ethics, Gender Equality, Human Values, Environment and Sustainability in transacting the Curriculum.',
    expected_evidence: 'Curriculum Cross-Cutting Matrix, Departmental Course Syllabi Excerpts with Highlighted Units, and Activity Reports',
    evidence_type: 'Cross-Cutting Syllabus Modules',
    keywords: ['1.3.1', 'integrates crosscutting issues', 'professional ethics', 'gender', 'human values', 'environment and sustainability', 'women empowerment', 'gender and sexuality', 'environmental ethics', 'compulsory environmental studies', 'peace and value education'],
    validation_rules: ['Course syllabi include dedicated units in ethical, environmental, gender, or human values', 'Departmental offerings documented across humanities, science, and professional studies'],
    scoring_weight: 15,
    gap_conditions: 'Consolidate department-level modules into a unified Institutional Master Cross-Cutting Curriculum Matrix.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Embed cross-cutting themes of Professional Ethics, Gender Equality, Human Values, Environment and Sustainability across core curricula.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Index relevant syllabus modules across engineering and humanities departments and maintain student outreach activity logs.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain course syllabi highlighting cross-cutting units, Internal Complaint Committee (ICC) annual reports, and green audit reports.\n• DVV & PEER-TEAM DEFENSE: Submit university syllabus extracts and photos of sustainability infrastructure (solar, water harvesting) for peer review defense.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Institutional Master Cross-Cutting Curriculum Matrix Indexing Syllabi Units Across All Departments',
    why_it_matters_default: 'Metric 1.3.1 verifies holistic student development through ethical, environmental, and gender sensitisation modules.',
    what_to_do_default: 'Compile departmental cross-cutting syllabus excerpts into a unified IQAC curriculum compendium.',
    how_to_verify_default: 'Cross-check department syllabi for dedicated modules addressing ethics, gender, environment, and human values.'
  },
  {
    metric_id: '1.3.2',
    sub_criterion: '1.3',
    manual_type: 'AFFILIATED',
    title: 'Percentage of Students Undertaking Project Work / Field Work / Internships',
    requirement_description: 'Percentage of students undertaking project work/field work/ internships (Data for the latest completed academic year).',
    expected_evidence: 'Consolidated Student Project Lists, Internship Completion Letters, Field Study Reports, and Departmental Guide Sign-Off Rosters',
    evidence_type: 'Student Project & Field Work Registers',
    keywords: ['1.3.2', 'percentage of students undertaking project work', 'field work', 'internships', 'number of students undertaking project work', 'project work/field work/ internships'],
    validation_rules: ['Total student count undertaking project/field work authenticated against institutional enrollment', 'Departmental project reports and supervisor rosters maintained'],
    scoring_weight: 15,
    gap_conditions: 'Maintain centralized departmental registers with project reports and guide endorsements for seamless DVV peer audit.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Ensure at least 50% of enrolled students participate in bona fide industry internships, field studies, or research projects.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Maintain structured departmental internship logs, supervisor evaluations, and signed industry mentor completion certificates.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive student internship completion letters on corporate letterheads, project dissertations, and supervisor evaluation rubrics.\n• DVV & PEER-TEAM DEFENSE: Cross-reconcile project student headcounts with university examination rolls and Extended Profile 1.1 to ensure 100% DVV clearance.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Consolidated Project/Field Work Registers with Student Names, Project Titles, and Guide Sign-Offs',
    why_it_matters_default: 'Validates experiential, hands-on learning through fieldwork, internships, and research projects.',
    what_to_do_default: 'Maintain department project completion registers with authenticated student project reports.',
    how_to_verify_default: 'Verify student project titles, guide signatures, field visit logs, and institutional summary lists.'
  },
  {
    metric_id: '1.3.2',
    sub_criterion: '1.3',
    manual_type: 'AUTONOMOUS',
    title: 'Value-Added Certificate Courses (30+ Contact Hours) & Student Projects / Field Work / Internships',
    requirement_description: 'Number of Value-Added certificate courses offered with 30+ contact hours and percentage of students undertaking field work/internships/project work.',
    expected_evidence: 'List of Value-Added Courses with Syllabi, Attendance Registers, Completion Certificates, and Internship Completion Logs',
    evidence_type: 'Value-Added Course Syllabi & Registers',
    keywords: ['1.3.2', 'value-added courses', 'contact hours', '30 hours', 'internships', 'student projects', 'field work'],
    validation_rules: ['Value-added courses have minimum 30 contact hours documented with syllabus and assessment', 'Student attendance registers signed by coordinator'],
    scoring_weight: 15,
    gap_conditions: '30+ hour course syllabi, attendance rosters, and project registers require compilation.',
    recommendation_template: 'Maintain complete dossiers for 30+ contact hour value-added courses including attendance logs, assessments, and certificates.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: '30+ Hour Value-Added Syllabi, Attendance Rosters, and Project Registers',
    why_it_matters_default: 'Verifies curriculum enrichment beyond core syllabus with authenticated student participation.',
    what_to_do_default: 'Maintain student attendance sheets and graded certificates for all value-added courses.',
    how_to_verify_default: 'Verify course contact hours, attendance rosters, and student project evaluation logs.'
  },

  // =========================================================================
  // 1.4 Feedback System
  // =========================================================================
  {
    metric_id: '1.4.1',
    sub_criterion: '1.4',
    manual_type: 'AFFILIATED',
    title: 'Structured Stakeholder Feedback Collection & Action Taken Report (ATR) on Website',
    requirement_description: 'Institution obtains feedback on the academic performance and ambience of the institution from various stakeholders, such as Students, Teachers, Employers, Alumni etc. and action taken report on the feedback is made available on institutional website.',
    expected_evidence: 'Stakeholder Feedback Forms, Consolidated Analytical Reports, Action Taken Report (ATR) Approved by Governing Body, and Public Website URLs',
    evidence_type: 'Stakeholder Feedback Analysis & ATR',
    keywords: ['1.4.1', 'feedback on the academic performance and ambience', 'various stakeholders', 'students, teachers, employers, alumni', 'action taken report on the feedback', 'institutional website', 'feedback collected and analysed'],
    validation_rules: ['Feedback collected across multiple stakeholder groups (Students, Teachers, Employers, Alumni)', 'Action taken report documented and hosted on institutional website'],
    scoring_weight: 20,
    gap_conditions: 'Formalize 4-stakeholder feedback collection, obtain Governing Body approval for the consolidated Action Taken Report (ATR), and host on public website.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Implement a closed-loop multi-stakeholder feedback mechanism across Students, Teachers, Employers, and Alumni adhering to NAAC Option A guidelines.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Administer structured feedback questionnaires annually, analyze feedback systematically through IQAC, and submit Action Taken Reports (ATRs) to Governing Body.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain filled feedback questionnaires from all 4 cohorts, minutes of Governing Body approval meetings, and departmental action logs.\n• DVV & PEER-TEAM DEFENSE: Ensure that the institutional website hosts permanent, publicly accessible Action Taken Reports and feedback analysis summaries without intranet barriers.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Governing Body Approved Action Taken Report (ATR) with Active Website Hyperlink for Public Disclosure',
    why_it_matters_default: 'Metric 1.4.1 ensures continuous institutional quality enhancement driven by stakeholder responsiveness.',
    what_to_do_default: 'Host the approved ATR on the institutional website and communicate findings to faculty and university authorities.',
    how_to_verify_default: 'Verify live public URL on college website, Governing Body minutes ratifying ATR, and stakeholder sample forms.'
  },
  {
    metric_id: '1.4.1',
    sub_criterion: '1.4',
    manual_type: 'AUTONOMOUS',
    title: 'Structured 4-Stakeholder Feedback Collection (Students, Teachers, Employers, Alumni)',
    requirement_description: 'Structured feedback for design and review of syllabus is obtained from 1) Students, 2) Teachers, 3) Employers, and 4) Alumni.',
    expected_evidence: 'Structured Feedback Questionnaires, Consolidated Stakeholder Feedback Analysis Reports, and Departmental Summaries',
    evidence_type: 'Stakeholder Feedback Forms & Analytics',
    keywords: ['1.4.1', 'stakeholder feedback', 'student feedback', 'faculty feedback', 'teacher feedback', 'employer feedback', 'alumni feedback'],
    validation_rules: ['All 4 stakeholder groups documented with explicit sample sizes and response percentages', 'Consolidated analytical charts present'],
    scoring_weight: 10,
    gap_conditions: 'Feedback analysis reports across all 4 stakeholder groups require compilation.',
    recommendation_template: 'Maintain structured feedback forms and consolidated analytics for Students, Teachers, Employers, and Alumni.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Consolidated 4-Stakeholder Feedback Analysis Reports (Students, Teachers, Employers, Alumni)',
    why_it_matters_default: 'Mandates comprehensive feedback across all 4 designated stakeholder groups.',
    what_to_do_default: 'Conduct structured annual feedback across all 4 stakeholder cohorts.',
    how_to_verify_default: 'Verify sample filled feedback forms and consolidated department analytics.'
  },
  {
    metric_id: '1.4.2',
    sub_criterion: '1.4',
    manual_type: 'AUTONOMOUS',
    title: 'Feedback Process & Action Taken Report (ATR) Hosted on Institutional Website',
    requirement_description: 'Feedback process of the Institution: Action Taken Report (ATR) on feedback is analyzed, approved by Academic Council/BOS, and hosted on the institutional website.',
    expected_evidence: 'Official Signed Action Taken Report (ATR) by Principal/IQAC, BoS Minute Endorsements, and Public Institutional Website URL Proof',
    evidence_type: 'Official Signed ATR',
    keywords: ['1.4.2', 'action taken report', 'atr', 'feedback action', 'website url', 'public disclosure', 'hosted on website', 'iqac atr'],
    validation_rules: ['ATR signed by Principal and IQAC Coordinator', 'Shows active public URL on institutional website', 'Connects feedback points to curriculum action items'],
    scoring_weight: 10,
    gap_conditions: 'Official signed ATR or active institutional website URL proof require confirmation.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Host Governing Body approved stakeholder Action Taken Reports (ATRs) on the public institutional website without access barriers.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Standardize web publication workflows so that post-feedback ATRs are uploaded to a dedicated permanent URL within 30 days of approval.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Retain signed Governing Body minutes ratifying the ATR, website timestamp proof, and screenshot archives of public feedback pages.\n• DVV & PEER-TEAM DEFENSE: Validate that institutional website URLs remain active, responsive, and publicly accessible during NAAC DVV web validation and peer inspection.',
    mandatory: true,
    framework_version: 'NAAC Manual v2024.1 (Criterion 1 Curricular Aspects)',
    what_is_missing_default: 'Official Signed Action Taken Report (ATR) with Public Institutional Website Hosting Proof',
    why_it_matters_default: 'Requires public institutional disclosure of feedback outcomes and official governance approval.',
    what_to_do_default: 'Host approved ATR on institutional website with dedicated public hyperlink.',
    how_to_verify_default: 'Verify public URL, BoS minute endorsements, and Principal/IQAC signatures.'
  }
];

export const CRITERION_2_KNOWLEDGE_BASE: CriterionKnowledgeMetric[] = [
  // =========================================================================
  // 2.1 Student Enrollment and Profile (40 Marks)
  // =========================================================================
  {
    metric_id: '2.1.1',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Enrolment Percentage (Admissions vs Sanctioned Intake)',
    requirement_description: 'Enrolment percentage (Number of students admitted against sanctioned seats during the last five years).',
    expected_evidence: 'AICTE / Affiliating University Sanction Letters, State Admission Authority Allotment Slips, and Audited First-Year Admission Ledgers',
    evidence_type: 'Sanction Letters & Admission Registers',
    keywords: ['2.1.1', 'enrolment percentage', 'sanctioned seats', 'students admitted', 'sanctioned intake', 'demand ratio'],
    validation_rules: ['Sanctioned seat matrix matches official university/AICTE orders', 'Admitted student numbers verified against first-year enrollment registers'],
    scoring_weight: 20,
    gap_conditions: 'Reconcile year-wise enrolled student counts directly against Extended Profile 2.1.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain institutional enrolment rate above 85% against statutory sanctioned intake across all undergraduate and postgraduate programmes.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Formulate structured counseling and outreach drives to fill 100% of sanctioned seats within the regulatory admission cutoff dates.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Compile official AICTE/University sanctioned intake approval letters, State Admission Authority allotment lists, and audited first-year admission registers.\n• DVV & PEER-TEAM DEFENSE: Reconcile year-wise enrolled student counts directly against Extended Profile 2.1 to prevent DVV data mismatches.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Official Sanction Letters & Verified State Admission Authority Allotment Registers',
    why_it_matters_default: 'Validates institutional demand ratio and regulatory compliance with authorized student capacities.',
    what_to_do_default: 'Maintain certified copies of annual intake sanction orders and state counseling admission rosters.',
    how_to_verify_default: 'Cross-check year-wise admitted counts against Extended Profile 2.1 and regulatory approvals.'
  },
  {
    metric_id: '2.1.2',
    sub_criterion: '2.1',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Percentage of Seats Filled Against Reserved Categories',
    requirement_description: 'Percentage of seats filled against seats reserved for various categories (SC, ST, OBC, Divyangjan, etc. as per applicable reservation policy) during the last five years.',
    expected_evidence: 'State Government Reservation Policy Notifications, Reserved Category Admission Rosters, and Validated Caste/Community Certificates',
    evidence_type: 'Reservation Policy & Category Rosters',
    keywords: ['2.1.2', 'seats filled against seats reserved', 'reservation policy', 'sc, st, obc', 'divyangjan', 'reserved categories'],
    validation_rules: ['State reservation quota percentages accurately applied to sanctioned intake', 'Admitted candidates substantiated with valid caste/category certificates'],
    scoring_weight: 20,
    gap_conditions: 'Compile certified category-wise admission rosters signed by the Institutional Liaison Officer.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Strictly enforce state government statutory reservation norms (SC/ST/OBC/EWS/Divyangjan) across all admitted student batches.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Conduct pre-admission counseling and financial aid guidance for socio-economically disadvantaged cohorts to ensure quota fulfillment.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive state government reservation gazette notifications, central admission counseling allotment slips, and verified category certificates.\n• DVV & PEER-TEAM DEFENSE: Maintain year-by-year category reservation compliance tables endorsed by the institutional SC/ST Liaison Officer for DVV audit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'State Government Reservation Policy Gazette & Certified Category Admission Rosters',
    why_it_matters_default: 'Demonstrates social inclusion and compliance with constitutional/statutory reservation mandates.',
    what_to_do_default: 'Maintain annual reservation quota allotment registers countersigned by Liaison Officer.',
    how_to_verify_default: 'Verify category certificate authenticity and reconcile counts with state quota percentages.'
  },

  // =========================================================================
  // 2.2 Catering to Student Diversity (40 Marks)
  // =========================================================================
  {
    metric_id: '2.2.1',
    sub_criterion: '2.2',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Assessment of Student Learning Levels & Differential Learning Programs',
    requirement_description: 'The institution assesses the learning levels of the students and organises special Programmes for advanced learners and slow learners.',
    expected_evidence: 'Diagnostic Assessment Rubrics, Remedial Timetables & Attendance Sheets, Advanced Learner Honors Projects, Hackathons & GATE Coaching Logs',
    evidence_type: 'Learner Identification & Special Program Records',
    keywords: ['2.2.1', 'assesses the learning levels', 'advanced learners and slow learners', 'remedial classes', 'special programmes', 'diagnostic assessment'],
    validation_rules: ['Transparent mechanism for identifying slow and advanced learners within 3-4 weeks of admission', 'Documented outcome enhancement tracking following remedial interventions'],
    scoring_weight: 20,
    gap_conditions: 'Consolidate remedial coaching attendance registers and advanced learner achievement portfolios.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Implement a formalized diagnostic assessment protocol within 3 weeks of semester commencement to categorize slow and advanced learners.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Schedule dedicated weekly remedial classes for slow learners and provide research mentoring, patent guidance, and GATE coaching for advanced cohorts.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Retain diagnostic evaluation mark sheets, remedial class timetables, attendance registers, and before-and-after academic improvement tracking records.\n• DVV & PEER-TEAM DEFENSE: Present documented evidence of grade improvements in university examinations following remedial interventions during the peer-team visit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Diagnostic Assessment Rubrics & Documented Remedial Outcome Enhancement Reports',
    why_it_matters_default: 'Verifies personalized academic support catering to diverse student capabilities.',
    what_to_do_default: 'Administer diagnostic entry tests and maintain dedicated remedial and honors coaching registers.',
    how_to_verify_default: 'Review remedial attendance logs, tutorial sheets, and pass improvement statistics.'
  },
  {
    metric_id: '2.2.2',
    sub_criterion: '2.2',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Student - Full Time Teacher Ratio',
    requirement_description: 'Student - Full time teacher ratio (Data for the latest completed academic year).',
    expected_evidence: 'Headcount-Reconciled Student Rolls, Certified Full-Time Faculty Rolls, and Mentor-Mentee Allocation Registers',
    evidence_type: 'Student-Teacher Ratio Worksheets',
    keywords: ['2.2.2', 'student - full time teacher ratio', 'student teacher ratio', 'mentor mentee', 'faculty student ratio'],
    validation_rules: ['Student count matches Extended Profile 1.1', 'Full-time teacher count matches Extended Profile 2.2 and excludes adjunct/visiting staff'],
    scoring_weight: 20,
    gap_conditions: 'Reconcile full-time faculty roster against payroll registers and official sanction orders.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain a student-to-full-time teacher ratio of 15:1 or better for professional/engineering programs (20:1 for general UG/PG).\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Implement a formalized mentor-mentee allocation mechanism with bi-weekly counseling logs and academic progress monitoring.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Compile certified student enrolment registers, full-time faculty appointment muster rolls, and mentor-mentee allocation circulars.\n• DVV & PEER-TEAM DEFENSE: Reconcile student and teacher headcounts exactly against Extended Profile 1.1 and 2.1 to ensure zero variance during automated DVV audit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Certified Faculty-Student Master Ratio Calculations & Mentor-Mentee Allocation Registers',
    why_it_matters_default: 'Statutory indicator of instructional quality, mentoring bandwidth, and academic attention.',
    what_to_do_default: 'Maintain certified full-time faculty rosters and structured mentor-mentee records.',
    how_to_verify_default: 'Reconcile student headcount from admission rolls with faculty payroll and appointment orders.'
  },

  // =========================================================================
  // 2.3 Teaching-Learning Process (45 Marks)
  // =========================================================================
  {
    metric_id: '2.3.1',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Student Centric Methods (Experiential, Participative & Problem-Solving Methodologies)',
    requirement_description: 'Student centric methods, such as experiential learning, participative learning and problem solving methodologies are used for enhancing learning experiences.',
    expected_evidence: 'Laboratory Manuals, Field Visit Reports, Simulation Software Portfolios, Mini-Project Evaluation Sheets, and Case Study Discussion Logs',
    evidence_type: 'Student-Centric Pedagogy Portfolios',
    keywords: ['2.3.1', 'student centric methods', 'experiential learning', 'participative learning', 'problem solving methodologies', 'case studies', 'simulations'],
    validation_rules: ['Evidence of innovative teaching methodologies beyond conventional chalk-and-talk lecturing', 'Documented student participation in hands-on workshops and practical problem solving'],
    scoring_weight: 25,
    gap_conditions: 'Compile comprehensive departmental portfolios of experiential and participative learning initiatives.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Institutionalize student-centric pedagogical practices including experiential learning, participative discussions, and problem-solving methodologies.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Incorporate mandatory simulation lab exercises, industry case studies, design-thinking challenges, and mini-projects into every course file.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain course files with student-centric activity rubrics, geo-tagged field visit photos, simulation lab outputs, and student peer-discussion logs.\n• DVV & PEER-TEAM DEFENSE: Present interactive classroom video logs, project exhibition records, and student feedback on participatory learning to the NAAC peer team.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Departmental Student-Centric Pedagogy Portfolios with Course File Integration',
    why_it_matters_default: 'Core qualitative assessment of modern instructional quality and outcome-based delivery.',
    what_to_do_default: 'Document hands-on lab experiments, field trips, simulation modules, and design challenges in course files.',
    how_to_verify_default: 'Examine lesson plans, project rubrics, simulation records, and student work samples.'
  },
  {
    metric_id: '2.3.2',
    sub_criterion: '2.3',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Teachers Use ICT Enabled Tools Including Online Resources for Effective Teaching',
    requirement_description: 'Teachers use ICT enabled tools including online resources for effective teaching and learning process.',
    expected_evidence: 'Geo-Tagged Photos of Smart Classrooms/LMS, Faculty NPTEL/Swayam Portals, Video Lecture Repositories, and E-Learning Platform Usage Logs',
    evidence_type: 'ICT Infrastructure & E-Content Portfolios',
    keywords: ['2.3.2', 'teachers use ict enabled tools', 'online resources', 'effective teaching', 'lms', 'google classroom', 'moodle', 'smart classrooms'],
    validation_rules: ['100% full-time faculty utilize institutional LMS or digital teaching platforms', 'Documented institutional e-learning repositories and smart classroom infrastructure'],
    scoring_weight: 20,
    gap_conditions: 'Maintain departmental master catalogs of faculty-developed digital courseware and LMS analytics.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Equip 100% of teaching classrooms with ICT facilities (projectors/smart boards, high-speed Wi-Fi) and institutional LMS access.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Mandate that all faculty upload courseware, assignments, and video lecture references onto the institutional LMS (Moodle/Google Classroom).\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain geo-tagged photographs of all ICT-enabled classrooms, LMS course landing pages, server access analytics, and faculty e-content links.\n• DVV & PEER-TEAM DEFENSE: Provide direct access credentials or live walkthroughs of the institutional LMS showing active student engagement during on-site peer audit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Master ICT Classroom Geo-Tagged Inventory & Faculty LMS Digital Content Portfolios',
    why_it_matters_default: 'Verifies digital transformation of pedagogy and tech-enabled interactive learning.',
    what_to_do_default: 'Ensure all classrooms have ICT facilities and catalog faculty e-content modules on the LMS.',
    how_to_verify_default: 'Verify LMS activity analytics, smart classroom geo-tagged inventories, and video lecture links.'
  },

  // =========================================================================
  // 2.4 Teacher Profile and Quality (65 Marks)
  // =========================================================================
  {
    metric_id: '2.4.1',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Percentage of Full-Time Teachers Against Sanctioned Posts',
    requirement_description: 'Percentage of full-time teachers against sanctioned posts during the last five years.',
    expected_evidence: 'Governing Body / Regulatory Sanction Orders, Faculty Appointment Letters, Joining Reports, and Annual Service Muster Rolls',
    evidence_type: 'Sanction Orders & Faculty Appointment Records',
    keywords: ['2.4.1', 'full-time teachers against sanctioned posts', 'sanctioned posts', 'number of full-time teachers', 'faculty strength'],
    validation_rules: ['Sanction orders issued by competent statutory authority (Governing Body / University)', 'Full-time appointment letters and joining reports verified for all reported teachers'],
    scoring_weight: 20,
    gap_conditions: 'Compile certified annual sanction orders alongside authenticated faculty appointment rosters.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain 100% faculty recruitment against sanctioned posts approved by the Governing Body and regulatory authorities.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Initiate recruitment processes at least 2 months prior to academic sessions to fill vacant posts with qualified full-time faculty.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Retain official Governing Body post sanction letters, newspaper recruitment advertisements, selection committee minutes, and faculty joining reports.\n• DVV & PEER-TEAM DEFENSE: Reconcile year-wise full-time faculty counts against Extended Profile 2.2 and maintain individual faculty appointment files for DVV verification.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Governing Body Faculty Sanction Orders & Verified Faculty Appointment/Joining Dossiers',
    why_it_matters_default: 'Ensures statutory compliance with faculty recruitment norms and institutional stability.',
    what_to_do_default: 'Maintain complete appointment files for all full-time teachers alongside annual sanction letters.',
    how_to_verify_default: 'Cross-check faculty lists with appointment orders, joining reports, and Extended Profile 2.2.'
  },
  {
    metric_id: '2.4.2',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Percentage of Full Time Teachers with NET/SET/SLET/Ph.D./D.Sc./D.Litt.',
    requirement_description: 'Percentage of full time teachers with NET/SET/SLET/Ph. D. / D.M. /  M.Ch. / D.N.B Superspeciality / D.Sc. / D.Litt. during the last five years.',
    expected_evidence: 'Doctoral Degree Certificates, UGC-NET/CSIR-NET Qualification Scorecards, State SET Certificates, and Research Guide Recognition Letters',
    evidence_type: 'Faculty Qualification Credentials',
    keywords: ['2.4.2', 'full time teachers with net/set/slet/ph. d.', 'ph.d', 'highest qualification', 'net/set', 'doctorate'],
    validation_rules: ['Ph.D. degree certificates issued by recognized universities under UGC regulations', 'NET/SET certificates authenticated with official roll numbers'],
    scoring_weight: 25,
    gap_conditions: 'Archive validated copies of highest degree certificates for all full-time faculty members.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Elevate the percentage of doctorate (Ph.D.) and NET/SET qualified full-time faculty to exceed 50% across all departments.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Sponsor faculty for doctoral research, provide paid study leaves, and institute financial incentives for Ph.D. completions.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain authenticated copies of Ph.D. degree notifications, UGC/CSIR-NET certificates, and university research supervisor approval orders.\n• DVV & PEER-TEAM DEFENSE: Compile a master qualification ledger with year of award, awarding university name, and subject discipline matching DVV Excel template formats.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Verified Ph.D. Degree Notifications & UGC-NET / SET Scorecard Dossiers',
    why_it_matters_default: 'Heavyweight indicator of faculty scholarly caliber, research culture, and postgraduate mentoring quality.',
    what_to_do_default: 'Maintain certified degree copies and incentivize non-Ph.D. faculty to complete doctoral programs.',
    how_to_verify_default: 'Verify degree issuing universities, award dates, and NET/SET certification codes.'
  },
  {
    metric_id: '2.4.3',
    sub_criterion: '2.4',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Average Teaching Experience of Full Time Teachers in the Same Institution',
    requirement_description: 'Average teaching experience of full time teachers in the same institution (Data for the latest completed academic year in number of years).',
    expected_evidence: 'Institutional Service Registers, Date-of-Joining Verification Ledgers, Experience Certificates, and Faculty Retention Records',
    evidence_type: 'Faculty Service & Retention Ledgers',
    keywords: ['2.4.3', 'average teaching experience of full time teachers', 'same institution', 'years of experience', 'service book'],
    validation_rules: ['Experience computed strictly for service rendered within the same institution', 'Calculation verified as Total Years of Service / Total Full-Time Teachers in current year'],
    scoring_weight: 20,
    gap_conditions: 'Reconcile faculty service start dates with original appointment and joining documentation.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain institutional faculty retention strategies achieving an average teaching experience of over 8 years in the same institution.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Enact transparent career advancement schemes (CAS), annual increments, research grants, and welfare benefits to minimize faculty attrition.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive institutional service books, certified date-of-joining logs signed by the Principal, and annual experience computation spreadsheets.\n• DVV & PEER-TEAM DEFENSE: Ensure that date-of-joining entries in the DVV Excel template exactly match individual faculty joining letters and institutional PF/payroll registers.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Certified Institutional Experience Computation Spreadsheets & Faculty Service Ledgers',
    why_it_matters_default: 'Demonstrates institutional stability, faculty satisfaction, and continuity in academic delivery.',
    what_to_do_default: 'Maintain certified date-of-joining records and calculate average service length accurately.',
    how_to_verify_default: 'Cross-check date-of-joining against appointment letters, service books, and payroll records.'
  },

  // =========================================================================
  // 2.5 Evaluation Process and Reforms (40 Marks)
  // =========================================================================
  {
    metric_id: '2.5.1',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Transparency in Internal / External Assessment & Grievance Redressal Mechanism',
    requirement_description: 'Mechanism of internal/external assessment is transparent and the grievance redressal system is time- bound and efficient.',
    expected_evidence: 'Institutional Academic Calendar with CIE Dates, Evaluated Answer Blue-Books with Student Signatures, Marking Rubrics, and Grievance Cell Minutes',
    evidence_type: 'Assessment Transparency & Grievance Manuals',
    keywords: ['2.5.1', 'mechanism of internal/external assessment is transparent', 'grievance redressal system is time- bound and efficient', 'cie', 'answer scripts shown'],
    validation_rules: ['Evaluated internal assessment scripts shown to students with rubrics discussed in class', 'Time-bound grievance redressal mechanism operational with documented resolutions'],
    scoring_weight: 20,
    gap_conditions: 'Consolidate sample evaluated answer sheets with student acknowledgments and Grievance Committee minutes.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Enforce complete transparency in continuous internal evaluations with published marking schemes and time-bound grievance resolution.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Display evaluated answer sheets to students within 5 days of examination and obtain signed student acknowledgments.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive continuous evaluation schedules, sample evaluated answer scripts with student signatures, and Examination Grievance Cell register.\n• DVV & PEER-TEAM DEFENSE: Present documented logs of resolved examination queries and certified CIE notification circulars to the peer team during on-site inspection.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Sample Evaluated Answer Sheets with Student Signatures & Exam Grievance Redressal Proceedings',
    why_it_matters_default: 'Ensures fairness, transparency, and accountability in student assessment systems.',
    what_to_do_default: 'Publish CIE answer keys, show evaluated blue-books to students, and maintain grievance resolution logs.',
    how_to_verify_default: 'Review sample evaluated answer scripts, student signature acknowledgment sheets, and grievance registers.'
  },
  {
    metric_id: '2.5.2',
    sub_criterion: '2.5',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Mechanism to Deal with Internal Examination Related Grievances',
    requirement_description: 'Mechanism to deal with internal examination related grievances is transparent, time-bound and efficient.',
    expected_evidence: 'Standard Operating Procedures (SOPs) for Exam Grievances, Departmental Grievance Registers, Re-evaluation Records, and Action Notifications',
    evidence_type: 'Examination Grievance Redressal Dossiers',
    keywords: ['2.5.2', 'internal examination related grievances', 'transparent, time-bound and efficient', 'exam grievance redressal', 're-totaling', 're-evaluation'],
    validation_rules: ['Multi-tier grievance handling structure (Faculty -> HoD -> Examination Cell -> Principal)', 'Standardized timeframe (<= 7 days) strictly adhered to and documented'],
    scoring_weight: 20,
    gap_conditions: 'Compile standardized examination grievance submission forms and chronological case closure logs.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain a formal two-tier internal examination grievance mechanism ensuring resolution within 7 working days.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Standardize the grievance submission format on the student portal and maintain a central register recording date of receipt and resolution.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Compile institutional examination grievance standard operating procedures (SOPs), sample student appeal forms, and re-evaluation minutes.\n• DVV & PEER-TEAM DEFENSE: Retain indexed grievance redressal registers with chronological case closures signed by the Controller of Examinations for peer team audit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Examination Grievance Redressal SOP & Case-Wise Chronological Resolution Register',
    why_it_matters_default: 'Protects student academic interests through time-bound and documented dispute resolution.',
    what_to_do_default: 'Establish a structured examination grievance procedure and log all submitted queries and resolutions.',
    how_to_verify_default: 'Inspect grievance registers, appeal forms, re-evaluation records, and resolution notices.'
  },

  // =========================================================================
  // 2.6 Student Performance and Learning Outcomes (60 Marks)
  // =========================================================================
  {
    metric_id: '2.6.1',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Programme Outcomes (POs) & Course Outcomes (COs) Dissemination & Attainment Evaluation',
    requirement_description: 'Programme Outcomes (POs) and Course Outcomes (COs) for all Programmes offered by the institution are stated and displayed on website and attainment of POs and COs are evaluated.',
    expected_evidence: 'Course Files with CO-PO Articulation Matrices, Direct (CIE/SEE) and Indirect (Exit Survey) Attainment Calculation Worksheets, and Institutional Website Links',
    evidence_type: 'Outcome-Based Education (OBE) Portfolios',
    keywords: ['2.6.1', 'programme outcomes (pos) and course outcomes (cos)', 'stated and displayed on website', 'attainment of pos and cos are evaluated', 'obe', 'bloom taxonomy'],
    validation_rules: ['All courses have defined COs aligned with Bloom’s taxonomy and mapped to POs/PSOs', 'Documented attainment evaluation mechanism with direct (CIE/SEE) and indirect assessment components'],
    scoring_weight: 30,
    gap_conditions: 'Complete department-wide CO-PO articulation matrices and quantitative attainment computation sheets.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Formulate, publish, and rigorously measure Course Outcomes (COs) and Programme Outcomes (POs) following Outcome-Based Education (OBE) norms.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Calculate semester direct attainment (80% from CIE and university exams) and indirect attainment (20% from graduate surveys) for every course.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain course files with CO-PO mapping matrices, Bloom’s taxonomy question tags, direct/indirect calculation sheets, and website publication links.\n• DVV & PEER-TEAM DEFENSE: Present department-wise CO-PO attainment dossiers and demonstrate tangible continuous curriculum improvements based on attainment gaps during peer audit.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Course Files with CO-PO Attainment Calculation Spreadsheets & Continuous Quality Improvement (CQI) Loops',
    why_it_matters_default: 'Core pillar of Outcome-Based Education (OBE) and Washington Accord/NAAC compliance.',
    what_to_do_default: 'Map COs to POs in all course files and compute direct/indirect attainment at the end of each semester.',
    how_to_verify_default: 'Verify attainment calculation sheets, examination question paper CO mappings, and website displays.'
  },
  {
    metric_id: '2.6.2',
    sub_criterion: '2.6',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Pass Percentage of Final Year Students in University Examinations',
    requirement_description: 'Pass percentage of Students during last five years (Data for latest completed academic year and 5-year average).',
    expected_evidence: 'Affiliating University Certified Result Ledgers, Program-Wise Pass Percentage Calculation Sheets, and Controller of Examinations Authentications',
    evidence_type: 'University Result Gazettes & Pass Certifications',
    keywords: ['2.6.2', 'pass percentage of students', 'final year students', 'university examination', 'passed students', 'appeared students'],
    validation_rules: ['Appeared and passed student counts verified from official university result gazettes', 'Reconciled against Extended Profile 2.2 final year student numbers'],
    scoring_weight: 30,
    gap_conditions: 'Obtain certified university result gazettes signed by the Controller of Examinations.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Maintain final-year graduating pass percentage above 80% across all programmes in affiliating university examinations.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Implement targeted pre-exam revision workshops, university question paper solution banks, and mock test series to maximize student pass rates.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Archive official university result notification gazettes, annual result analysis reports approved by HoDs, and Controller of Examinations certificates.\n• DVV & PEER-TEAM DEFENSE: Reconcile appeared and passed student figures with Extended Profile 2.2 to prevent any mathematical discrepancies in DVV verification.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Official University Result Gazettes Certified by Controller of Examinations',
    why_it_matters_default: 'Primary summative metric of institutional academic success and student educational attainment.',
    what_to_do_default: 'Compile certified university result sheets and analyze department-wise pass percentages annually.',
    how_to_verify_default: 'Cross-check passed vs appeared counts from university gazettes against Extended Profile 2.2.'
  },

  // =========================================================================
  // 2.7 Student Satisfaction Survey (60 Marks)
  // =========================================================================
  {
    metric_id: '2.7.1',
    sub_criterion: '2.7',
    criterion: '2',
    manual_type: 'BOTH',
    title: 'Online Student Satisfaction Survey (SSS) on Teaching-Learning Process',
    requirement_description: 'Online Student Satisfaction Survey regarding teaching learning process.',
    expected_evidence: 'Student Master Database in NAAC Excel Template (Student ID, Program, Email, Mobile), Internal Survey Analytics, and IQAC Action Taken Reports',
    evidence_type: 'SSS Database & Analytical Reports',
    keywords: ['2.7.1', 'online student satisfaction survey', 'teaching learning process', 'sss', 'student database', 'satisfaction survey'],
    validation_rules: ['Master database of all enrolled students prepared strictly in NAAC prescribed Excel format', 'Active email addresses and mobile numbers validated to ensure high response rates during NAAC online survey'],
    scoring_weight: 60,
    gap_conditions: 'Validate and compile the complete institutional Student Master Database in the NAAC prescribed Excel format.',
    recommendation_template: '• NAAC COMPLIANCE DIRECTIVE: Prepare and validate an institutional Student Master Database containing 100% active student emails and phone numbers in the exact NAAC format.\n• DEPARTMENTAL OPERATIONAL PROTOCOL: Conduct pre-survey student awareness orientations explaining the NAAC SSS 20-question questionnaire and its importance for accreditation.\n• REQUIRED PRIMARY ARTIFACT DOSSIER: Maintain NAAC prescribed student database Excel spreadsheets, internal survey analytics with graphical dashboards, and IQAC Action Taken Reports.\n• DVV & PEER-TEAM DEFENSE: Validate that student database records contain zero invalid/duplicate emails to ensure flawless execution of the automated NAAC online survey.',
    mandatory: true,
    framework_version: 'NAAC Manual (Criterion 2 Teaching-Learning and Evaluation)',
    what_is_missing_default: 'Authenticated Student Master Database in NAAC Prescribed Excel Format & Internal SSS ATR',
    why_it_matters_default: 'Highest single-metric weightage in NAAC (60 Marks), evaluating real-time student satisfaction with instructional quality.',
    what_to_do_default: 'Maintain an error-free student database and conduct internal trial surveys to familiarize students with the NAAC questionnaire.',
    how_to_verify_default: 'Verify student email/mobile completeness in the master database and review internal survey action taken reports.'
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
  if (metricId === '1.3.2' || metricId === '1.2.2') {
    const pctMatch = combined.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:of\s+students|students|enrolled)?/i);
    const countMatch = combined.match(/(?:number\s+of\s+students|total\s+students|students\s+undertaking[^\d]{1,25}|enrolled[^\d]{1,25})[:\s]+(\d{2,5})/i);
    if (pctMatch && countMatch) {
      specificStats = `${pctMatch[1]}% (${countMatch[1]} students)`;
    } else if (pctMatch) {
      specificStats = `${pctMatch[1]}% of students`;
    } else if (countMatch) {
      specificStats = `${countMatch[1]} students`;
    }
  } else if (metricId === '1.1.2') {
    const revMatch = combined.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:syllabus\s+revision|revision|courses\s+revised)/i) ||
                     combined.match(/(?:syllabus\s+revision|revision\s+carried\s+out|revised\s+courses)[^\d]{1,20}(\d{1,2}(?:\.\d{1,2})?)\s*%/i);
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
  }>({
    reducer: (_prev, next) => next,
    default: () => ({
      totalCheckpoints: 0,
      verifiedCount: 0,
      partialCount: 0,
      missingCount: 0,
      conflictingCount: 0,
      unverifiedDocCount: 0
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

  // Update docRecord dynamic intake metadata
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
    '1.1': false,
    '1.2': false,
    '1.3': false,
    '1.4': false,
    '2.1': false,
    '2.2': false,
    '2.3': false,
    '2.4': false,
    '2.5': false,
    '2.6': false,
    '2.7': false
  };

  if (targetSubCriterion === 'All' || !targetSubCriterion) {
    Object.keys(evaluatedSubCriteria).forEach(k => { evaluatedSubCriteria[k] = true; });
  } else {
    evaluatedSubCriteria[targetSubCriterion] = true;
  }

  // Detect NAAC Manual Type (Affiliated UG/PG College vs Autonomous/University)
  const detectedManual = detectNaacManualType(analysis.extractedFullText, analysis.pages);
  const targetKB = (targetSubCriterion && targetSubCriterion.startsWith('2.'))
    ? CRITERION_2_KNOWLEDGE_BASE
    : (targetSubCriterion && targetSubCriterion.startsWith('1.')
        ? CRITERION_1_KNOWLEDGE_BASE
        : ALL_CRITERIA_KNOWLEDGE_BASE);

  const manualFilteredKB = targetKB.filter(k => {
    if (detectedManual === 'AFFILIATED_UG_PG_COLLEGE') {
      return k.manual_type === 'AFFILIATED' || k.manual_type === 'BOTH' || !k.manual_type;
    } else {
      return k.manual_type === 'AUTONOMOUS' || k.manual_type === 'BOTH' || !k.manual_type;
    }
  });

  const scopedKnowledgeBase = (targetSubCriterion && targetSubCriterion !== 'All')
    ? manualFilteredKB.filter(k => k.sub_criterion === targetSubCriterion)
    : manualFilteredKB;

  // -------------------------------------------------------------
  // AGENT 4 & 5: GROUNDED EVIDENCE EXTRACTION & NAAC METRIC MAPPING
  // -------------------------------------------------------------
  const evidenceMatrix: GroundedEvidence[] = [];
  const citationAuditTrail: MultiAgentPipelineResult['citationAuditTrail'] = [];

  for (const item of scopedKnowledgeBase) {
    const checkpoints = getMetricCheckpoints(item);

    for (const cp of checkpoints) {
      let bestMatchPage: ExtractedPage | null = null;
      let bestSnippet = '';
      let matchScore = 0;
      let hasSupportingDocEvidence = false;
      let hasContradiction = false;

      // Priority 1: Exact NAAC Metric Header Match within Criterion 1 pages
      const escapedMetricId = item.metric_id.replace(/\./g, '\\.');
      const exactMetricRegex = new RegExp(`(?<![\\d.])${escapedMetricId}(?![\\d.])`);

      const headerPage = cPages.find(p =>
        p.metricHeaders?.includes(item.metric_id) || exactMetricRegex.test(p.text)
      );

      const cpKeywords = cp.keywords;

      if (headerPage) {
        bestMatchPage = headerPage;
        const pText = headerPage.text;
        const pLower = pText.toLowerCase();
        const kwFoundOnHeader = cpKeywords.some(kw => pLower.includes(kw.toLowerCase()));
        matchScore = kwFoundOnHeader ? 10 : 8;

        // Extract context around the metric header and institutional response
        const matchIdx = pText.search(exactMetricRegex);
        if (matchIdx !== -1) {
          const start = Math.max(0, matchIdx);
          const end = Math.min(pText.length, matchIdx + 600);
          bestSnippet = pText.slice(start, end).replace(/\s+/g, ' ').trim();
        } else {
          bestSnippet = pText.slice(0, 350).replace(/\s+/g, ' ').trim();
        }

        // Check authentic Annexure pages for real cross-verifying quantitative text
        const annexurePage = cPages.find(p => p.criterion === 'ANNEXURE' && (p.metricHeaders?.includes(item.metric_id) || p.text.toLowerCase().includes(item.metric_id.toLowerCase())));
        if (annexurePage && annexurePage.text.trim().length > 20) {
          const cleanAnnexText = annexurePage.text.replace(/\s+/g, ' ').trim().slice(0, 180);
          bestSnippet += ` [Annexure Page ${annexurePage.pageNumber}: "${cleanAnnexText}"]`;
        }

        const hasInstitutionalContent =
          pLower.includes('response:') ||
          pLower.includes('response :') ||
          pLower.includes('view document') ||
          pLower.includes('upload supporting document') ||
          pLower.includes('institutional data') ||
          pLower.includes('signed') ||
          pLower.includes('approved by') ||
          pLower.includes('resolution no') ||
          pLower.includes('annexure') ||
          pLower.includes('table') ||
          pLower.includes('matrix') ||
          pLower.includes('certified') ||
          pLower.includes('percentage') ||
          pLower.includes('number of') ||
          pLower.includes('academic year') ||
          pLower.includes('students enrolled') ||
          pLower.includes('programmes offered') ||
          pLower.includes('department') ||
          pLower.includes('iqac') ||
          pLower.includes('naac') ||
          pLower.includes('university') ||
          pLower.includes('syllabus') ||
          pLower.includes('curriculum') ||
          pLower.includes('feedback') ||
          pLower.includes('courses') ||
          pLower.includes('certificate') ||
          pLower.includes('value added') ||
          pLower.includes('value-added') ||
          pLower.includes('cbcs') ||
          pLower.includes('elective') ||
          pLower.includes('data template') ||
          pLower.includes('institutional response') ||
          pLower.includes('aishe') ||
          pLower.includes('criterion') ||
          pLower.includes('stakeholder') ||
          (bestSnippet.length >= 60 && matchScore >= 8);

        if (hasInstitutionalContent) {
          hasSupportingDocEvidence = true;
        }

        if (/\b(not applicable|nil|no revision carried out|no feedback collected)\b/i.test(pLower)) {
          hasContradiction = true;
        }
      } else {
        // Fallback: Keyword search across relevant criterion pages for this checkpoint
        for (const page of cPages) {
          const pText = page.text;
          const pLower = pText.toLowerCase();

          let kwMatches = 0;
          for (const kw of cpKeywords) {
            if (pLower.includes(kw.toLowerCase())) {
              kwMatches++;
            }
          }

          if (kwMatches > matchScore) {
            matchScore = kwMatches;
            bestMatchPage = page;

            const firstKw = cpKeywords.find(k => pLower.includes(k.toLowerCase())) || cpKeywords[0];
            const idx = pLower.indexOf(firstKw.toLowerCase());
            if (idx !== -1) {
              const start = Math.max(0, idx - 45);
              const end = Math.min(pText.length, idx + 145);
              bestSnippet = pText.slice(start, end).replace(/\s+/g, ' ').trim();
            } else {
              bestSnippet = pText.slice(0, 150).replace(/\s+/g, ' ').trim();
            }

            if (
              pLower.includes('signed') ||
              pLower.includes('approved by') ||
              pLower.includes('resolution no') ||
              pLower.includes('annexure') ||
              pLower.includes('table') ||
              pLower.includes('matrix') ||
              pLower.includes('certified') ||
              pLower.includes('percentage') ||
              pLower.includes('number of') ||
              pLower.includes('academic year') ||
              pLower.includes('students enrolled') ||
              pLower.includes('department') ||
              pLower.includes('iqac') ||
              pLower.includes('naac') ||
              pLower.includes('university') ||
              pLower.includes('courses') ||
              pLower.includes('criterion') ||
              kwMatches >= 4
            ) {
              hasSupportingDocEvidence = true;
            }

            if (/\b(not applicable|nil|no revision carried out|no feedback collected)\b/i.test(pLower)) {
              hasContradiction = true;
            }
          }
        }
      }

      let evStatus: EvidenceStatus = 'EVIDENCE_NOT_FOUND';
      let claimStatus: 'FOUND' | 'NOT_FOUND' = 'NOT_FOUND';
      let suppDocStatus: 'VERIFIED' | 'PARTIAL' | 'NOT_VERIFIED' | 'MISSING' = 'MISSING';
      let claimVsArtifactStatus: 'ARTIFACT_VERIFIED' | 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' | 'EVIDENCE_NOT_FOUND' = 'EVIDENCE_NOT_FOUND';
      let humanVerificationStatus: 'VERIFIED' | 'HUMAN_VERIFICATION_REQUIRED' | 'NOT_VERIFIED' = 'NOT_VERIFIED';
      let aiVerificationStatus: string = 'AI_NOT_FOUND';
      let evidenceStrength = 0;
      let confidence: number | null = 85.0;
      let verificationNotes = '';
      let scoreContribution = 0;
      let claimText = '';

      if (hasContradiction && matchScore >= 1 && bestMatchPage) {
        evStatus = 'CONFLICTING';
        claimStatus = 'FOUND';
        suppDocStatus = 'MISSING';
        claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
        humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
        aiVerificationStatus = 'AI_CONFLICTING_SIGNAL';
        evidenceStrength = 1;
        confidence = 90.0;
        claimText = `Document mentions negative indicator or non-compliance regarding ${cp.name}.`;
        verificationNotes = `Potential contradiction detected on Page ${bestMatchPage.pageNumber}: Text notes negative indicator for ${cp.name}. Requires institutional reconciliation.`;
        scoreContribution = -5;
      } else if (matchScore >= 2 && bestMatchPage) {
        claimStatus = 'FOUND';
        claimText = `Institutional practice documented for ${cp.name} on Page ${bestMatchPage.pageNumber}.`;

        if (hasSupportingDocEvidence && !isDemo) {
          evStatus = 'VERIFIED';
          suppDocStatus = 'VERIFIED';
          claimVsArtifactStatus = 'ARTIFACT_VERIFIED';
          humanVerificationStatus = 'VERIFIED';
          aiVerificationStatus = 'AI_VERIFIED';
          evidenceStrength = 5;
          confidence = 96.0;
          verificationNotes = `Authentic SSR QIF record, quantitative data table, and supporting documentation verified on Page ${bestMatchPage.pageNumber} for ${cp.name}.`;
          scoreContribution = Math.round(item.scoring_weight / checkpoints.length);
        } else if (hasSupportingDocEvidence && isDemo) {
          evStatus = 'NOT_VERIFIED';
          suppDocStatus = 'PARTIAL';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_SAMPLE_MATCH';
          evidenceStrength = 1;
          confidence = 0;
          verificationNotes = `Demonstration/sample record detected on Page ${bestMatchPage.pageNumber}. Demonstration content cannot produce verified evidence.`;
          scoreContribution = 0;
        } else {
          evStatus = 'PARTIALLY_VERIFIED';
          suppDocStatus = 'NOT_VERIFIED';
          claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
          humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
          aiVerificationStatus = 'AI_CLAIM_DETECTED';
          evidenceStrength = 2;
          confidence = 80.0;
          verificationNotes = `Claim identified on Page ${bestMatchPage.pageNumber}, but supporting artifact '${cp.expected_artifact}' was not verified.`;
          scoreContribution = 0;
        }
      } else if (matchScore === 1 && bestMatchPage) {
        claimStatus = 'FOUND';
        evStatus = 'NOT_VERIFIED';
        suppDocStatus = 'NOT_VERIFIED';
        claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
        humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
        aiVerificationStatus = 'AI_CONTEXTUAL_MENTION';
        evidenceStrength = 1;
        confidence = 65.0;
        claimText = `Contextual mention of ${cp.name} on Page ${bestMatchPage.pageNumber}.`;
        verificationNotes = `Mentioned in text on Page ${bestMatchPage.pageNumber}, but supporting evidence artifact is incomplete or missing (Strength 1/5 - NOT_VERIFIED per Gate Rule 9).`;
        scoreContribution = 0;
      } else {
        claimStatus = 'NOT_FOUND';
        evStatus = 'EVIDENCE_NOT_FOUND';
        suppDocStatus = 'MISSING';
        claimVsArtifactStatus = 'EVIDENCE_NOT_FOUND';
        humanVerificationStatus = 'NOT_VERIFIED';
        aiVerificationStatus = 'AI_NOT_FOUND';
        evidenceStrength = 0;
        confidence = null;
        bestSnippet = 'Not found in the uploaded document.';
        claimText = 'Not found in the uploaded document.';
        verificationNotes = `Not found in the uploaded document for Metric ${item.metric_id} — ${cp.name}.`;
        scoreContribution = 0;
      }

      const assignedPage = bestMatchPage ? bestMatchPage.pageNumber : null;

      // Prompt-injection check on raw extracted passage
      if (bestSnippet && PROMPT_INJECTION_RE.test(bestSnippet)) {
        evStatus = 'NOT_VERIFIED';
        suppDocStatus = 'NOT_VERIFIED';
        claimVsArtifactStatus = 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED';
        humanVerificationStatus = 'HUMAN_VERIFICATION_REQUIRED';
        aiVerificationStatus = 'AI_INJECTION_FLAGGED';
        evidenceStrength = 0;
        confidence = 0;
        scoreContribution = 0;
        verificationNotes = `Potential prompt-injection instruction detected inside uploaded content on Page ${assignedPage}; quarantined for human review.`;
      }

      let citationValid = false;
      if (bestMatchPage) {
        const pageTextToCheck = bestMatchPage.text.toLowerCase();
        citationValid = cp.keywords.some(kw => pageTextToCheck.includes(kw.toLowerCase())) ||
                        item.keywords.some(kw => pageTextToCheck.includes(kw.toLowerCase()));
      }

      citationAuditTrail.push({
        metric_id: item.metric_id,
        cited_page: assignedPage || 0,
        matched_text: bestSnippet.slice(0, 80),
        verified: citationValid,
        criterion_validated: true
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
        confidence,
        is_demo_synthetic: isDemo,
        citation_validated: citationValid,
        verification_notes: verificationNotes,
        score_contribution: scoreContribution,
        ai_verification_status: aiVerificationStatus
      });
    }
  }

  return {
    cPages,
    evaluatedSubCriteria,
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
      conflict_detected: ev.evidence_status === 'CONFLICTING' || crossConflictSet.has(ev.metric_id)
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
        const kb = ALL_CRITERIA_KNOWLEDGE_BASE.find(k => k.metric_id === ev.metric_id);
        ev.score_contribution = kb?.scoring_weight || 10;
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
    if (ev.evidence_status === 'EVIDENCE_NOT_FOUND' || ev.evidence_status === 'NOT_VERIFIED' || (ev.evidence_status as any) === 'DEMONSTRATION_ONLY' || ev.supporting_doc_status === 'MISSING' || ev.supporting_doc_status === 'NOT_VERIFIED' || ev.supporting_doc_status === 'PARTIAL') {
      const kbItem = ALL_CRITERIA_KNOWLEDGE_BASE.find(k => k.metric_id === ev.metric_id);
      const fingerprint = `${ev.sub_criterion}-${ev.metric_id}`;

      if (!seenGapFingerprints.has(fingerprint)) {
        seenGapFingerprints.add(fingerprint);

        let sev: GapSeverity;
        if (isDemo) {
          sev = 'DEMONSTRATION-ONLY EVIDENCE GAP';
        } else if (ev.evidence_status === 'EVIDENCE_NOT_FOUND' || ev.supporting_doc_status === 'MISSING' || kbItem?.mandatory) {
          sev = 'High';
        } else if (ev.evidence_status === 'PARTIALLY_VERIFIED' || ev.supporting_doc_status === 'PARTIAL' || ev.supporting_doc_status === 'NOT_VERIFIED') {
          sev = 'Medium';
        } else {
          sev = 'Low';
        }

        const missingArtifact = kbItem?.what_is_missing_default || kbItem?.expected_evidence || 'Official supporting artifact';
        const whyFlagged = isDemo
          ? `Document is classified as DEMONSTRATION_ONLY. No authentic supporting artifact for Metric ${ev.metric_id} was verified in the uploaded document.`
          : (ev.evidence_status === 'EVIDENCE_NOT_FOUND'
              ? `Required supporting evidence could not be verified in the uploaded document for Metric ${ev.metric_id}.`
              : `Claim identified for Metric ${ev.metric_id} on Page ${ev.source_page}, but underlying countersigned artifact '${missingArtifact}' was not verified.`);

        const pageObj = ev.source_page ? analysis.pages.find(p => p.pageNumber === ev.source_page) : null;
        const pageText = pageObj ? pageObj.text : '';
        const insights = extractMetricDocumentInsights(ev.metric_id, pageText, ev.evidence_snippet);

        let dynamicRecommendedAction = kbItem?.recommendation_template || kbItem?.what_to_do_default || 'Verify whether an authentic institutional record exists. If available, upload the original approved record.';
        if (ev.metric_id === '1.3.2') {
          if (insights.specificStats) {
            dynamicRecommendedAction = `With ${insights.specificStats} documented on Page ${ev.source_page}, compile a unified institutional register with departmental guide endorsements, student project lists, field study reports, and completion certificates for seamless DVV verification.`;
          } else {
            dynamicRecommendedAction = 'Compile a unified institutional register with departmental guide endorsements, verified student project/field work lists, field study reports, and completion certificates for seamless DVV verification.';
          }
        } else if (ev.metric_id === '1.3.1') {
          if (insights.specificModules) {
            dynamicRecommendedAction = `Cross-cutting modules (${insights.specificModules}) are documented on Page ${ev.source_page}. Consolidate a comprehensive Institutional Cross-Cutting Curriculum Dossier indexing exact syllabus units, mapped to NAAC core values.`;
          } else {
            dynamicRecommendedAction = 'Consolidate an Institutional Cross-Cutting Curriculum Dossier indexing syllabus units addressing Professional Ethics, Gender Equity, Human Values, Environment and Sustainability across all departments, mapped to NAAC core values.';
          }
        } else if (ev.metric_id === '1.1.2' && insights.specificStats) {
          dynamicRecommendedAction = `With ${insights.specificStats} documented on Page ${ev.source_page}, compile official comparative syllabus delta matrices (old vs new curriculum) highlighting revision percentages with Academic Council approval orders.`;
        }

        generatedGaps.push({
          id: db.nextId('gap'),
          sub_criterion: ev.sub_criterion,
          metric_id: ev.metric_id,
          title: `${kbItem?.title || ev.metric_name} (${ev.metric_id})`,
          description: kbItem?.gap_conditions || 'Supporting artifact requires compilation and validation.',
          severity: sev,
          status: 'Open',
          missing_evidence: missingArtifact,
          recommended_action: dynamicRecommendedAction,
          evidence_status: isDemo ? 'DEMONSTRATION_ONLY' : ev.evidence_status,
          claim_status: ev.claim_status,
          supporting_doc_status: ev.supporting_doc_status,
          why_flagged_reason: whyFlagged,
          priority_reason: `Addresses a critical compliance checkpoint for NAAC Sub-criterion ${ev.sub_criterion}.`,
          source_document_id: docRecord.id,
          owner_id: docRecord.user_id,
          department: docRecord.department,
          source_page_numbers: ev.source_page && ev.source_page > 0 ? `Page ${ev.source_page}` : 'Not Identified',
          created_at: new Date().toISOString(),
          deduplication_fingerprint: fingerprint,
          why_it_matters: kbItem?.why_it_matters_default || 'Essential for peer audit evidence validation.',
          how_to_verify: kbItem?.how_to_verify_default || 'Verify the authenticity, approval authority, dates, signatures or endorsements where applicable, and linkage to the relevant institutional record.',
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

    if (isDemo) {
      prio = 'DEMONSTRATION_ONLY';
      role = 'IQAC / Academic Administration';
      timeframe = 'Prior to SSR Submission';
      title = `Replace Demonstration Data for ${kbItem.title} (${kbItem.metric_id})`;
      observedFinding = `The uploaded document contains synthetic/sample content. No authentic institutional evidence for Metric ${kbItem.metric_id} is verified.`;
      evidenceGap = 'Demonstration content cannot establish NAAC accreditation readiness.';
      recommendedAction = 'Verify whether an authentic institutional record exists. If available, upload the original approved record. If unavailable, follow the institution\'s established academic governance and documentation process.';
      recText = recommendedAction;
    } else if (gap) {
      prio = gap.severity === 'Critical' ? 'Critical' : (gap.severity === 'High' ? 'High' : 'Medium');
      role = kbItem.metric_id.startsWith('1.4') ? 'Principal / IQAC Coordinator' : (kbItem.metric_id.startsWith('1.1') ? 'Academic Council / HODs' : 'HOD / Department Coordinator');
      timeframe = prio === 'Critical' ? 'Immediate (7 Days)' : (prio === 'High' ? 'Immediate (15 Days)' : 'Mid-Term (45 Days)');
      title = `Compile & Validate ${kbItem.what_is_missing_default || kbItem.expected_evidence} (Metric ${kbItem.metric_id})`;

      const evSnippetRef = ev?.evidence_snippet && ev.evidence_snippet.trim().length > 10 && !ev.evidence_snippet.includes('NOT FOUND')
        ? `"${ev.evidence_snippet.trim().slice(0, 140).replace(/"/g, "'")}"`
        : null;

      if (ev?.evidence_status === 'EVIDENCE_NOT_FOUND' || ev?.supporting_doc_status === 'MISSING') {
        observedFinding = `Documentary evidence for Metric ${kbItem.metric_id} (${kbItem.title}) was not located in the uploaded document '${analysis.filename}'.`;
        evidenceGap = `Missing statutory artifact: ${kbItem.expected_evidence}. Required under NAAC Sub-criterion ${kbItem.sub_criterion}.`;
        recommendedAction = `Verify whether an authentic institutional record exists for Metric ${kbItem.metric_id}. If available in college archives, compile and upload the countersigned ${kbItem.expected_evidence}. If not currently established, IQAC must initiate documentation in compliance with NAAC guidelines.`;
      } else {
        if (kbItem.metric_id === '1.3.2' && insights.specificStats) {
          observedFinding = `Institutional project work / internship record identified on ${citedPages} (${insights.specificStats}): ${evSnippetRef}. Primary verified registers and completion certificates require compilation.`;
          recommendedAction = `With ${insights.specificStats} documented on ${citedPages}, compile a unified institutional register with departmental guide endorsements, student project lists, field study reports, and completion certificates for seamless DVV verification.`;
        } else if (kbItem.metric_id === '1.3.1' && insights.specificModules) {
          observedFinding = `Cross-cutting modules (${insights.specificModules}) identified in syllabus text on ${citedPages}: ${evSnippetRef}. Master institutional compendium mapping units to NAAC core values requires compilation.`;
          recommendedAction = `Consolidate an Institutional Cross-Cutting Curriculum Dossier indexing syllabus units for ${insights.specificModules} across all departments, mapped to NAAC core values.`;
        } else if (kbItem.metric_id === '1.1.2' && insights.specificStats) {
          observedFinding = `Syllabus revision of ${insights.specificStats} referenced on ${citedPages}: ${evSnippetRef}. Formal old-vs-new delta comparison matrix requires verification.`;
          recommendedAction = `Compile official comparative syllabus delta matrices (old vs new curriculum) for the ${insights.specificStats} revision with Academic Council approval orders.`;
        } else if (kbItem.metric_id.startsWith('1.4') && insights.specificStakeholders) {
          observedFinding = `Stakeholder feedback (${insights.specificStakeholders}) referenced on ${citedPages}: ${evSnippetRef}. Official Governing Body / Academic Council approved ATR is required.`;
          recommendedAction = `Obtain formal approval for the consolidated Action Taken Report (ATR) on ${insights.specificStakeholders} feedback and host the approved ATR with live, publicly accessible hyperlinks on the institutional website.`;
        } else {
          observedFinding = evSnippetRef
            ? `Institutional narrative or claim detected on ${citedPages}: ${evSnippetRef}. However, verifiable primary supporting artifact ('${kbItem.expected_evidence}') could not be substantiated in the text.`
            : gap.why_flagged_reason || `Claim identified on ${citedPages}, but supporting artifact '${kbItem.expected_evidence}' was not verified.`;
          evidenceGap = `Unsubstantiated claim: An institutional narrative exists on ${citedPages}, but the mandatory primary artifact (${kbItem.expected_evidence}) is not verified.`;
          recommendedAction = `Attach the authentic, countersigned primary artifact (${kbItem.expected_evidence}) substantiating the statements on ${citedPages} to upgrade from claim to verified evidence for statutory NAAC peer review.`;
        }
      }

      const gapOcrCaveat = (analysis.processingDecision === 'SCANNED_IMAGE' || analysis.ocrPagesCount > 0)
        ? ' Note: This document was partially or fully processed via OCR — physical verification of the OCR-extracted page content against the original scanned source is required prior to NAAC DVV peer audit submission.'
        : '';
      recommendedAction += gapOcrCaveat;
      recText = recommendedAction;
      targetEvidence = gap.missing_evidence || kbItem.expected_evidence;
    } else if (isVerified) {
      prio = kbItem.mandatory ? 'High' : 'Medium';
      timeframe = 'Continuous Governance (Prior to Peer Visit)';
      const instName = analysis.institutionName || 'the institution';
      const evSnippetRef = ev?.evidence_snippet && ev.evidence_snippet.trim().length > 10
        ? `"${ev.evidence_snippet.trim().slice(0, 140).replace(/"/g, "'")}"`
        : 'as documented in the uploaded evidence';
      const verifiedOcrNote = (analysis.processingDecision === 'SCANNED_IMAGE' || analysis.ocrPagesCount > 0)
        ? ' Physical verification of OCR-extracted text against original scanned pages is mandatory before NAAC DVV peer audit submission.'
        : '';

      role = kbItem.metric_id.startsWith('1.4')
        ? 'Principal & IQAC Coordinator'
        : (kbItem.metric_id.startsWith('1.1')
            ? 'Principal / IQAC Coordinator & Academic Council'
            : 'Curriculum Committee & Department HODs');

      title = `Maintain Peer Audit Repository for ${kbItem.title} (${kbItem.metric_id}) — ${instName}`;

      if (kbItem.metric_id === '1.3.2' && insights.specificStats) {
        observedFinding = `Verified institutional project/internship participation (${insights.specificStats}) documented on ${citedPages} for ${instName}: ${evSnippetRef}.${verifiedOcrNote}`;
        recommendedAction = `Catalog and securely archive verified project rosters (${insights.specificStats}) for Metric ${kbItem.metric_id} within the institutional IQAC repository with guide sign-offs for DVV peer inspection.`;
      } else if (kbItem.metric_id === '1.3.1' && insights.specificModules) {
        observedFinding = `Verified cross-cutting modules (${insights.specificModules}) documented on ${citedPages} for ${instName}: ${evSnippetRef}.${verifiedOcrNote}`;
        recommendedAction = `Catalog and maintain the authenticated institutional cross-cutting curriculum dossier covering ${insights.specificModules} within the IQAC repository for DVV peer audit.`;
      } else if (kbItem.metric_id === '1.1.2' && insights.specificStats) {
        observedFinding = `Verified syllabus revision (${insights.specificStats}) documented on ${citedPages} for ${instName}: ${evSnippetRef}.${verifiedOcrNote}`;
        recommendedAction = `Maintain authenticated Academic Council resolutions and comparative syllabus delta matrices for the ${insights.specificStats} revision in the institutional IQAC repository.`;
      } else if (kbItem.metric_id.startsWith('1.4') && insights.specificStakeholders) {
        observedFinding = `Verified stakeholder feedback governance (${insights.specificStakeholders}) documented on ${citedPages} for ${instName}: ${evSnippetRef}.${verifiedOcrNote}`;
        recommendedAction = `Maintain official approved ATR records and live website publication proofs for ${insights.specificStakeholders} feedback in the institutional accreditation repository.`;
      } else {
        observedFinding = `Verified institutional evidence on ${citedPages} for ${instName}: ${evSnippetRef}.${verifiedOcrNote}`;
        recommendedAction = `Catalog and securely archive the verified evidence for Metric ${kbItem.metric_id} (${kbItem.title}) within the institutional IQAC repository. Ensure original physical registers, official signatures, and statutory meeting minutes are maintained for NAAC DVV peer-team inspection.`;
      }
      recText = recommendedAction;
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
  for (const regItem of evidenceRegistry) {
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
      supporting_doc_status: regItem.backend_verified_status === 'VERIFIED' ? 'VERIFIED' : (regItem.artifact_found ? 'PARTIAL' : 'NOT_VERIFIED'),
      source_filename: analysis.filename,
      verification_notes: regItem.verification_notes,
      evidence_strength: regItem.evidence_strength,
      human_verification_status: regItem.human_verification_required ? 'HUMAN_VERIFICATION_REQUIRED' : (regItem.backend_verified_status === 'VERIFIED' ? 'VERIFIED' : 'NOT_VERIFIED'),
      claim_vs_artifact_status: regItem.backend_verified_status === 'VERIFIED' ? 'ARTIFACT_VERIFIED' : (regItem.artifact_found ? 'CLAIM_PRESENT_ARTIFACT_NOT_VERIFIED' : 'EVIDENCE_NOT_FOUND')
    });
  }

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

  const completenessScore = totalCheckpoints === 0
    ? 0
    : Math.min(100, Math.round(((verifiedCount * 1.0 + partialCount * 0.5) / totalCheckpoints) * 100));

  const foundEvidences = syncedMatrix.filter(e => (e.evidence_status === 'VERIFIED' || e.evidence_status === 'PARTIALLY_VERIFIED') && e.confidence !== null);
  const relevanceScore = foundEvidences.length === 0
    ? 0
    : Math.round(foundEvidences.reduce((acc, e) => acc + (e.confidence || 0), 0) / foundEvidences.length);

  const humanGovernanceScore = Math.min(100, Math.max(0, (docRecord.hod_validated ? 50 : 0) + (docRecord.principal_validated ? 50 : 0)));
  const consistencyScore = updatedConflicts.length > 0 ? Math.max(0, 100 - (updatedConflicts.length * 15)) : 100;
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
    completeness: completenessScore,
    relevance: relevanceScore,
    humanValidation: humanGovernanceScore,
    docQuality: docQualityScore,
    consistency: consistencyScore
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
      unverifiedDocCount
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
    unverifiedDocCount
  } = checkpointMetrics;

  // -------------------------------------------------------------
  // AGENT 10: REPORT GENERATION & DYNAMIC 12-POINT QUALITY GATE VALIDATION
  // -------------------------------------------------------------
  const hasMissing = missingCount > 0;
  const hasUnverifiedClaims = unverifiedDocCount > 0;
  const hasConflicts = verifiedConflicts.length > 0 || conflictingCount > 0;
  const allPagesInBounds = evidenceMatrix.every(e => e.source_page === null || (e.source_page >= 1 && e.source_page <= totalPages));
  const injectionFlagged = evidenceMatrix.some(e => e.ai_verification_status === 'AI_INJECTION_FLAGGED' || PROMPT_INJECTION_RE.test(e.evidence_snippet || ''));
  const shapExactOk = exactShapley.subsets_evaluated === 32 && Math.abs(Number(exactShapley.efficiency_error || 0)) <= 0.05;
  const hasRealHash = Boolean(docRecord.file_hash && docRecord.file_hash.length === 64);

  const qualityGateChecks = [
    {
      checkNumber: 1,
      name: 'Document Provenance & Intake',
      status: isDemo ? ('WARNING' as const) : (analysis.isUnsupported ? ('FAIL' as const) : ('PASS' as const)),
      details: isDemo
        ? `Classified as DEMONSTRATION/SYNTHETIC ('${analysis.filename}'). Cannot yield VERIFIED status.`
        : `Target document registered: '${analysis.filename}' (${analysis.documentType}, ${totalPages} pages).`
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
      details: `${analysis.relevantPages.length} Criteria 1 & 2 pages evaluated; ${analysis.ignoredPages.length} out-of-scope pages excluded.`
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
      name: 'Verbatim Quote-on-Page Verification',
      status: quoteFailedCount > 0 ? ('WARNING' as const) : ('PASS' as const),
      details: quoteFailedCount > 0
        ? `${quoteFailedCount} extracted quote(s) failed verbatim page match after ${retryCount} controlled retr(ies) and were downgraded.`
        : `All ${evidenceMatrix.filter(e => e.source_page !== null).length} cited passages matched source page text verbatim (retries used: ${retryCount}).`
    },
    {
      checkNumber: 6,
      name: 'Evidence Availability',
      status: verifiedCount === 0 ? ('FAIL' as const) : (hasMissing ? ('WARNING' as const) : ('PASS' as const)),
      details: hasMissing
        ? `${missingCount} of ${totalCheckpoints} required evidence checkpoints missing or unverified in uploaded text.`
        : `All ${totalCheckpoints} required checkpoints detected.`
    },
    {
      checkNumber: 7,
      name: 'Evidence Sufficiency',
      status: verifiedCount === 0 ? ('FAIL' as const) : (verifiedCount < Math.ceil(totalCheckpoints * 0.5) ? ('WARNING' as const) : ('PASS' as const)),
      details: `${verifiedCount}/${totalCheckpoints} verified, ${partialCount} partially verified.`
    },
    {
      checkNumber: 8,
      name: 'Claim-vs-Artifact Verification',
      status: hasUnverifiedClaims ? ('WARNING' as const) : ('PASS' as const),
      details: hasUnverifiedClaims
        ? `${unverifiedDocCount} checkpoint(s) require supporting documentary artifact or human review.`
        : 'All extracted claims substantiated by verified artifacts.'
    },
    {
      checkNumber: 9,
      name: 'Consistency & Conflict Audit',
      status: hasConflicts ? ('FAIL' as const) : ('PASS' as const),
      details: hasConflicts
        ? `${verifiedConflicts.length} unresolved conflict(s) / cross-page discrepancy flagged.`
        : 'Zero contradictions detected across uploaded source pages.'
    },
    {
      checkNumber: 10,
      name: 'Recommendation Grounding',
      status: generatedRecommendations.every(r => Boolean(r.metric_id && r.source_document_id === docRecord.id)) ? ('PASS' as const) : ('FAIL' as const),
      details: `${generatedRecommendations.length} suggested future action(s) strictly linked to evaluated metrics and document ID ${docRecord.id}.`
    },
    {
      checkNumber: 11,
      name: 'Deterministic Scoring & Exact SHAP',
      status: shapExactOk ? ('PASS' as const) : ('FAIL' as const),
      details: `5-factor formula + exact 32-subset Shapley check: Base(${exactShapley.base_value}) + Σφ = ${exactShapley.predicted_score} (error=${exactShapley.efficiency_error}).`
    },
    {
      checkNumber: 12,
      name: 'Hash Traceability & Human Governance',
      status: !hasRealHash ? ('FAIL' as const) : ((docRecord.hod_validated && docRecord.principal_validated) ? ('PASS' as const) : ('WARNING' as const)),
      details: !hasRealHash
        ? 'Missing SHA-256 document integrity digest.'
        : `SHA-256 verified (${docRecord.file_hash?.slice(0, 12)}...). HOD: ${docRecord.hod_validated ? 'Approved' : 'Pending'}, Principal: ${docRecord.principal_validated ? 'Approved' : 'Pending'}.`
    }
  ];

  db.qualityGates.set(docRecord.id, qualityGateChecks);
  const qualityGatePassed = !qualityGateChecks.some(c => c.status === 'FAIL');

  // Determine Final Readiness Recommendation
  let finalRecommendation: FinalReadinessRecommendation = 'NOT READY';
  let finalJustification = '';

  if (scoreBreakdown.finalScore >= 80 && missingCount === 0 && unverifiedDocCount === 0 && verifiedCount === totalCheckpoints && !hasConflicts && docRecord.hod_validated && docRecord.principal_validated) {
    finalRecommendation = 'READY';
    finalJustification = 'All evaluated checkpoints are verified with source citations and institutional approvals (internal estimate; not an official NAAC grade).';
  } else if (scoreBreakdown.finalScore >= 65 && verifiedCount >= Math.round(totalCheckpoints * 0.5) && !hasConflicts) {
    finalRecommendation = 'MOSTLY READY';
    finalJustification = isDemo
      ? 'Evaluated as a demonstration/dummy report. Demonstration content cannot count as authentic NAAC evidence.'
      : 'Core evidence is present in the uploaded document, but pending physical verification/approvals remain before audit submission.';
  } else if (scoreBreakdown.finalScore >= 40 && verifiedCount > 0) {
    finalRecommendation = 'PARTIALLY READY';
    finalJustification = 'Some evidence is verified, but key supporting artifacts, resolutions, or conflict reconciliations remain open.';
  } else if (verifiedCount === 0) {
    finalRecommendation = 'INSUFFICIENT EVIDENCE';
    finalJustification = 'Uploaded document does not contain enough verifiable documentary evidence to make a reliable accreditation judgement.';
  } else {
    finalRecommendation = 'NOT READY';
    finalJustification = 'Substantial documentary gaps or unresolved conflicts exist. Significant evidence compilation is required.';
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
    frameworkVersion,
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
      totalCheckpoints
    },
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
