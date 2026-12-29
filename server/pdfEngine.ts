import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import * as pdfParseModule from 'pdf-parse';

export class PdfProcessingError extends Error {
  public code: 'FILE_NOT_FOUND' | 'CORRUPTED_PDF' | 'ENCRYPTED_PDF' | 'EMPTY_PDF' | 'UNREADABLE_PDF';
  constructor(code: PdfProcessingError['code'], message: string) {
    super(message);
    this.name = 'PdfProcessingError';
    this.code = code;
  }
}

const OCR_RAG_SCRIPT = path.resolve(process.cwd(), 'server', 'ocr_and_rag.py');

export type DocumentType =
  | 'SUPPORTED_SSR'
  | 'SUPPORTED_ACADEMIC_EVIDENCE'
  | 'SUPPORTED_CURRICULUM_DOCUMENT'
  | 'SUPPORTED_POLICY_OR_REGULATION'
  | 'SUPPORTED_MEETING_RECORD'
  | 'SUPPORTED_FEEDBACK_DOCUMENT'
  | 'SUPPORTED_INSTITUTIONAL_REPORT'
  | 'SUPPORTED_ANNEXURE'
  | 'PARTIALLY_RELEVANT'
  | 'UNSUPPORTED_DOCUMENT'
  | 'INVALID_DOCUMENT'
  | 'UNREADABLE_DOCUMENT';

export type DocumentRelevance = 'HIGHLY_RELEVANT' | 'PARTIALLY_RELEVANT' | 'NOT_RELEVANT';
export type ProcessingDecision = 'DIGITAL_TEXT' | 'SCANNED_IMAGE' | 'MIXED_DOCUMENT' | 'POOR_TEXT_EXTRACTION' | 'UNREADABLE';
export type RecommendedProcessingMode = 'DIGITAL_TEXT' | 'OCR' | 'HYBRID';
export type PageRelevanceRank = 'HIGH_RELEVANCE' | 'MEDIUM_RELEVANCE' | 'LOW_RELEVANCE' | 'IRRELEVANT';

export interface PageRelevanceInfo {
  pageNumber: number;
  rank: PageRelevanceRank;
  topic: string;
  isCriterion1Relevant: boolean;
  needsOcr: boolean;
  ocrConfidence: number;
  extractedSnippet: string;
}

export type AuthenticityClassification = 'DEMONSTRATION_ONLY' | 'SYNTHETIC_SAMPLE' | 'LIKELY_INSTITUTIONAL_AUTHENTICITY_NOT_VERIFIED' | 'GENUINE_INSTITUTIONAL';

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  criterion?: string;
  subCriterion?: string;
  metricHeaders?: string[];
  isDemoOrSynthetic: boolean;
  authenticitySignals?: string[];
  hasTables: boolean;
  rank: PageRelevanceRank;
  topic: string;
  isCriterion1Relevant: boolean;
  isCriterion2Relevant?: boolean;
  needsOcr: boolean;
  usedOcr?: boolean;
  ocrEngine?: string;
  ocrConfidence: number;
  isDvvDeviationPage?: boolean;
}

export interface TextQualityBreakdown {
  coverageScore: number;
  densityScore: number;
  cleanlinessScore: number;
  ocrClarityScore: number;
  readablePages: number;
  totalPages: number;
  avgWordsPerReadablePage: number;
  formulaSummary: string;
}

export interface DocumentAnalysisResult {
  filename: string;
  totalPages: number;
  textPagesCount: number;
  ocrPagesCount: number;
  isDemoOrSynthetic: boolean;
  authenticityClassification: AuthenticityClassification;
  authenticitySignals: string[];
  institutionName: string;
  academicYear?: string;
  
  // Document Intake Agent Decisions
  documentType: DocumentType;
  relevance: DocumentRelevance;
  relevanceReason: string;
  processingDecision: ProcessingDecision;
  recommendedProcessingMode: RecommendedProcessingMode;
  isUnsupported: boolean;
  
  // Smart Page Selection
  relevantPages: number[];
  ignoredPages: { page: number; reason: string }[];
  pageRelevanceMap: PageRelevanceInfo[];
  
  detectedCriteria: { [key: string]: number[] }; // criterion -> array of page numbers
  criterion1Pages: {
    '1.1': number[];
    '1.2': number[];
    '1.3': number[];
    '1.4': number[];
    general: number[];
  };
  criterion2Pages?: {
    '2.1': number[];
    '2.2': number[];
    '2.3': number[];
    '2.4': number[];
    '2.5': number[];
    '2.6': number[];
    '2.7': number[];
    general: number[];
  };
  ocrWarnings?: string[];
  extractionEngine?: string;
  pages: ExtractedPage[];
  extractedFullText: string;
  textQualityScore: number;
  textQualityBreakdown?: TextQualityBreakdown;
  ocrQualityScore: number;
  readabilityScore: number;
}

export const DEMO_SIGNALS_PATTERNS = [
  { pattern: /\bdemo\s*data\b/i, label: 'DEMO DATA' },
  { pattern: /\bdemonstration\s+(only|data|record|document|sample)\b/i, label: 'DEMONSTRATION ONLY' },
  { pattern: /\bsynthetic\s+(sample|data|record|document)\b/i, label: 'SYNTHETIC SAMPLE' },
  { pattern: /\bdummy\s+(ssr|data|record|document|sample)\b/i, label: 'DUMMY SSR' },
  { pattern: /\bnot\s+real\s+institutional\s+evidence\b/i, label: 'NOT REAL INSTITUTIONAL EVIDENCE' },
  { pattern: /\btest\s*data\s+only\b/i, label: 'TEST DATA ONLY' },
  { pattern: /\bgenerated\s+for\s+testing\b/i, label: 'GENERATED FOR TESTING' },
  { pattern: /\bfor\s+testing\s+purposes\s+only\b/i, label: 'FOR TESTING PURPOSES ONLY' },
  { pattern: /\b(synthetic)\s+(record|data|ssr|evidence|document)\b/i, label: 'SYNTHETIC DOCUMENT' },
  { pattern: /\bdemo\s*ssr\b/i, label: 'DEMO SSR' },
  { pattern: /\bdummy\s*ssr\b/i, label: 'DUMMY SSR' }
];

