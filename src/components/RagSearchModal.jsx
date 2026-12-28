import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { documentAPI, searchAPI } from '../services/api';
import { 
  Search, X, Sparkles, FileText, Table, AlertTriangle, Lightbulb, 
  Loader2, ArrowRight, BookOpen, Layers, ShieldCheck, History,
  Maximize2, Minimize2, MessageSquare, CornerDownLeft, Copy, Check,
  Bot, HelpCircle
} from 'lucide-react';

const SUGGESTED_QUERIES = [
  "What evidence is missing for PO-CO attainment in 1.1?",
  "BOS Revision Minutes & statutory governance",
  "Is 20% syllabus revision delta highlighted?",
  "Feedback System 1.4 Action Taken Report status",
  "VAC 30+ hour course curricula compliance",
  "What are the DVV scrutiny risks for Criterion 1?",
  "What evidence is required for Metric 1.3.3 internships?"
];

const renderFormattedAnswer = (text) => {
  if (!text) return null;
  const lines = text.split('\n');

  return (
    <div className="space-y-1.5 text-xs leading-relaxed">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return <div key={idx} className="h-1" />;
        }

        // Section headers with emoji prefixes
        if (
          trimmed.startsWith('📋') || trimmed.startsWith('📌') || 
          trimmed.startsWith('✅') || trimmed.startsWith('🔍') || 
          trimmed.startsWith('⚠️') || trimmed.startsWith('🎯') ||
          trimmed.startsWith('📄') || trimmed.startsWith('⚖️') || 
          trimmed.startsWith('🛠️')
        ) {
          return (
            <div key={idx} className="font-extrabold text-slate-900 pt-1 text-[12px] flex items-center gap-1.5">
              <span>{trimmed}</span>
            </div>
          );
        }

        // Bullet point lines
        if (trimmed.startsWith('• ') || trimmed.startsWith('- ')) {
          const content = trimmed.substring(2);
          const parts = content.split(/(\*\*.*?\*\*)/g);
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-2 text-slate-700">
              <span className="text-purple-600 font-black text-sm leading-none mt-0.5">•</span>
              <span className="flex-1">
                {parts.map((p, pIdx) => {
                  if (p.startsWith('**') && p.endsWith('**')) {
                    return <strong key={pIdx} className="font-bold text-slate-900">{p.slice(2, -2)}</strong>;
                  }
                  return p;
                })}
              </span>
            </div>
          );
        }

        // Regular paragraphs with bold markdown support
        const parts = trimmed.split(/(\*\*.*?\*\*)/g);
        return (
          <p key={idx} className="text-slate-700">
            {parts.map((p, pIdx) => {
              if (p.startsWith('**') && p.endsWith('**')) {
                return <strong key={pIdx} className="font-bold text-slate-900">{p.slice(2, -2)}</strong>;
              }
              return p;
            })}
          </p>
        );
      })}
    </div>
  );
};

