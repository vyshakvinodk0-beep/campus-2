import React, { useState, useEffect } from 'react';
import { X, ExternalLink, Download, FileText } from 'lucide-react';
import { triggerBlobDownload } from '../utils/download';

const PdfPreviewModal = () => {
  const [pdfState, setPdfState] = useState(null);

  useEffect(() => {
    const handleOpen = (e) => {
      const detail = e?.detail;
      if (!detail?.url) return;
      setPdfState((prev) => {
        if (prev?.url && prev.url !== detail.url) {
          window.URL.revokeObjectURL(prev.url);
        }
        return detail;
      });
    };
    window.addEventListener('campusinsight:open-pdf', handleOpen);
    return () => window.removeEventListener('campusinsight:open-pdf', handleOpen);
  }, []);

  useEffect(() => {
    if (!pdfState) return;
    const onKey = (e) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pdfState]);

  const handleClose = () => {
    setPdfState((prev) => {
      if (prev?.url) {
        window.URL.revokeObjectURL(prev.url);
      }
      return null;
    });
  };

  if (!pdfState) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="w-full max-w-6xl h-[90vh] bg-white rounded-3xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col">
        <div className="px-5 py-3 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileText className="w-4 h-4 text-blue-400 shrink-0" />
            <span className="text-xs font-bold truncate">{pdfState.filename || 'Source Document.pdf'}</span>
            {pdfState.page > 0 && (
              <span className="px-2 py-0.5 rounded-md bg-blue-500/20 border border-blue-400/30 text-blue-200 text-[11px] font-mono font-bold shrink-0">
                Page {pdfState.page}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => window.open(pdfState.target, '_blank', 'noopener,noreferrer')}
              className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open Tab</span>
            </button>
            <button
              type="button"
              onClick={() => triggerBlobDownload(pdfState.blob, pdfState.filename || 'document.pdf', 'application/pdf')}
              className="px-3 py-1.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download</span>
            </button>
            <button
              type="button"
              aria-label="Close PDF preview"
              onClick={handleClose}
              className="p-1.5 rounded-xl text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <iframe
          src={pdfState.target}
          title={pdfState.filename || 'PDF Viewer'}
          className="w-full flex-1 bg-slate-100 border-0"
        />
      </div>
    </div>
  );
};

export default PdfPreviewModal;