export const INSTITUTIONAL_AUTHENTICITY_PATTERNS = [
  { pattern: /\bSelf\s*Study\s*Report\b/i, label: 'SELF STUDY REPORT' },
  { pattern: /\bQuality\s*Indicator\s*Framework\b/i, label: 'QIF FRAMEWORK' },
  { pattern: /\bNational\s*Assessment\s*and\s*Accreditation\s*Council\b/i, label: 'NAAC' },
  { pattern: /\bUniversity\s+of\s+[A-Z][a-z]+/i, label: 'AFFILIATED UNIVERSITY' },
  { pattern: /\bAffiliated\s+(?:to|with)\b/i, label: 'UNIVERSITY AFFILIATION' },
  { pattern: /\bAISHE\b/i, label: 'AISHE CODE' },
  { pattern: /\bNAAC\s*Track\s*ID\b/i, label: 'NAAC TRACK ID' },
  { pattern: /\bDVV\s*Verification\b/i, label: 'DVV VERIFICATION' },
  { pattern: /\bExtended\s*Profile\b/i, label: 'EXTENDED PROFILE' },
  { pattern: /\bExecutive\s*Summary\b/i, label: 'EXECUTIVE SUMMARY' },
  { pattern: /\bIQAC\b/i, label: 'IQAC' },
  { pattern: /\bBoard\s*of\s*Studies\b/i, label: 'BOARD OF STUDIES' },
  { pattern: /\bAcademic\s*Council\b/i, label: 'ACADEMIC COUNCIL' },
  { pattern: /\bContinuous\s*Internal\s*Assessment\b/i, label: 'INTERNAL ASSESSMENT' }
];

