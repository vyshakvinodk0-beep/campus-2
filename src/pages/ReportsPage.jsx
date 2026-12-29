import React, { useState, useEffect } from 'react';
import { reportAPI, documentAPI } from '../services/api';
import { triggerBlobDownload, extractBlobErrorMessage } from '../utils/download';
import {
  Download, ShieldCheck, Loader2, FileText,
  CheckCircle2, AlertTriangle, Calculator, Layers, ExternalLink, XCircle
} from 'lucide-react';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, Cell, ReferenceLine
} from 'recharts';

const ReportsPage = () => {
  const [documents, setDocuments] = useState([]);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [criterionScope, setCriterionScope] = useState('ALL');
  const [reportData, setReportData] = useState(null);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [loadingReport, setLoadingReport] = useState(false);
  const [downloading, setDownloading] = useState('');
  const [error, setError] = useState(null);

  useEffect(() => {
    const loadDocs = async () => {
      setLoadingDocs(true);
      try {
        const res = await documentAPI.list();
        const docs = Array.isArray(res.data) ? res.data : [];
        setDocuments(docs);
        if (docs.length > 0) {
          setSelectedDocId(String(docs[docs.length - 1].id));
        }
      } catch (err) {
        setError(err.response?.data?.detail || 'Failed to load your authorized documents.');
      } finally {
        setLoadingDocs(false);
      }
    };
    loadDocs();
  }, []);

  useEffect(() => {
    if (!selectedDocId) {
      setReportData(null);
      return;
    }
    const fetchReport = async () => {
      setLoadingReport(true);
      setError(null);
      try {
        const res = await reportAPI.getData(selectedDocId, '', criterionScope);
        setReportData(res.data || null);
      } catch (err) {
        setError(err.response?.data?.detail || 'Failed to load report data.');
        setReportData(null);
      } finally {
        setLoadingReport(false);
      }
    };
    fetchReport();
  }, [selectedDocId, criterionScope]);

  const handleDownloadPdf = async () => {
    if (!selectedDocId) return;
    setDownloading('pdf');
    setError(null);
    try {
      const res = await reportAPI.downloadPdf(reportData?.institution || '', selectedDocId, criterionScope);
      triggerBlobDownload(
        res.data,
        `CampusInsight_Doc${selectedDocId}_Scope_${criterionScope}.pdf`,
        'application/pdf'
      );
    } catch (err) {
      setError(await extractBlobErrorMessage(err, 'Failed to download PDF report.'));
    } finally {
      setDownloading('');
    }
  };

  const handleDownloadCsv = async () => {
    if (!selectedDocId) return;
    setDownloading('csv');
    setError(null);
    try {
      const res = await reportAPI.downloadCsv(reportData?.institution || '', selectedDocId, criterionScope);
      triggerBlobDownload(
        res.data,
        `CampusInsight_Doc${selectedDocId}_Scope_${criterionScope}.csv`,
        'text/csv;charset=utf-8'
      );
    } catch (err) {
      setError(await extractBlobErrorMessage(err, 'Failed to download CSV report.'));
    } finally {
      setDownloading('');
    }
  };

  const statusStyle = (status) => {
    if (status === 'VERIFIED') return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    if (status === 'PARTIALLY_VERIFIED') return 'bg-amber-50 text-amber-700 border-amber-200';
    if (status === 'CONFLICTING') return 'bg-rose-50 text-rose-700 border-rose-200';
    return 'bg-slate-100 text-slate-600 border-slate-200';
  };

  return (
    <div className="space-y-6 pb-12 font-sans">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200">
              Document-Grounded Reports
            </span>
            <span className="text-xs text-slate-500 font-medium">Zero fabricated claims • Source citations required</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight">NAAC Readiness Reports & Exports</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Every figure, quote, and recommendation below is generated strictly from your selected authorized PDF document.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleDownloadPdf}
            disabled={!selectedDocId || downloading !== '' || loadingReport}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-50"
          >
            {downloading === 'pdf' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            <span>Download PDF Report</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadCsv}
            disabled={!selectedDocId || downloading !== '' || loadingReport}
            className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-50"
          >
            {downloading === 'csv' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {/* Document & Scope Selector */}
      <div className="bg-white rounded-3xl border border-slate-200 p-5 shadow-xs grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md:col-span-2">
          <label className="block text-[11px] font-bold uppercase text-slate-500 mb-1">Authorized Source Document</label>
          <select
            value={selectedDocId}
            onChange={(e) => setSelectedDocId(e.target.value)}
            disabled={loadingDocs || documents.length === 0}
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 bg-slate-50 focus:bg-white focus:outline-none focus:border-blue-600"
          >
            {documents.length === 0 && <option value="">No authorized documents uploaded yet</option>}
            {documents.map(doc => (
              <option key={doc.id} value={String(doc.id)}>
                Document #{doc.id} — {doc.original_name} ({doc.page_count} pages)
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-bold uppercase text-slate-500 mb-1">NAAC Criterion Scope</label>
          <select
            value={criterionScope}
            onChange={(e) => setCriterionScope(e.target.value)}
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 bg-slate-50 focus:bg-white focus:outline-none focus:border-blue-600"
          >
            <option value="ALL">Criteria 1 & 2 (Combined)</option>
            <option value="1">Criterion 1 Only (Curricular Aspects)</option>
            <option value="2">Criterion 2 Only (Teaching-Learning)</option>
          </select>
        </div>
      </div>

      {/* Disclaimer */}
      <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
        <span>
          <strong>Important Disclaimer:</strong> Internal Readiness Index (0–100) and Internal Readiness Equivalent (0–4.0) are deterministic platform estimates — <strong>not</strong> official NAAC accreditation scores or official NAAC CGPA predictions. Recommendations are clearly marked as suggested future actions, separate from verified document facts.
        </span>
      </div>

      {error && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
          <XCircle className="w-4 h-4 shrink-0 text-rose-600" />
          <span>{error}</span>
        </div>
      )}

      {loadingDocs || loadingReport ? (
        <div className="bg-white rounded-3xl border border-slate-200 p-12 text-center text-slate-500 text-xs space-y-2">
          <Loader2 className="w-7 h-7 animate-spin text-blue-600 mx-auto" />
          <p>Loading strictly grounded report data...</p>
        </div>
      ) : !selectedDocId || documents.length === 0 ? (
        <div className="bg-white rounded-3xl border border-slate-200 p-12 text-center space-y-2">
          <FileText className="w-10 h-10 text-slate-300 mx-auto" />
          <h3 className="text-sm font-bold text-slate-800">No Authorized Documents Found</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Upload an SSR or academic evidence PDF on the Documents &amp; OCR page to generate a strictly source-grounded report.
          </p>
        </div>
      ) : reportData && (
        <div className="space-y-6">
          {/* KPI Summary */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
              <p className="text-[10px] font-bold uppercase text-slate-400">Internal Readiness Index</p>
              <p className="text-2xl font-black text-slate-900 mt-1">{Number(reportData.readinessIndex || 0).toFixed(1)} <span className="text-xs font-semibold text-slate-400">/ 100</span></p>
              <p className="text-[11px] font-semibold text-blue-700 mt-1">{reportData.gradeEquivalent}</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
              <p className="text-[10px] font-bold uppercase text-slate-400">Internal Readiness Equiv.</p>
              <p className="text-2xl font-black text-slate-900 mt-1">{reportData.crGpa} <span className="text-xs font-semibold text-slate-400">/ 4.00</span></p>
              <p className="text-[11px] text-slate-500 mt-1">0–4 Scale (Not Official NAAC)</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
              <p className="text-[10px] font-bold uppercase text-slate-400">Verified Metrics</p>
              <p className="text-2xl font-black text-emerald-700 mt-1">
                {(reportData.metrics || []).filter(m => m.evidence_status === 'VERIFIED').length}
                <span className="text-xs font-semibold text-slate-400"> / {(reportData.metrics || []).length}</span>
              </p>
              <p className="text-[11px] text-slate-500 mt-1">
                {(reportData.metrics || []).filter(m => m.evidence_status === 'MISSING').length} missing
              </p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
              <p className="text-[10px] font-bold uppercase text-slate-400">Quality Gates</p>
              <p className="text-2xl font-black text-slate-900 mt-1">
                {reportData.preFlightValidation?.checks_passed ?? 0}
                <span className="text-xs font-semibold text-slate-400"> / {reportData.preFlightValidation?.total_checks ?? 0}</span>
              </p>
              <p className="text-[11px] text-slate-500 mt-1">
                HOD: {reportData.hodValidated ? 'Approved' : 'Pending'} | Principal: {reportData.principalValidated ? 'Approved' : 'Pending'}
              </p>
            </div>
          </div>

          {/* Verdict & Source Metadata */}
          <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-blue-600" />
                <h2 className="text-sm font-black text-slate-900">{reportData.finalRecommendation?.status}</h2>
              </div>
              <button
                type="button"
                onClick={() => documentAPI.openFile(reportData.documentId, 1, reportData.documentName || '').catch(err => alert(err?.message || 'Unable to open PDF document.'))}
                className="text-xs font-bold text-blue-600 hover:underline flex items-center gap-1 cursor-pointer"
              >
                <span>Open Source PDF</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">{reportData.finalRecommendation?.justification}</p>
            <p className="text-[11px] font-mono text-slate-400 truncate">
              Institution: {reportData.institution} | Affiliation: {reportData.universityAffiliation} | SHA-256: {reportData.integrityHash}
            </p>
          </div>

          {/* Exact 32-Subset Shapley Factor Chart */}
          <div className="bg-white rounded-3xl border border-slate-200 p-6 space-y-4 shadow-2xs">
            <div className="flex items-center gap-2">
              <Calculator className="w-4 h-4 text-blue-600" />
              <h3 className="text-sm font-extrabold text-slate-900">Score Derivation &amp; Exact 32-Subset Shapley Contributions</h3>
            </div>
            <p className="text-[11px] text-slate-500">
              Formula: S = 0.35C + 0.25M + 0.20G + 0.10Q + 0.10K | Base ({reportData.exactShapley?.base_value ?? 50}%) + Boost (+{reportData.exactShapley?.total_positive_boost ?? 0}) - Penalty (-{reportData.exactShapley?.total_negative_penalty ?? 0}) = {reportData.exactShapley?.predicted_score ?? 0}% | Subsets: {reportData.exactShapley?.subsets_evaluated ?? 32} | Error: {reportData.exactShapley?.efficiency_error ?? 0}
            </p>
            {Array.isArray(reportData.exactShapley?.feature_contributions) && (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={reportData.exactShapley.feature_contributions} layout="vertical" margin={{ left: 20, right: 20 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis type="number" tick={{ fontSize: 11 }} />
                    <YAxis type="category" dataKey="feature" width={190} tick={{ fontSize: 11 }} />
                    <ReferenceLine x={0} stroke="#475569" strokeWidth={1.5} />
                    <Tooltip />
                    <Bar dataKey="shap_value" name="Shapley pts">
                      {reportData.exactShapley.feature_contributions.map((entry, idx) => (
                        <Cell key={idx} fill={entry.shap_value >= 0 ? '#2563eb' : '#e11d48'} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          {/* Coordinator Sub-Criterion Cards: [SOURCE EVIDENCE] / [AI ANALYSIS] / [RECOMMENDATION] */}
          <div className="space-y-3">
            <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-600" />
              <span>Evidence Readings, Analysis &amp; Suggested Future Actions</span>
            </h3>
            {(reportData.findingsCards || []).map((card, idx) => (
              <div key={idx} className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
                <div className="bg-slate-50 border-b border-slate-200 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-slate-900">{card.heading}</span>
                  <span className="text-[11px] font-bold" style={{ color: card.statusColor }}>{card.statusText}</span>
                </div>
                <div className="p-4 space-y-2.5 text-xs">
                  <div className="grid grid-cols-1 sm:grid-cols-[150px_1fr] gap-1">
                    <span className="font-bold text-blue-700">[SOURCE EVIDENCE]:</span>
                    <span className="text-slate-700 leading-relaxed whitespace-pre-line">{card.source}</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[150px_1fr] gap-1">
                    <span className="font-bold text-slate-600">[AI ANALYSIS]:</span>
                    <span className="text-slate-700 leading-relaxed">{card.analysis}</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[150px_1fr] gap-1">
                    <span className="font-bold text-emerald-700">[RECOMMENDATIONS]:</span>
                    <span className="text-slate-700 leading-relaxed whitespace-pre-line">{card.recommendation}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Contradiction Box & Metric Table */}
          <div className={`p-4 rounded-2xl border text-xs ${reportData.contradictionBox?.status === 'PASS'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
            : 'bg-rose-50 border-rose-200 text-rose-900'
            }`}>
            <div className="font-extrabold flex items-center gap-1.5">
              {reportData.contradictionBox?.status === 'PASS' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
              <span>{reportData.contradictionBox?.headline}</span>
            </div>
            <p className="mt-1">{reportData.contradictionBox?.details}</p>
          </div>

          <div className="bg-white rounded-3xl border border-slate-200 overflow-x-auto shadow-2xs">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900 text-white">
                <tr>
                  <th className="p-3">Metric</th>
                  <th className="p-3">Title</th>
                  <th className="p-3">Page</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Confidence</th>
                  <th className="p-3 text-right">Est. GP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(reportData.metrics || []).map(m => (
                  <tr key={m.metric_id} className="hover:bg-slate-50">
                    <td className="p-3 font-mono font-bold text-slate-900">{m.metric_id}</td>
                    <td className="p-3 text-slate-700 max-w-xs">{m.title}</td>
                    <td className="p-3 font-mono text-slate-600">{m.page_number_display}</td>
                    <td className="p-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusStyle(m.evidence_status)}`}>
                        {m.evidence_status}
                      </span>
                    </td>
                    <td className="p-3 text-slate-600">{m.ai_confidence}</td>
                    <td className="p-3 text-right font-bold text-slate-900">
                      {m.grade_point !== null && m.grade_point !== undefined ? `${Number(m.grade_point).toFixed(1)} / 4.0` : 'N/A'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

export default ReportsPage;