const RagSearchModal = ({ isOpen = false, onClose = () => {}, onOpen = () => {} }) => {
  const navigate = useNavigate();
  const [internalOpen, setInternalOpen] = useState(isOpen);
  const [isMaximized, setIsMaximized] = useState(false);
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState('ai'); // 'ai' default for AI assistant | 'search'
  const [searchResults, setSearchResults] = useState(null);
  const [aiAnswer, setAiAnswer] = useState(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showTooltip, setShowTooltip] = useState(false);
  const inputRef = useRef(null);

  // Sync with prop isOpen
  useEffect(() => {
    setInternalOpen(isOpen);
  }, [isOpen]);

  const effectiveOpen = internalOpen;

  const handleToggle = () => {
    if (effectiveOpen) {
      setInternalOpen(false);
      onClose();
    } else {
      setInternalOpen(true);
      onOpen();
    }
  };

  const handleClose = () => {
    setInternalOpen(false);
    onClose();
  };

  useEffect(() => {
    if (effectiveOpen) {
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [effectiveOpen]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        handleToggle();
      }
      if (e.key === 'Escape' && effectiveOpen) {
        handleClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [effectiveOpen]);

  const handleSearch = async (e, forcedQuery = null) => {
    if (e) e.preventDefault();
    const q = (forcedQuery !== null ? forcedQuery : query).trim();
    if (!q) return;

    if (forcedQuery !== null) {
      setQuery(forcedQuery);
    }

    setLoading(true);
    try {
      if (activeTab === 'search') {
        const res = await searchAPI.globalSearch(q);
        setSearchResults(res.data?.results || {});
      } else {
        const res = await documentAPI.ragQuery(q);
        setAiAnswer(res.data);
      }
    } catch (err) {
      console.error('Search error:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleCopyAnswer = () => {
    if (!aiAnswer?.answer) return;
    navigator.clipboard.writeText(aiAnswer.answer);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleNavigate = (path) => {
    handleClose();
    navigate(path);
  };

  const [isDocked, setIsDocked] = useState(false);

  return (
    <>
      {/* =========================================================================
          1. FLOATING LAUNCHER BUTTON / DOCKED COMPACT WIDGET
      ========================================================================= */}
      <div className={`fixed z-50 flex items-center select-none transition-all duration-300 ${
        isDocked ? 'bottom-2 right-4' : 'bottom-6 right-6'
      }`}>
        {/* Hover Tooltip (shown when closed & not docked) */}
        {!effectiveOpen && !isDocked && (
          <div 
            className={`hidden sm:flex items-center gap-2 mr-3 px-3.5 py-1.5 rounded-2xl bg-slate-900/90 text-white text-xs font-semibold shadow-xl border border-slate-700/80 backdrop-blur-md transition-all duration-200 pointer-events-none ${
              showTooltip ? 'opacity-100 translate-x-0' : 'opacity-0 translate-x-2'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 text-purple-400" />
            <span>Ask RAG Assistant</span>
            <kbd className="px-1.5 py-0.5 text-[10px] font-mono bg-slate-800 text-slate-300 rounded border border-slate-700">
              Ctrl+K
            </kbd>
          </div>
        )}

        {/* Docked Compact Pill or Circular Trigger Button */}
        {isDocked ? (
          <div className="flex items-center gap-1.5 bg-slate-900/90 text-white px-3 py-1 rounded-full text-xs font-bold border border-slate-700 shadow-xl backdrop-blur-md">
            <button
              onClick={handleToggle}
              className="flex items-center gap-1.5 hover:text-purple-300 transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 text-purple-400" />
              <span>Copilot</span>
            </button>
            <button
              onClick={() => setIsDocked(false)}
              className="text-slate-400 hover:text-white text-[10px] ml-1 cursor-pointer"
              title="Expand launcher button"
            >
              ▲
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsDocked(true)}
              className="w-5 h-5 rounded-full bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center text-[10px] border border-slate-600 transition-colors shadow-sm cursor-pointer"
              title="Dock Copilot to bottom (avoid obscuring content)"
            >
              ▼
            </button>
            <button
              type="button"
              onClick={handleToggle}
              onMouseEnter={() => setShowTooltip(true)}
              onMouseLeave={() => setShowTooltip(false)}
              className={`relative w-12 h-12 rounded-full flex items-center justify-center transition-all duration-300 shadow-xl cursor-pointer group focus:outline-none ${
                effectiveOpen
                  ? 'bg-slate-900 text-white hover:bg-slate-800 shadow-slate-900/30 rotate-90 scale-95'
                  : 'bg-gradient-to-tr from-purple-600 via-indigo-600 to-blue-500 hover:from-purple-500 hover:via-indigo-500 hover:to-blue-400 text-white shadow-purple-500/40 hover:shadow-2xl hover:scale-105 active:scale-95'
              }`}
              title={effectiveOpen ? "Close Assistant" : "Ask RAG AI Assistant"}
              aria-label="Toggle RAG AI Assistant"
            >
              {!effectiveOpen && (
                <span className="absolute -inset-1 rounded-full bg-gradient-to-r from-purple-500 to-indigo-500 opacity-30 blur-xs animate-pulse -z-10" />
              )}
              {effectiveOpen ? (
                <X className="w-5 h-5 transition-transform" />
              ) : (
                <Sparkles className="w-5 h-5 animate-in zoom-in-75 duration-200" />
              )}
            </button>
          </div>
        )}
      </div>

      {/* =========================================================================
          2. EXPANDED RAG ASSISTANT WINDOW / FLOATING CARD OR MAXIMIZED MODAL
      ========================================================================= */}
      {effectiveOpen && (
        <>
          {/* Backdrop (Only when maximized or on mobile) */}
          {(isMaximized || window.innerWidth < 640) && (
            <div 
              onClick={handleClose}
              className="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-xs animate-in fade-in duration-200" 
            />
          )}

          <div
            className={`fixed z-50 bg-white border border-slate-200/90 shadow-2xl flex flex-col overflow-hidden transition-all duration-200 ${
              isMaximized
                ? 'inset-4 sm:inset-10 max-w-4xl max-h-[90vh] mx-auto rounded-3xl animate-in zoom-in-95'
                : 'bottom-24 right-4 sm:right-6 w-[calc(100vw-2rem)] sm:w-[460px] md:w-[480px] h-[580px] max-h-[82vh] rounded-3xl animate-in slide-in-from-bottom-6 zoom-in-95'
            }`}
          >
            {/* Header */}
            <div className="px-4 py-3.5 bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-purple-500 to-indigo-500 flex items-center justify-center shadow-inner border border-purple-300/30">
                  <Sparkles className="w-5 h-5 text-white" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-extrabold text-sm tracking-tight text-white flex items-center gap-1.5">
                      <span>CampusInsight RAG Copilot</span>
                    </h3>
                    <span className="px-1.5 py-0.2 rounded-full text-[9px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                      Live Grounded
                    </span>
                  </div>
                  <p className="text-[11px] text-purple-200/80 leading-tight">
                    Strict evidence retrieval for NAAC Criterion 1
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 text-slate-300">
                <button
                  type="button"
                  onClick={() => setIsMaximized(!isMaximized)}
                  className="p-1.5 rounded-lg hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
                  title={isMaximized ? "Restore floating window" : "Maximize view"}
                >
                  {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  className="p-1.5 rounded-lg hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
                  title="Close Assistant"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Mode Switcher Tabs */}
            <div className="flex items-center gap-2 px-4 py-2 bg-slate-50 border-b border-slate-100 text-xs font-bold shrink-0">
              <button
                type="button"
                onClick={() => { setActiveTab('ai'); if (query.trim()) handleSearch(); }}
                className={`px-3 py-1.5 rounded-xl transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTab === 'ai'
                    ? 'bg-white text-purple-700 shadow-xs border border-purple-200 ring-1 ring-purple-100'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                <span>RAG AI Assistant</span>
              </button>
              <button
                type="button"
                onClick={() => { setActiveTab('search'); if (query.trim()) handleSearch(); }}
                className={`px-3 py-1.5 rounded-xl transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTab === 'search'
                    ? 'bg-white text-blue-700 shadow-xs border border-blue-200 ring-1 ring-blue-100'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Search className="w-3.5 h-3.5 text-blue-600" />
                <span>Keyword & Metadata</span>
              </button>
            </div>

            {/* Search Input Bar */}
            <div className="p-3 border-b border-slate-100 shrink-0">
              <form onSubmit={handleSearch} className="flex items-center gap-2">
                <div className="flex-1 relative flex items-center">
                  <input
                    ref={inputRef}
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={
                      activeTab === 'ai'
                        ? "Ask AI: 'What evidence is missing for 1.1?'"
                        : "Search metrics, documents, evidence, gaps..."
                    }
                    className="w-full px-3.5 py-2.5 pr-8 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-purple-400 focus:ring-2 focus:ring-purple-100 transition-all"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => { setQuery(''); setSearchResults(null); setAiAnswer(null); }}
                      className="absolute right-2.5 p-1 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={!query.trim() || loading}
                  className="px-3.5 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 disabled:opacity-40 text-white text-xs font-bold flex items-center gap-1 shadow-sm transition-all cursor-pointer disabled:cursor-not-allowed shrink-0"
                >
                  {loading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <span>Ask</span>
                      <CornerDownLeft className="w-3.5 h-3.5" />
                    </>
                  )}
                </button>
              </form>
            </div>

            {/* Scrollable Content Area */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
              {loading && (
                <div className="py-16 text-center space-y-3">
                  <div className="w-12 h-12 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center mx-auto border border-purple-200">
                    <Loader2 className="w-6 h-6 animate-spin" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-slate-800 font-bold text-sm">
                      {activeTab === 'search' ? 'Indexing Institutional Knowledge...' : 'Retrieving Grounded Evidence Chunks...'}
                    </p>
                    <p className="text-slate-500 text-[11px]">
                      Cross-verifying statutory Board of Studies, syllabus revisions, and matrices.
                    </p>
                  </div>
                </div>
              )}

              {/* Initial Empty State / Suggestions */}
              {!loading && !searchResults && !aiAnswer && (
                <div className="py-6 text-center space-y-4">
                  <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-purple-100 to-indigo-100 text-purple-700 flex items-center justify-center mx-auto border border-purple-200">
                    <Bot className="w-6 h-6" />
                  </div>
                  <div>
                    <h4 className="font-extrabold text-slate-900 text-sm">
                      Ask Any NAAC Accreditation Question
                    </h4>
                    <p className="text-slate-500 text-xs mt-0.5 max-w-xs mx-auto">
                      Grounded in uploaded syllabus registers, minutes, and institutional artifacts.
                    </p>
                  </div>

                  {/* Suggestion Chips */}
                  <div className="space-y-1.5 pt-2 text-left">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block px-1">
                      Suggested Inquiries:
                    </span>
                    <div className="flex flex-col gap-1.5">
                      {SUGGESTED_QUERIES.map((sq, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={(e) => handleSearch(e, sq)}
                          className="p-2.5 rounded-xl bg-slate-50 hover:bg-purple-50/70 border border-slate-200/80 hover:border-purple-200 text-left text-slate-700 hover:text-purple-900 text-xs font-semibold flex items-center justify-between gap-2 transition-all cursor-pointer group"
                        >
                          <span className="truncate">{sq}</span>
                          <ArrowRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-purple-600 shrink-0 group-hover:translate-x-0.5 transition-transform" />
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Keyword Search Results View */}
              {!loading && searchResults && (
                <div className="space-y-4">
                  {searchResults.documents?.length > 0 && (
                    <div className="space-y-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block">
                        Documents ({searchResults.documents.length})
                      </span>
                      <div className="space-y-1.5">
                        {searchResults.documents.map((doc) => (
                          <div
                            key={doc.id}
                            onClick={() => handleNavigate('/documents')}
                            className="p-2.5 rounded-xl bg-slate-50 hover:bg-blue-50/70 border border-slate-200 cursor-pointer flex items-center justify-between transition-colors"
                          >
                            <div className="flex items-center gap-2 truncate">
                              <FileText className="w-4 h-4 text-blue-600 shrink-0" />
                              <span className="font-bold text-slate-900 truncate">{doc.title}</span>
                              <span className="px-1.5 py-0.2 rounded text-[10px] bg-blue-100 text-blue-800 font-mono shrink-0">
                                Sub-{doc.sub_criterion}
                              </span>
                            </div>
                            <span className="text-[11px] text-slate-500 shrink-0">{doc.status}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {searchResults.metrics?.length > 0 && (
                    <div className="space-y-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block">
                        Metrics ({searchResults.metrics.length})
                      </span>
                      <div className="space-y-1.5">
                        {searchResults.metrics.map((m) => (
                          <div
                            key={m.id}
                            onClick={() => handleNavigate('/evidence-matrix')}
                            className="p-2.5 rounded-xl bg-slate-50 hover:bg-emerald-50/70 border border-slate-200 cursor-pointer flex items-center justify-between transition-colors"
                          >
                            <div className="flex items-center gap-2 truncate">
                              <Table className="w-4 h-4 text-emerald-600 shrink-0" />
                              <span className="font-bold text-slate-900 truncate">[{m.metric_id}] {m.name}</span>
                            </div>
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 shrink-0">
                              {m.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {searchResults.gaps?.length > 0 && (
                    <div className="space-y-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block">
                        Identified Gaps ({searchResults.gaps.length})
                      </span>
                      <div className="space-y-1.5">
                        {searchResults.gaps.map((g) => (
                          <div
                            key={g.id}
                            onClick={() => handleNavigate('/gaps-recommendations')}
                            className="p-2.5 rounded-xl bg-slate-50 hover:bg-amber-50/70 border border-slate-200 cursor-pointer flex items-center justify-between transition-colors"
                          >
                            <div className="flex items-center gap-2 truncate">
                              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                              <span className="font-bold text-slate-900 truncate">{g.title}</span>
                              <span className="px-1.5 py-0.2 rounded text-[10px] bg-amber-100 text-amber-800 font-mono shrink-0">
                                Sub-{g.sub_criterion}
                              </span>
                            </div>
                            <span className="text-[10px] font-bold text-amber-700 shrink-0">{g.severity}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {(!searchResults.documents?.length && !searchResults.metrics?.length && !searchResults.gaps?.length) && (
                    <p className="text-center text-slate-500 py-6">No matching items found for "{query}"</p>
                  )}
                </div>
              )}

              {/* RAG AI Assistant Answer View */}
              {!loading && aiAnswer && (
                <div className="space-y-4">
                  <div className="p-4 rounded-2xl bg-gradient-to-br from-purple-50/90 to-indigo-50/60 border border-purple-200 text-slate-800 space-y-3 shadow-xs">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 text-purple-900 font-extrabold">
                        <Sparkles className="w-4 h-4 text-purple-600" />
                        <span>Grounded Synthesized Answer</span>
                      </div>
                      <button
                        type="button"
                        onClick={handleCopyAnswer}
                        className="px-2 py-1 rounded-lg bg-white/80 hover:bg-white text-slate-600 hover:text-slate-900 border border-purple-200 text-[10px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
                      >
                        {copied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>

                    <div className="text-xs text-slate-700 font-normal">
                      {renderFormattedAnswer(aiAnswer.answer)}
                    </div>
                  </div>

                  {/* Sources & Grounded Citations */}
                  {aiAnswer.sources?.length > 0 && (
                    <div className="space-y-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 block">
                        Grounded Document Citations ({aiAnswer.sources.length})
                      </span>
                      <div className="space-y-2">
                        {aiAnswer.sources.map((src, i) => (
                          <div 
                            key={i} 
                            onClick={() => handleNavigate('/documents')}
                            className="p-3 rounded-xl bg-slate-50 hover:bg-slate-100/80 border border-slate-200 text-slate-700 space-y-1.5 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-extrabold text-slate-900 text-xs flex items-center gap-1.5">
                                <FileText className="w-3.5 h-3.5 text-blue-600" />
                                {src.filename}
                              </span>
                              <span className="text-[10px] font-mono text-blue-700 font-extrabold bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                                Page {src.page_number}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-600 italic bg-white p-2 rounded-lg border border-slate-200/60">
                              "{src.snippet}..."
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-3 bg-slate-50 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-500 shrink-0">
              <span className="flex items-center gap-1">
                Press <kbd className="px-1.5 py-0.5 bg-white border border-slate-200 rounded font-mono text-[10px]">Enter</kbd> to ask
              </span>
              <span className="flex items-center gap-1 font-bold text-emerald-700">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                100% Evidence Grounded
              </span>
            </div>
          </div>
        </>
      )}
    </>
  );
};

export default RagSearchModal;