function classifyPageContent(pageNum: number, rawText: string): ExtractedPage {
  const text = (rawText || '').trim();
  const lowerText = text.toLowerCase();
  
  // Detect synthetic / dummy / demo tags
  const demoMatched: string[] = [];
  for (const sig of DEMO_SIGNALS_PATTERNS) {
    if (sig.pattern.test(text)) {
      demoMatched.push(sig.label);
    }
  }
  const isDemoOrSynthetic = demoMatched.length > 0;

  // Detect authentic institutional patterns
  const authenticMatched: string[] = [];
  for (const sig of INSTITUTIONAL_AUTHENTICITY_PATTERNS) {
    if (sig.pattern.test(text)) {
      authenticMatched.push(sig.label);
    }
  }
  const matchedSignals = [...demoMatched, ...authenticMatched];

  // Detect exact NAAC metric headers on this page across Criteria 1 & 2 (e.g. 1.1.1-1.4.2, 2.1.1-2.7.1 including 2.3.4, 2.4.4, 2.4.5, 2.5.4)
  const metricHeaders: string[] = [];
  const metricHeaderMatches = text.match(/(?<![\d.])(?:1\.[1-4]\.[1-9]|2\.[1-7]\.[1-9])(?![\d.])/g);
  if (metricHeaderMatches) {
    for (const m of metricHeaderMatches) {
      if (!metricHeaders.includes(m)) metricHeaders.push(m);
    }
  }
  
  // Detect Criterion boundaries strictly based on NAAC headers, avoiding false positives on general phrasing
  let criterion: string | undefined = undefined;
  if (text.match(/Criterion\s*1\b/i) || lowerText.includes('criterion 1 - curricular aspects') || lowerText.includes('quality indicator framework(qif) criterion 1')) {
    criterion = '1';
  } else if (text.match(/Criterion\s*2\b/i) || lowerText.includes('criterion 2 - teaching-learning') || lowerText.includes('quality indicator framework(qif) criterion 2')) {
    criterion = '2';
  } else if (text.match(/Criterion\s*3\b/i) || lowerText.includes('criterion 3 - research')) {
    criterion = '3';
  } else if (text.match(/Criterion\s*4\b/i) || lowerText.includes('criterion 4 - infrastructure')) {
    criterion = '4';
  } else if (text.match(/Criterion\s*5\b/i) || lowerText.includes('criterion 5 - student support')) {
    criterion = '5';
  } else if (text.match(/Criterion\s*6\b/i) || lowerText.includes('criterion 6 - governance')) {
    criterion = '6';
  } else if (text.match(/Criterion\s*7\b/i) || lowerText.includes('criterion 7 - institutional values')) {
    criterion = '7';
  } else if (metricHeaders.some(m => m.startsWith('2.'))) {
    criterion = '2';
  } else if (metricHeaders.some(m => m.startsWith('1.'))) {
    criterion = '1';
  } else if (lowerText.includes('curricular aspects') || /(?<![\d.])1\.[1-4]\./.test(text)) {
    criterion = '1';
  } else if (lowerText.includes('teaching-learning') || /(?<![\d.])2\.[1-7]\./.test(text)) {
    criterion = '2';
  }

  // Sub-Criterion detection within Criterion 1 & 2
  let subCriterion: string | undefined = undefined;
  let topic = 'General Content';

  if (metricHeaders.some(m => m.startsWith('1.1'))) {
    subCriterion = '1.1';
    topic = 'Curriculum Design, Planning & Implementation (1.1)';
  } else if (metricHeaders.some(m => m.startsWith('1.2'))) {
    subCriterion = '1.2';
    topic = 'Academic Flexibility & Value-Added Programs (1.2)';
  } else if (metricHeaders.some(m => m.startsWith('1.3'))) {
    subCriterion = '1.3';
    topic = 'Curriculum Enrichment, Cross-Cutting & Projects (1.3)';
  } else if (metricHeaders.some(m => m.startsWith('1.4'))) {
    subCriterion = '1.4';
    topic = 'Stakeholder Feedback System & Action Taken Report (1.4)';
  } else if (metricHeaders.some(m => m.startsWith('2.1'))) {
    subCriterion = '2.1';
    topic = 'Student Enrollment and Profile (2.1)';
  } else if (metricHeaders.some(m => m.startsWith('2.2'))) {
    subCriterion = '2.2';
    topic = 'Catering to Student Diversity & Teacher Ratio (2.2)';
  } else if (metricHeaders.some(m => m.startsWith('2.3'))) {
    subCriterion = '2.3';
    topic = 'Teaching-Learning Process & ICT Pedagogy (2.3)';
  } else if (metricHeaders.some(m => m.startsWith('2.4'))) {
    subCriterion = '2.4';
    topic = 'Teacher Profile and Faculty Quality (2.4)';
  } else if (metricHeaders.some(m => m.startsWith('2.5'))) {
    subCriterion = '2.5';
    topic = 'Evaluation Process and Assessment Reforms (2.5)';
  } else if (metricHeaders.some(m => m.startsWith('2.6'))) {
    subCriterion = '2.6';
    topic = 'Student Performance & Learning Outcomes PO-CO (2.6)';
  } else if (metricHeaders.some(m => m.startsWith('2.7'))) {
    subCriterion = '2.7';
    topic = 'Online Student Satisfaction Survey SSS (2.7)';
  } else if (criterion === '2' || lowerText.includes('teaching-learning') || lowerText.includes('enrolment percentage') || lowerText.includes('student- full time teacher ratio') || lowerText.includes('program outcomes') || lowerText.includes('student satisfaction survey')) {
    if (lowerText.includes('satisfaction survey') || text.includes('2.7')) {
      subCriterion = '2.7';
      topic = 'Online Student Satisfaction Survey SSS (2.7)';
    } else if (lowerText.includes('program outcomes') || lowerText.includes('course outcomes') || lowerText.includes('pass percentage') || text.includes('2.6')) {
      subCriterion = '2.6';
      topic = 'Student Performance & Learning Outcomes PO-CO (2.6)';
    } else if (lowerText.includes('internal assessment') || lowerText.includes('examination related grievances') || text.includes('2.5')) {
      subCriterion = '2.5';
      topic = 'Evaluation Process and Assessment Reforms (2.5)';
    } else if (lowerText.includes('full-time teachers') || lowerText.includes('sanctioned posts') || lowerText.includes('teaching experience') || text.includes('2.4')) {
      subCriterion = '2.4';
      topic = 'Teacher Profile and Faculty Quality (2.4)';
    } else if (lowerText.includes('student centric methods') || lowerText.includes('experiential learning') || lowerText.includes('ict enabled') || text.includes('2.3')) {
      subCriterion = '2.3';
      topic = 'Teaching-Learning Process & ICT Pedagogy (2.3)';
    } else if (lowerText.includes('advanced learners') || lowerText.includes('slow learners') || lowerText.includes('teacher ratio') || text.includes('2.2')) {
      subCriterion = '2.2';
      topic = 'Catering to Student Diversity & Teacher Ratio (2.2)';
    } else if (lowerText.includes('enrolment') || lowerText.includes('reserved categories') || text.includes('2.1')) {
      subCriterion = '2.1';
      topic = 'Student Enrollment and Profile (2.1)';
    } else {
      topic = 'Teaching-Learning and Evaluation Narrative';
    }
    if (!criterion) criterion = '2';
  } else if (criterion === '1' || lowerText.includes('curricul') || lowerText.includes('syllabus') || lowerText.includes('board of studies') || lowerText.includes('feedback') || lowerText.includes('ethics') || lowerText.includes('gender') || lowerText.includes('environment')) {
    if (lowerText.includes('professional ethics') || lowerText.includes('gender equality') || lowerText.includes('gender') || lowerText.includes('human values') || lowerText.includes('crosscutting') || lowerText.includes('cross-cutting') || lowerText.includes('project work') || lowerText.includes('field work') || lowerText.includes('internship') || text.includes('1.3')) {
      subCriterion = '1.3';
      topic = 'Curriculum Enrichment, Cross-Cutting & Projects (1.3)';
      if (!criterion) criterion = '1';
    } else if (lowerText.includes('feedback system') || lowerText.includes('stakeholder feedback') || lowerText.includes('action taken report') || lowerText.includes('feedback collected') || text.includes('1.4')) {
      subCriterion = '1.4';
      topic = 'Stakeholder Feedback System & Action Taken Report (1.4)';
      if (!criterion) criterion = '1';
    } else if (lowerText.includes('academic flexibility') || lowerText.includes('cbcs') || lowerText.includes('elective') || lowerText.includes('certificate programs') || lowerText.includes('add on') || text.includes('1.2')) {
      subCriterion = '1.2';
      topic = 'Academic Flexibility, Certificate Courses & Electives (1.2)';
      if (!criterion) criterion = '1';
    } else if (lowerText.includes('curriculum delivery') || lowerText.includes('academic calendar') || lowerText.includes('continuous internal assessment') || lowerText.includes('cie') || text.includes('1.1')) {
      subCriterion = '1.1';
      topic = 'Curricular Planning, Delivery & Implementation (1.1)';
      if (!criterion) criterion = '1';
    } else {
      topic = 'Curricular Aspects Narrative';
      if (!criterion) criterion = '1';
    }
  } else if (criterion) {
    topic = `NAAC Criterion ${criterion} Content`;
  } else if (lowerText.includes('introduction') || lowerText.includes('about the institution') || lowerText.includes('vision & mission') || lowerText.includes('preface')) {
    topic = 'Institutional Introduction / Preface';
  }

  // Determine page relevance rank
  let rank: PageRelevanceRank = 'IRRELEVANT';
  let isCriterion1Relevant = false;

  if (metricHeaders.length > 0 || ((criterion === '1' || criterion === '2') && subCriterion)) {
    rank = 'HIGH_RELEVANCE';
    isCriterion1Relevant = true;
  } else if (criterion === '1' || criterion === '2') {
    rank = 'HIGH_RELEVANCE';
    isCriterion1Relevant = true;
  } else if (
    lowerText.includes('curriculum') || 
    lowerText.includes('syllabus') || 
    lowerText.includes('board of studies') || 
    lowerText.includes('academic council') ||
    lowerText.includes('feedback') ||
    lowerText.includes('cbcs') ||
    lowerText.includes('value added') ||
    lowerText.includes('crosscutting') ||
    lowerText.includes('internship') ||
    lowerText.includes('enrolment') ||
    lowerText.includes('full-time teacher') ||
    lowerText.includes('experiential learning') ||
    lowerText.includes('program outcome') ||
    lowerText.includes('student satisfaction')
  ) {
    rank = 'MEDIUM_RELEVANCE';
    isCriterion1Relevant = true;
  } else if (lowerText.includes('academic') || lowerText.includes('department') || lowerText.includes('faculty') || lowerText.includes('programme') || lowerText.includes('evaluation')) {
    rank = 'LOW_RELEVANCE';
    isCriterion1Relevant = false;
  } else {
    rank = 'IRRELEVANT';
    isCriterion1Relevant = false;
  }

  // Check OCR requirement for this page
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const needsOcr = wordCount < 15 && text.length > 0;
  const ocrConfidence = needsOcr ? 0 : (text.length > 0 ? 98.0 : 0);

  const isCriterion2Relevant = criterion === '2' || (subCriterion ? subCriterion.startsWith('2.') : false);

  return {
    pageNumber: pageNum,
    text,
    criterion,
    subCriterion,
    metricHeaders,
    isDemoOrSynthetic,
    authenticitySignals: matchedSignals,
    hasTables: text.includes('|') || text.includes('---') || text.includes('\t') || /\d+\s+\d+\s+\d+/.test(text),
    rank,
    topic,
    isCriterion1Relevant,
    isCriterion2Relevant,
    needsOcr,
    ocrConfidence
  };
}

