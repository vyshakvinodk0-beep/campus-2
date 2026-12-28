import React, { useState, useEffect } from 'react';
import { analyticsAPI, adminAPI, documentAPI } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { 
  ShieldCheck, Shield, CheckCircle2, Lock, Cpu, Database, 
  RotateCw, RefreshCw, FileText, Check, AlertTriangle, Layers, 
  Sliders, Info, Award, UserCheck, XCircle 
} from 'lucide-react';

const TrustCenterPage = () => {
  const { user } = useAuth();
  const [documents, setDocuments] = useState([]);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [qualityGate, setQualityGate] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [systemConfig, setSystemConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [actionMessage, setActionMessage] = useState(null);
  const [actionLoading, setActionLoading] = useState(false);

  const fetchData = async (docIdOverride = selectedDocId) => {
    setLoading(true);
    try {
      const promises = [
        analyticsAPI.getQualityGate(docIdOverride || null),
        analyticsAPI.getAuditTrail(),
        documentAPI.list()
      ];
      if (user?.role === 'Administrator') {
        promises.push(adminAPI.getConfig());
      }
      const [qgRes, auditRes, docsRes, cfgRes] = await Promise.allSettled(promises);
      if (qgRes.status === 'fulfilled') {
        const qgData = qgRes.value?.data || null;
        setQualityGate(qgData);
        if (!docIdOverride && qgData?.document_id) {
          setSelectedDocId(String(qgData.document_id));
        }
      }
      if (auditRes.status === 'fulfilled') setAuditLogs(auditRes.value?.data || []);
      if (docsRes.status === 'fulfilled') setDocuments(Array.isArray(docsRes.value?.data) ? docsRes.value.data : []);
      if (cfgRes && cfgRes.status === 'fulfilled') setSystemConfig(cfgRes.value?.data || null);
    } catch (err) {
      console.error('Failed to load trust center data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleSelectDocument = (newDocId) => {
    setSelectedDocId(newDocId);
    fetchData(newDocId);
  };

  const handleReindexRag = async () => {
    setActionLoading(true);
    setActionMessage(null);
    try {
      const res = await adminAPI.reindexRag();
      setActionMessage(res.data?.message || 'FAISS Vector store re-indexed successfully.');
      fetchData();
    } catch (err) {
      setActionMessage(err.response?.data?.detail || 'Failed to reindex vector store.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleClearCache = async () => {
    setActionLoading(true);
    setActionMessage(null);
    try {
      const res = await adminAPI.clearCache();
      setActionMessage(res.data?.message || 'System cache cleared.');
      fetchData();
    } catch (err) {
      setActionMessage(err.response?.data?.detail || 'Failed to clear cache.');
    } finally {
      setActionLoading(false);
    }
  };

  const checks = Array.isArray(qualityGate?.checks) ? qualityGate.checks : [];
  const totalChecks = checks.length;
  const passedCount = checks.filter(c => (c.status ? c.status === 'PASS' : c.passed === true)).length;
  const warningCount = checks.filter(c => c.status === 'WARNING').length;
  const failedCount = checks.filter(c => (c.status ? c.status === 'FAIL' : c.passed === false)).length;

  return (
    <div className="space-y-8 pb-12 font-sans">
      
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
              Institutional Trust Center
            </span>
            <span className="text-xs text-slate-500 font-medium">Explainability & Compliance Assurance</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight">Trust, Quality Gate & Audit Lineage</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Transparent AI grounding rules, 12-point Quality Gate verification, and immutable governance audit trail.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {documents.length > 0 && (
            <select
              value={selectedDocId}
              onChange={(e) => handleSelectDocument(e.target.value)}
              className="px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 shadow-2xs focus:outline-none focus:border-blue-600 cursor-pointer"
            >
              {documents.map((doc) => (
                <option key={doc.id} value={String(doc.id)}>
                  Doc #{doc.id} — {doc.original_name}
                </option>
              ))}
            </select>
          )}
          <button
            onClick={() => fetchData(selectedDocId)}
            className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 text-xs font-bold flex items-center gap-1.5 shadow-2xs cursor-pointer transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh Lineage</span>
          </button>
        </div>
      </div>

      {actionMessage && (
        <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2 font-bold">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>{actionMessage}</span>
          </div>
          <button onClick={() => setActionMessage(null)} className="text-emerald-700 font-bold">Dismiss</button>
        </div>
      )}

      {/* 12-Point Quality Gate Banner */}
      <div className="p-6 rounded-3xl bg-gradient-to-r from-slate-900 to-slate-800 text-white shadow-xl space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-700 pb-5">
          <div className="flex items-center gap-3">
            <div className={`w-12 h-12 rounded-2xl border flex items-center justify-center ${
              failedCount > 0 
                ? 'bg-rose-500/20 text-rose-400 border-rose-500/30' 
                : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
            }`}>
              <ShieldCheck className="w-7 h-7" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-black tracking-tight">12-Point AI Grounding & Quality Gate</h2>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                  totalChecks === 0
                    ? 'bg-slate-700/60 text-slate-300 border-slate-600'
                    : failedCount > 0 
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40' 
                    : (warningCount > 0 
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' 
                        : 'bg-emerald-400/20 text-emerald-300 border-emerald-400/30')
                }`}>
                  {totalChecks === 0
                    ? 'NO DOCUMENT ANALYZED'
                    : failedCount > 0 
                    ? `ATTENTION: ${failedCount} CHECK(S) FAILED (${passedCount}/${totalChecks} PASSED${warningCount > 0 ? `, ${warningCount} WARNING` : ''})` 
                    : (warningCount > 0 
                        ? `PASSED WITH WARNINGS (${passedCount}/${totalChecks} PASS, ${warningCount} WARNING)` 
                        : `PASSED (${passedCount}/${totalChecks})`)}
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-0.5">
                {qualityGate?.document_name
                  ? `Evaluating Document #${qualityGate.document_id}: ${qualityGate.document_name} — verified for page attribution, deterministic scoring, and zero hallucination.`
                  : 'Every NAAC Criteria 1 & 2 insight is verified for real page attribution, deterministic scoring, and zero hallucination.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {user?.role === 'Administrator' && (
              <>
                <button
                  onClick={handleReindexRag}
                  disabled={actionLoading}
                  className="px-3 py-1.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-xs font-bold text-slate-100 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Database className="w-3.5 h-3.5 text-blue-400" />
                  <span>Reindex FAISS</span>
                </button>
                <button
                  onClick={handleClearCache}
                  disabled={actionLoading}
                  className="px-3 py-1.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-xs font-bold text-slate-100 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5 text-purple-400" />
                  <span>Clear Buffers</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Checks Grid */}
        {checks.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-800/60 border border-slate-700 text-center text-xs text-slate-300">
            Upload an institutional PDF on the Documents page to execute all 12 AI Grounding &amp; Quality Gate checks.
          </div>
        ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {checks.map((check) => {
            const isFail = check.status ? check.status === 'FAIL' : check.passed === false;
            const isWarning = check.status === 'WARNING';
            return (
              <div
                key={check.checkNumber}
                className={`p-3.5 rounded-2xl bg-slate-800/80 border text-xs space-y-1.5 transition-colors ${
                  isFail 
                    ? 'border-rose-500/60 bg-rose-950/20 shadow-xs' 
                    : (isWarning ? 'border-amber-500/50 bg-amber-950/20' : 'border-slate-700 hover:border-emerald-500/50')
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[10px] font-bold text-slate-400">
                    CHECK #{check.checkNumber}
                  </span>
                  {isFail ? (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-rose-400 bg-rose-950/80 px-2 py-0.5 rounded border border-rose-800">
                      <XCircle className="w-3 h-3 text-rose-400" />
                      Failed
                    </span>
                  ) : isWarning ? (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-amber-400 bg-amber-950/80 px-2 py-0.5 rounded border border-amber-800">
                      <AlertTriangle className="w-3 h-3 text-amber-400" />
                      Warning
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800">
                      <Check className="w-3 h-3 text-emerald-400" />
                      Passed
                    </span>
                  )}
                </div>
                <h4 className="font-bold text-white text-xs">{check.name}</h4>
                <p className="text-[11px] text-slate-300 leading-snug">{check.details}</p>
              </div>
            );
          })}
        </div>
        )}
      </div>

      {/* Deterministic Scoring Formula Card */}
      <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs space-y-4">
        <div className="flex items-center gap-2.5 border-b border-slate-100 pb-3">
          <div className="p-2 rounded-xl bg-blue-50 text-blue-600">
            <Sliders className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-extrabold text-slate-900">Deterministic Scoring Formula Specification</h3>
            <p className="text-xs text-slate-500">
              NAAC Criteria 1 &amp; 2 Readiness = Weighted sum of transparent institutional compliance factors
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-5 gap-3 text-xs">
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
            <span className="text-[10px] font-extrabold text-blue-600 uppercase tracking-wider block">35% Weight</span>
            <p className="font-bold text-slate-900">Evidence Completeness</p>
            <p className="text-[11px] text-slate-500">Ratio of verified evidence items vs required benchmarks</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
            <span className="text-[10px] font-extrabold text-emerald-600 uppercase tracking-wider block">25% Weight</span>
            <p className="font-bold text-slate-900">Metric Relevance</p>
            <p className="text-[11px] text-slate-500">Alignment of BOS minutes and syllabi with NAAC indicators</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
            <span className="text-[10px] font-extrabold text-purple-600 uppercase tracking-wider block">20% Weight</span>
            <p className="font-bold text-slate-900">Human Validation</p>
            <p className="text-[11px] text-slate-500">Stage 1 (HOD) + Stage 2 (Principal) certification status</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
            <span className="text-[10px] font-extrabold text-amber-600 uppercase tracking-wider block">10% Weight</span>
            <p className="font-bold text-slate-900">Document Quality</p>
            <p className="text-[11px] text-slate-500">Digital PDF clarity, OCR confidence, and readability index</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
            <span className="text-[10px] font-extrabold text-indigo-600 uppercase tracking-wider block">10% Weight</span>
            <p className="font-bold text-slate-900">Consistency</p>
            <p className="text-[11px] text-slate-500">Absence of conflicting metric claims across departmental uploads</p>
          </div>
        </div>
      </div>

      {/* Immutable Governance Audit Trail */}
      <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs space-y-4">
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-purple-50 text-purple-600">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900">Tamper-Evident Governance Audit Trail</h3>
              <p className="text-xs text-slate-500">
                Chronological log of document uploads, multi-role validations, and administrative actions
              </p>
            </div>
          </div>
          <span className="text-xs font-bold text-slate-500">
            Total Log Entries: <strong>{auditLogs.length}</strong>
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-4">User & Role</th>
                <th className="py-3 px-4">Action</th>
                <th className="py-3 px-4">Target Resource</th>
                <th className="py-3 px-4">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {auditLogs.slice(0, 15).map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="py-3 px-4 whitespace-nowrap text-slate-500 font-mono text-[11px]">
                    {new Date(log.timestamp).toLocaleString()}
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <p className="font-bold text-slate-900">{log.user_name || 'System User'}</p>
                    <span className="text-[10px] text-slate-400 font-medium">{log.user_role || 'Faculty'}</span>
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                      {log.action}
                    </span>
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap font-mono text-[11px] text-slate-700">
                    {log.target_resource || log.target_type}
                  </td>
                  <td className="py-3 px-4 text-slate-600 text-[11px] leading-snug">
                    {log.details}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
};

export default TrustCenterPage;