export async function parsePdfDocument(filePath: string, originalName?: string): Promise<DocumentAnalysisResult> {
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
  const docOriginalName = originalName || path.basename(filePath);

  if (!fs.existsSync(fullPath)) {
    throw new PdfProcessingError('FILE_NOT_FOUND', `File not found at ${fullPath}`);
  }

  const stat = fs.statSync(fullPath);
  if (stat.size === 0) {
    throw new PdfProcessingError('EMPTY_PDF', 'Uploaded PDF file is empty (0 bytes).');
  }

  const pages: ExtractedPage[] = [];
  let fullText = '';
  let totalPages = 0;
  let pyOcrPagesCount = 0;
  let pyTextPagesCount = 0;
  let pyAvgOcrConf: number | null = null;
  let ocrWarnings: string[] = [];
  let extractionEngine = 'pymupdf+selective_ocr';
  let usedPython = false;

  // 1. Primary Extraction: PyMuPDF + OpenCV + Selective Tesseract / Cached Local EasyOCR
  try {
    const proc = spawnSync('python', [OCR_RAG_SCRIPT, '--extract', fullPath, 'true'], {
      timeout: 180000,
      encoding: 'utf-8',
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024
    });

    if (proc.error) {
      throw proc.error;
    }
    const rawOut = (proc.stdout || '').trim();
    const jsonLine = rawOut.split('\n').reverse().find(l => l.trim().startsWith('{')) || '';
    if (jsonLine) {
      const parsedPy = JSON.parse(jsonLine);
      if (parsedPy.error) {
        const code = (['FILE_NOT_FOUND', 'CORRUPTED_PDF', 'ENCRYPTED_PDF', 'EMPTY_PDF'].includes(parsedPy.error)
          ? parsedPy.error
          : 'UNREADABLE_PDF') as PdfProcessingError['code'];
        throw new PdfProcessingError(code, parsedPy.message || 'Unable to read uploaded PDF.');
      }
      if (parsedPy.ok && Array.isArray(parsedPy.pages)) {
        usedPython = true;
        totalPages = Number(parsedPy.totalPages || parsedPy.pages.length || 0);
        pyOcrPagesCount = Number(parsedPy.ocrPagesCount || 0);
        pyTextPagesCount = Number(parsedPy.textPagesCount || 0);
        pyAvgOcrConf = typeof parsedPy.avgOcrConfidence === 'number' ? parsedPy.avgOcrConfidence : null;
        ocrWarnings = Array.isArray(parsedPy.ocrWarnings) ? parsedPy.ocrWarnings : [];
        extractionEngine = parsedPy.engine || 'pymupdf+selective_ocr';

        for (const p of parsedPy.pages) {
          const ep = classifyPageContent(Number(p.pageNumber || pages.length + 1), String(p.text || ''));
          ep.usedOcr = Boolean(p.usedOcr);
          ep.needsOcr = Boolean(p.usedOcr) || (Boolean(p.hasImages) && String(p.text || '').trim().length < 50);
          ep.ocrEngine = p.ocrEngine || 'pymupdf_native';
          ep.ocrConfidence = typeof p.ocrConfidence === 'number' ? p.ocrConfidence : ep.ocrConfidence;
          pages.push(ep);
        }
        fullText = pages.map(p => p.text).filter(Boolean).join('\n\n');
      }
    }
  } catch (pyErr) {
    if (pyErr instanceof PdfProcessingError) {
      throw pyErr;
    }
    console.warn('PyMuPDF/OCR extraction unavailable, attempting pdf-parse fallback:', (pyErr as any)?.message || pyErr);
  }

  // 2. Fallback: pdf-parse (digital text only; never returns raw binary bytes or fake placeholder text!)
  if (!usedPython) {
    extractionEngine = 'pdf-parse_fallback';
    const dataBuffer = fs.readFileSync(fullPath);
    try {
      const PDFParseClass: any = (pdfParseModule as any).PDFParse || (pdfParseModule as any).default?.PDFParse;
      if (typeof PDFParseClass === 'function') {
        const parser = new PDFParseClass({ data: dataBuffer });
        try {
          const parsed = await parser.getText();
          fullText = parsed.text || '';
          totalPages = parsed.total || (parsed.pages ? parsed.pages.length : 0);
          if (parsed.pages && Array.isArray(parsed.pages) && parsed.pages.length > 0) {
            for (const p of parsed.pages) {
              const pageNum = p.num || p.pageNumber || (pages.length + 1);
              pages.push(classifyPageContent(pageNum, p.text || ''));
            }
          }
        } finally {
          if (typeof parser.destroy === 'function') {
            try { await parser.destroy(); } catch { /* ignore */ }
          }
        }
      } else {
        const pdfParseFunc: any = typeof pdfParseModule === 'function' ? pdfParseModule : (pdfParseModule as any).default;
        if (typeof pdfParseFunc === 'function') {
          const parsed = await pdfParseFunc(dataBuffer);
          fullText = parsed.text || '';
          totalPages = parsed.numpages || 0;
        }
      }
    } catch (pdfErr: any) {
      const msg = String(pdfErr?.message || pdfErr || '');
      if (/password|encrypt/i.test(msg)) {
        throw new PdfProcessingError('ENCRYPTED_PDF', 'PDF is password-protected or encrypted. Upload an unlocked PDF.');
      }
      throw new PdfProcessingError('CORRUPTED_PDF', `Uploaded PDF could not be parsed: ${msg.slice(0, 160)}`);
    }

    if (pages.length === 0 && fullText) {
      const chunks = fullText.split(/\f|\n--\s*\d+\s*of\s*\d+\s*--\n/);
      totalPages = Math.max(totalPages, chunks.length);
      chunks.forEach((chunk, i) => pages.push(classifyPageContent(i + 1, chunk)));
    }
  }

  if (totalPages <= 0) {
    throw new PdfProcessingError('EMPTY_PDF', 'PDF contains zero readable pages.');
  }

  if (pages.length === 0) {
    pages.push(classifyPageContent(1, ''));
  }

  // Structural SSR Criterion Section Reconciliation across sequential pages (preserves Criteria 1 AND 2)
  let detectedCriterionSection: string | undefined = undefined;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const text = p.text;
    const lower = text.toLowerCase();

    const critMatch = text.match(/(?:^|\n|\s)Criterion\s*([1-7])\b/i);
    if (critMatch) {
      detectedCriterionSection = critMatch[1];
    } else if (lower.includes('6.annexure') || lower.includes('metrics level deviations') || (lower.includes('dvv verification') && lower.includes('deviations'))) {
      detectedCriterionSection = 'ANNEXURE';
    }

    if (detectedCriterionSection) {
      if (detectedCriterionSection === '1') {
        p.criterion = '1';
        p.isCriterion1Relevant = true;
        p.rank = (p.metricHeaders?.length || 0) > 0 ? 'HIGH_RELEVANCE' : 'MEDIUM_RELEVANCE';
      } else if (detectedCriterionSection === '2') {
        p.criterion = '2';
        p.isCriterion2Relevant = true;
        p.isCriterion1Relevant = false;
        p.rank = (p.metricHeaders?.length || 0) > 0 ? 'HIGH_RELEVANCE' : 'MEDIUM_RELEVANCE';
      } else if (detectedCriterionSection === 'ANNEXURE') {
        p.criterion = 'ANNEXURE';
        p.isDvvDeviationPage = lower.includes('metrics level deviations') || lower.includes('deviation details') || (lower.includes('dvv') && lower.includes('hei input'));
        if ((p.metricHeaders?.length || 0) > 0 && !p.isDvvDeviationPage) {
          p.isCriterion1Relevant = p.metricHeaders!.some(m => m.startsWith('1.'));
          p.isCriterion2Relevant = p.metricHeaders!.some(m => m.startsWith('2.'));
          p.rank = 'HIGH_RELEVANCE';
        } else {
          p.isCriterion1Relevant = false;
          p.isCriterion2Relevant = false;
          p.rank = p.isDvvDeviationPage ? 'MEDIUM_RELEVANCE' : 'LOW_RELEVANCE';
        }
      } else {
        p.criterion = detectedCriterionSection;
        p.isCriterion1Relevant = false;
        p.isCriterion2Relevant = false;
        p.rank = 'IRRELEVANT';
      }
    }
  }

  // If the document has a dedicated Criterion 1 QIF section (e.g. in an SSR),
  // preceding pages (Institutional Profile, Executive Summary, Extended Profile) are introductory context, not Criterion 1 QIF evidence.
  const firstC1Index = pages.findIndex(p => 
    p.criterion === '1' && 
    (/(?:^|\n|\s)Criterion\s*1\b/i.test(p.text) || p.text.toLowerCase().includes('criterion 1 - curricular aspects') || p.text.toLowerCase().includes('quality indicator framework(qif) criterion 1'))
  );
  if (firstC1Index > 0) {
    for (let i = 0; i < firstC1Index; i++) {
      pages[i].criterion = 'PROFILE_OR_SUMMARY';
      pages[i].isCriterion1Relevant = false;
      pages[i].rank = 'LOW_RELEVANCE';
    }
  }

  // Extract Institution Name cleanly from institutional SSR headers, declarations, or metadata
  let institutionName = 'Higher Education Institution';
  const nameLabelMatch = fullText.match(/(?:Name\s+of\s+the\s+Institution|Name\s+of\s+the\s+College|Name\s+of\s+the\s+University|Institution\s+Name|College\s+Name|University\s+Name)\s*[:\-]\s*([^\n\r,;]{3,100})/i);
  const ssrMatch = fullText.match(/Self\s*Study\s*Report\s*(?:of|for)?\s*([^\n\r,;]{3,100})/i);
  const iiqaMatch = fullText.match(/(?:Institutional\s+Information\s+for\s+Quality\s+Assessment|IIQA)\s*(?:of|for)?\s*([^\n\r,;]{3,100})/i);
  const instMatch = fullText.match(/\binstitution\s*:\s*([^\n\r,;]{3,100})/i);
  const collegeMatch = fullText.match(/(?:college|institute|mahavidyalaya|university)\s*:\s*([^\n\r,;]{3,100})/i);
  const explicitNamed = fullText.match(/\b([A-Z][a-zA-Z\s&.'-]+(?:Mahavidyalaya|College\s+of\s+Engineering|Engineering\s+College|Institute\s+of\s+Technology|Institute\s+of\s+Science|Institute\s+of\s+Research|University|College\s+of\s+Arts|Vidyapeeth|Academy\s+of\s+Higher\s+Education|Autonomous\s+College|Polytechnic))\b/);

  if (nameLabelMatch && nameLabelMatch[1].trim().length > 3) {
    institutionName = nameLabelMatch[1].trim().replace(/^(?:the|an|a)\s+/i, '');
  } else if (ssrMatch && ssrMatch[1].trim().length > 3) {
    institutionName = ssrMatch[1].trim().replace(/^(?:the|an|a)\s+/i, '');
  } else if (iiqaMatch && iiqaMatch[1].trim().length > 3) {
    institutionName = iiqaMatch[1].trim().replace(/^(?:the|an|a)\s+/i, '');
  } else if (instMatch && instMatch[1].trim().length > 3) {
    institutionName = instMatch[1].trim().replace(/^(?:the|an|a)\s+/i, '');
  } else if (collegeMatch && collegeMatch[1].trim().length > 3) {
    institutionName = collegeMatch[1].trim().replace(/^(?:the|an|a)\s+/i, '');
  } else if (explicitNamed && explicitNamed[1].trim().length > 3) {
    institutionName = explicitNamed[1].trim();
  } else {
    const cleanDocName = docOriginalName.replace(/[-_]/g, ' ').replace(/\.pdf$/i, '').trim();
    if (cleanDocName.length > 3 && !cleanDocName.toLowerCase().includes('dummy') && !cleanDocName.toLowerCase().includes('demo') && !cleanDocName.toLowerCase().includes('ssr')) {
      institutionName = cleanDocName;
    }
  }

  // Extract Academic Year / Assessment Cycle if stated (never invent a year when absent)
  let academicYear: string | undefined = undefined;
  const ayMatch = fullText.match(/\b(20\d\d\s*[-–/]\s*(?:20)?\d\d)\b/);
  if (ayMatch) {
    academicYear = ayMatch[1].replace(/\s+/g, '');
  }

  const trimmedWords = fullText.trim() ? fullText.trim().split(/\s+/).length : 0;
  const totalPagesSafe = Math.max(1, totalPages);
  const readablePages = pages.filter(p => (p.text || '').trim().split(/\s+/).filter(Boolean).length >= 15);
  const coverageRatio = readablePages.length / totalPagesSafe;
  const coverageScore = Math.round(coverageRatio * 30 * 10) / 10;

  const readableWords = readablePages.reduce((sum, p) => sum + ((p.text || '').trim().split(/\s+/).filter(Boolean).length), 0);
  const avgWordsPerReadablePage = readablePages.length > 0 ? readableWords / readablePages.length : 0;
  const densityScore = Math.round(Math.min(25, (avgWordsPerReadablePage / 240) * 25) * 10) / 10;

  const sampleForClean = fullText.slice(0, 120000);
  const cleanChars = (sampleForClean.match(/[A-Za-z0-9\s.,;:'"()\/%\-–—&+]/g) || []).length;
  const brokenChars = (sampleForClean.match(/[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  const cleanRatio = sampleForClean.length > 0 ? Math.max(0, Math.min(1, (cleanChars - brokenChars * 5) / sampleForClean.length)) : 0;
  const cleanlinessScore = Math.round(cleanRatio * 25 * 10) / 10;

  const measuredTextPages = pages.filter(p => !p.usedOcr && !p.needsOcr && (p.text || '').trim().length > 0).length;
  const measuredOcrPages = pages.filter(p => p.usedOcr || p.needsOcr).length;
  const effectiveTextPages = usedPython && pyTextPagesCount > 0 ? pyTextPagesCount : measuredTextPages;
  const effectiveOcrPages = usedPython ? pyOcrPagesCount : measuredOcrPages;
  const avgConfForOcr = pyAvgOcrConf !== null
    ? pyAvgOcrConf
    : (effectiveOcrPages > 0
        ? pages.filter(p => p.usedOcr || p.needsOcr).reduce((s, p) => s + (p.ocrConfidence || 0), 0) / effectiveOcrPages
        : 0);
  const ocrFactor = Math.max(0, Math.min(1, avgConfForOcr / 100));
  const clarityRaw = totalPagesSafe > 0
    ? ((effectiveTextPages * 1.0 + effectiveOcrPages * ocrFactor) / totalPagesSafe) * 20
    : 0;
  const ocrPenalty = ocrWarnings.length > 0 ? Math.min(5, ocrWarnings.length * 1.5) : 0;
  const ocrClarityScore = Math.round(Math.max(0, Math.min(20, clarityRaw - ocrPenalty)) * 10) / 10;

  const textQualityBreakdown: TextQualityBreakdown = {
    coverageScore,
    densityScore,
    cleanlinessScore,
    ocrClarityScore,
    readablePages: readablePages.length,
    totalPages,
    avgWordsPerReadablePage: Math.round(avgWordsPerReadablePage),
    formulaSummary: 'Page Coverage (30%) + Word Density (25%) + Character Cleanliness (25%) + Extraction/OCR Clarity (20%)'
  };

  const textQualityScore = trimmedWords === 0
    ? 0
    : Math.min(99, Math.max(10, Math.round(coverageScore + densityScore + cleanlinessScore + ocrClarityScore)));

  const demoSignalsSet = new Set<string>();
  const authenticSignalsSet = new Set<string>();

  // Check signals in filename and full text
  for (const sig of DEMO_SIGNALS_PATTERNS) {
    if (sig.pattern.test(docOriginalName) || sig.pattern.test(fullText)) {
      demoSignalsSet.add(sig.label);
    }
  }

  for (const sig of INSTITUTIONAL_AUTHENTICITY_PATTERNS) {
    if (sig.pattern.test(docOriginalName) || sig.pattern.test(fullText)) {
      authenticSignalsSet.add(sig.label);
    }
  }

  // Also collect any page-level signals
  pages.forEach(p => {
    if (p.authenticitySignals) {
      p.authenticitySignals.forEach(s => {
        if (DEMO_SIGNALS_PATTERNS.some(d => d.label === s)) {
          demoSignalsSet.add(s);
        } else {
          authenticSignalsSet.add(s);
        }
      });
    }
  });

  const isExplicitDemo = 
    docOriginalName.toLowerCase().includes('demo') ||
    docOriginalName.toLowerCase().includes('dummy') ||
    demoSignalsSet.has('DUMMY SSR') ||
    demoSignalsSet.has('DEMO DATA') ||
    demoSignalsSet.has('DEMONSTRATION ONLY') ||
    demoSignalsSet.has('NOT REAL INSTITUTIONAL EVIDENCE');

  const isDemoOrSynthetic = isExplicitDemo;
  let authenticityClassification: AuthenticityClassification = 'LIKELY_INSTITUTIONAL_AUTHENTICITY_NOT_VERIFIED';
  if (isDemoOrSynthetic) {
    if (demoSignalsSet.has('SYNTHETIC SAMPLE') || docOriginalName.toLowerCase().includes('synthetic')) {
      authenticityClassification = 'SYNTHETIC_SAMPLE';
    } else {
      authenticityClassification = 'DEMONSTRATION_ONLY';
    }
  } else {
    // Enrich with detected documentary signals
    if (institutionName !== 'Higher Education Institution' && institutionName.length > 3) {
      authenticSignalsSet.add(`INSTITUTION: ${institutionName}`);
    }
    if (academicYear) {
      authenticSignalsSet.add(`ACADEMIC YEAR: ${academicYear}`);
    }
    if (pages.length >= 3) {
      authenticSignalsSet.add('MULTI-PAGE INSTITUTIONAL DOSSIER');
    }
    if (textQualityScore >= 75) {
      authenticSignalsSet.add('STRUCTURED DIGITAL TYPOGRAPHY');
    }

    // Signal-based classification: 3+ authentic institutional signals certify GENUINE_INSTITUTIONAL
    if (authenticSignalsSet.size >= 3) {
      authenticityClassification = 'GENUINE_INSTITUTIONAL';
    } else {
      authenticityClassification = 'LIKELY_INSTITUTIONAL_AUTHENTICITY_NOT_VERIFIED';
    }
  }

  const authenticitySignals = isDemoOrSynthetic
    ? Array.from(demoSignalsSet)
    : Array.from(authenticSignalsSet);

  // Group pages by criterion and sub-criterion
  const detectedCriteria: { [key: string]: number[] } = {
    '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': []
  };

  const criterion1Pages = {
    '1.1': [] as number[],
    '1.2': [] as number[],
    '1.3': [] as number[],
    '1.4': [] as number[],
    general: [] as number[]
  };

  const criterion2Pages = {
    '2.1': [] as number[],
    '2.2': [] as number[],
    '2.3': [] as number[],
    '2.4': [] as number[],
    '2.5': [] as number[],
    '2.6': [] as number[],
    '2.7': [] as number[],
    general: [] as number[]
  };

  const relevantPages: number[] = [];
  const ignoredPages: { page: number; reason: string }[] = [];
  const pageRelevanceMap: PageRelevanceInfo[] = [];

  let ocrPagesCount = usedPython ? pyOcrPagesCount : 0;
  let textPagesCount = usedPython ? pyTextPagesCount : 0;

  pages.forEach(p => {
    if (!usedPython) {
      if (p.needsOcr) {
        ocrPagesCount++;
      } else if (p.text.trim().length > 0) {
        textPagesCount++;
      }
    }

    if (p.criterion && detectedCriteria[p.criterion]) {
      detectedCriteria[p.criterion].push(p.pageNumber);
    }
    if (p.criterion === '1' || (!p.criterion && p.subCriterion?.startsWith('1.'))) {
      if (p.subCriterion === '1.1') criterion1Pages['1.1'].push(p.pageNumber);
      else if (p.subCriterion === '1.2') criterion1Pages['1.2'].push(p.pageNumber);
      else if (p.subCriterion === '1.3') criterion1Pages['1.3'].push(p.pageNumber);
      else if (p.subCriterion === '1.4') criterion1Pages['1.4'].push(p.pageNumber);
      else criterion1Pages.general.push(p.pageNumber);
    } else if (p.criterion === '2' || (!p.criterion && p.subCriterion?.startsWith('2.'))) {
      if (p.subCriterion === '2.1') criterion2Pages['2.1'].push(p.pageNumber);
      else if (p.subCriterion === '2.2') criterion2Pages['2.2'].push(p.pageNumber);
      else if (p.subCriterion === '2.3') criterion2Pages['2.3'].push(p.pageNumber);
      else if (p.subCriterion === '2.4') criterion2Pages['2.4'].push(p.pageNumber);
      else if (p.subCriterion === '2.5') criterion2Pages['2.5'].push(p.pageNumber);
      else if (p.subCriterion === '2.6') criterion2Pages['2.6'].push(p.pageNumber);
      else if (p.subCriterion === '2.7') criterion2Pages['2.7'].push(p.pageNumber);
      else criterion2Pages.general.push(p.pageNumber);
    }

    const isC1OrC2Relevant = p.isCriterion1Relevant || Boolean(p.isCriterion2Relevant);
    if (isC1OrC2Relevant) {
      relevantPages.push(p.pageNumber);
    } else {
      ignoredPages.push({
        page: p.pageNumber,
        reason: p.criterion && p.criterion !== '1' && p.criterion !== '2'
          ? `NAAC Criterion ${p.criterion} content (Outside Criteria 1 & 2 Scope)`
          : p.topic
      });
    }

    pageRelevanceMap.push({
      pageNumber: p.pageNumber,
      rank: p.rank,
      topic: p.topic,
      isCriterion1Relevant: isC1OrC2Relevant,
      needsOcr: p.needsOcr,
      ocrConfidence: p.ocrConfidence,
      extractedSnippet: p.text.slice(0, 120).replace(/\s+/g, ' ').trim()
    });
  });

  // =========================================================================
  // DOCUMENT INTAKE AGENT (AGENT 1) — CLASSIFICATION & RELEVANCE
  // =========================================================================

  const lowerName = docOriginalName.toLowerCase();
  const lowerFullText = fullText.toLowerCase();

  // Check for clearly unsupported documents (novels, movie scripts, resumes, invoices, textbooks, etc.)
  const isUnsupportedKeywords = 
    lowerName.includes('novel') || lowerName.includes('movie') || lowerName.includes('script') ||
    lowerName.includes('resume') || lowerName.includes('cv') || lowerName.includes('invoice') ||
    lowerName.includes('receipt') || lowerName.includes('newspaper') || lowerName.includes('tutorial') ||
    lowerName.includes('sample_invoice') || lowerName.includes('bank_statement') ||
    lowerFullText.includes('curriculum vitae') || lowerFullText.includes('invoice #') || 
    lowerFullText.includes('billing address') || lowerFullText.includes('amount due') ||
    lowerFullText.includes('chapter 1: once upon a time') || lowerFullText.includes('starring:');

  const hasCurricularKeywords = 
    lowerFullText.includes('curriculum') || lowerFullText.includes('syllabus') || 
    lowerFullText.includes('board of studies') || lowerFullText.includes('bos') ||
    lowerFullText.includes('academic council') || lowerFullText.includes('naac') ||
    lowerFullText.includes('ssr') || lowerFullText.includes('criterion 1') ||
    lowerFullText.includes('stakeholder feedback') || lowerFullText.includes('action taken report') ||
    lowerFullText.includes('cbcs') || lowerFullText.includes('elective') ||
    lowerFullText.includes('course outcome') || lowerFullText.includes('value added');

  let documentType: DocumentType = 'SUPPORTED_ACADEMIC_EVIDENCE';
  let relevance: DocumentRelevance = 'HIGHLY_RELEVANT';
  let relevanceReason = '';
  let isUnsupported = false;

  if (trimmedWords === 0) {
    documentType = 'UNREADABLE_DOCUMENT';
    relevance = 'NOT_RELEVANT';
    relevanceReason = 'No extractable text or readable OCR content was found in the uploaded PDF.';
    isUnsupported = true;
  } else if (isUnsupportedKeywords || (!hasCurricularKeywords && lowerFullText.length < 50)) {
    documentType = 'UNSUPPORTED_DOCUMENT';
    relevance = 'NOT_RELEVANT';
    relevanceReason = 'The uploaded document does not contain institutional, academic, curricular, or NAAC accreditation evidence required for Criteria 1 & 2 analysis.';
    isUnsupported = true;
  } else if (lowerName.includes('ssr') || lowerFullText.includes('self study report') || lowerFullText.includes('institutional self study')) {
    documentType = 'SUPPORTED_SSR';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as a comprehensive Institutional Self Study Report (SSR) containing NAAC Criteria 1 & 2 accreditation evidence.';
  } else if (lowerName.includes('bos') || lowerFullText.includes('board of studies') || lowerFullText.includes('minutes of meeting')) {
    documentType = 'SUPPORTED_MEETING_RECORD';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as Board of Studies (BOS) / Academic Council minutes containing curricular planning and syllabus approval records.';
  } else if (lowerName.includes('feedback') || lowerFullText.includes('feedback system') || lowerName.includes('atr') || lowerFullText.includes('action taken report')) {
    documentType = 'SUPPORTED_FEEDBACK_DOCUMENT';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as Stakeholder Feedback and Action Taken Report (ATR) evidence for Sub-criterion 1.4.';
  } else if (lowerName.includes('syllabus') || lowerName.includes('curriculum') || lowerFullText.includes('course structure') || lowerFullText.includes('scheme of instruction')) {
    documentType = 'SUPPORTED_CURRICULUM_DOCUMENT';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as Course Curriculum / Syllabus catalog containing course structure, outcomes, and revision matrices.';
  } else if (lowerName.includes('regulation') || lowerName.includes('policy') || lowerFullText.includes('academic regulations') || lowerFullText.includes('credit transfer policy')) {
    documentType = 'SUPPORTED_POLICY_OR_REGULATION';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as Institutional Academic Regulations / Policy document governing CBCS, credit transfer, and academic flexibility.';
  } else if (lowerName.includes('annexure') || lowerFullText.includes('annexure')) {
    documentType = 'SUPPORTED_ANNEXURE';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Identified as Supporting Annexure documentation for NAAC accreditation.';
  } else if (relevantPages.length > 0 && ignoredPages.length > 0) {
    documentType = 'PARTIALLY_RELEVANT';
    relevance = 'PARTIALLY_RELEVANT';
    relevanceReason = `Document contains mixed sections: ${relevantPages.length} pages contain relevant Criteria 1 & 2 curricular and teaching-learning records, while ${ignoredPages.length} pages belong to general introduction or Criteria 3–7.`;
  } else if (hasCurricularKeywords) {
    documentType = 'SUPPORTED_ACADEMIC_EVIDENCE';
    relevance = 'HIGHLY_RELEVANT';
    relevanceReason = 'Contains valid institutional academic, curricular, and teaching-learning records relevant to NAAC Criteria 1 & 2.';
  } else {
    documentType = 'UNSUPPORTED_DOCUMENT';
    relevance = 'NOT_RELEVANT';
    relevanceReason = 'Document does not contain sufficient curricular or accreditation indicators for NAAC Criteria 1 & 2.';
    isUnsupported = true;
  }

  // =========================================================================
  // DOCUMENT QUALITY & OCR SCANNING DECISION (AGENT 2)
  // =========================================================================
  let processingDecision: ProcessingDecision = 'DIGITAL_TEXT';
  let recommendedProcessingMode: RecommendedProcessingMode = 'DIGITAL_TEXT';

  if (trimmedWords === 0) {
    processingDecision = 'UNREADABLE';
    recommendedProcessingMode = 'OCR';
  } else if (ocrPagesCount > 0 && textPagesCount > 0) {
    processingDecision = 'MIXED_DOCUMENT';
    recommendedProcessingMode = 'HYBRID';
  } else if (ocrPagesCount > 0 && textPagesCount === 0) {
    processingDecision = 'SCANNED_IMAGE';
    recommendedProcessingMode = 'OCR';
  } else if (fullText.length < 50 && totalPages > 0) {
    processingDecision = 'POOR_TEXT_EXTRACTION';
    recommendedProcessingMode = 'OCR';
  } else {
    processingDecision = 'DIGITAL_TEXT';
    recommendedProcessingMode = 'DIGITAL_TEXT';
  }

  const ocrQualityScore = trimmedWords === 0
    ? 0
    : (pyAvgOcrConf !== null ? Math.round(pyAvgOcrConf) : Math.min(98, Math.max(0, textQualityScore - 1)));
  const readabilityScore = trimmedWords === 0
    ? 0
    : Math.min(99, Math.max(0, Math.round((textQualityScore + ocrQualityScore) / 2)));

  return {
    filename: docOriginalName,
    totalPages,
    textPagesCount,
    ocrPagesCount,
    isDemoOrSynthetic,
    authenticityClassification,
    authenticitySignals,
    institutionName,
    academicYear,
    documentType,
    relevance,
    relevanceReason,
    processingDecision,
    recommendedProcessingMode,
    isUnsupported,
    relevantPages,
    ignoredPages,
    pageRelevanceMap,
    detectedCriteria,
    criterion1Pages,
    criterion2Pages,
    ocrWarnings,
    extractionEngine,
    pages,
    extractedFullText: fullText,
    textQualityScore,
    textQualityBreakdown,
    ocrQualityScore,
    readabilityScore
  };
}
