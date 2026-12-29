import axios from 'axios';
import { extractBlobErrorMessage } from '../utils/download';

const API_BASE = '/api';

const api = axios.create({
  baseURL: API_BASE,
  timeout: 60000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Helper to read active JWT from localStorage (remembered) or sessionStorage (current tab)
export function getStoredToken() {
  return localStorage.getItem('token') || sessionStorage.getItem('token');
}

// Interceptor to inject JWT token
api.interceptors.request.use((config) => {
  const token = getStoredToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
}, (error) => Promise.reject(error));

const AUTH_CREDENTIAL_ROUTES = [
  '/auth/login',
  '/auth/register',
  '/auth/reset-password',
  '/auth/verify-otp',
  '/auth/send-otp',
  '/auth/security-question'
];

// Response interceptor to handle genuine session expiry cleanly without interfering with wrong-password responses
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const reqUrl = String(error.config?.url || '');
    const isAuthAttempt = AUTH_CREDENTIAL_ROUTES.some(route => reqUrl.includes(route));
    if (error.response?.status === 401 && !isAuthAttempt && getStoredToken()) {
      localStorage.removeItem('token');
      sessionStorage.removeItem('token');
      sessionStorage.setItem('session_expired', '1');
    }
    return Promise.reject(error);
  }
);

export const authAPI = {
  getHealth: () => api.get('/health'),
  login: (email, password, rememberMe = true) => api.post('/auth/login', { email, password, remember_me: rememberMe }),
  sendOtp: (email, purpose = 'verification') => api.post('/auth/send-otp', { email, purpose }),
  verifyOtp: (email, otp, purpose = 'verification', autoLogin = false) => api.post('/auth/verify-otp', { email, otp, purpose, auto_login: autoLogin }),
  checkGoogleEmail: (email) => api.post('/auth/google-check-email', { email }),
  googleOAuth: (payload) => api.post('/auth/google-oauth', payload),
  googleRegister: (email, fullName, department = 'Computer Science & Engineering', token = null) =>
    api.post('/auth/google-register', { email, full_name: fullName, department, token }),
  googleLogin: (email, fullName = 'Google User', role = 'Faculty', department = 'Computer Science & Engineering', token = null) =>
    api.post('/auth/google-login', { email, full_name: fullName, role, department, token }),
  requestPasswordReset: (email) => api.post('/auth/request-password-reset', { email }),
  resetPassword: (email, securityQuestion, securityAnswer, newPassword) =>
    api.post('/auth/reset-password', { email, security_question: securityQuestion, security_answer: securityAnswer, new_password: newPassword }),
  updateSecurityQuestion: (currentPassword, securityQuestion, securityAnswer) =>
    api.post('/auth/security-question', { current_password: currentPassword, security_question: securityQuestion, security_answer: securityAnswer }),
  register: (userData) => api.post('/auth/register', userData),
  logout: () => api.post('/auth/logout'),
  createUser: (userData) => api.post('/auth/users/create', userData),
  getMe: () => api.get('/auth/me'),
  listUsers: () => api.get('/auth/users'),
  getUsers: () => api.get('/auth/users'),
  updateUserRole: (userId, role, isActive = true) => api.post('/auth/users/update-role', { user_id: userId, role, is_active: isActive }),
  deleteUser: (userId) => api.delete(`/auth/users/${userId}`),
};

export const documentAPI = {
  upload: (formData) => api.post('/documents/upload', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 300000 // 5 minutes timeout for document upload & processing initiation
  }),
  list: (subCriterion = 'All', validationStatus = 'All') => api.get(`/documents?sub_criterion=${subCriterion}&validation_status=${validationStatus}`),
  getAll: (subCriterion = 'All', validationStatus = 'All') => api.get(`/documents?sub_criterion=${subCriterion}&validation_status=${validationStatus}`),
  getStatus: (id) => api.get(`/documents/${id}/status`),
  retryProcessing: (id) => api.post(`/documents/${id}/retry`),
  getValidationSummary: (id) => api.get(`/documents/${id}/validation-summary`),
  validateHod: (id) => api.post(`/documents/${id}/validate-hod`),
  rejectHod: (id, rejection_reason) => api.post(`/documents/${id}/reject-hod`, { rejection_reason }),
  requestRevisionHod: (id, rejection_reason) => api.post(`/documents/${id}/request-revision-hod`, { rejection_reason }),
  validatePrincipal: (id) => api.post(`/documents/${id}/validate-principal`),
  rejectPrincipal: (id, rejection_reason) => api.post(`/documents/${id}/reject-principal`, { rejection_reason }),
  requestRevisionPrincipal: (id, rejection_reason) => api.post(`/documents/${id}/request-revision-principal`, { rejection_reason }),
  delete: (id) => api.delete(`/documents/${id}`),
  share: (id, sharedWithUserIds) => api.post(`/documents/${id}/share`, { shared_with_user_ids: sharedWithUserIds }),
  fetchFileBlob: (id) => api.get(`/documents/${id}/file`, { responseType: 'blob' }),
  openFile: async (id, page = null, filename = '') => {
    const pageNum = page && Number(page) > 0 ? Math.floor(Number(page)) : 0;
    // Open window synchronously during click gesture so browser popup blockers do not block it
    const viewerTab = window.open('', '_blank');
    if (viewerTab && !viewerTab.closed) {
      try {
        viewerTab.document.open();
        viewerTab.document.write(
          `<!doctype html><html><head><title>Loading PDF...</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;height:100vh;font-size:14px;">Loading source PDF${pageNum > 0 ? ` (Page ${pageNum})` : ''}...</body></html>`
        );
        viewerTab.document.close();
      } catch {
        // ignore cross-context write issues
      }
    }

    try {
      const res = await api.get(`/documents/${id}/file`, { responseType: 'blob' });
      const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: 'application/pdf' });
      if (!blob || blob.size === 0) {
        throw new Error('The stored PDF file is empty.');
      }
      const disp = res.headers?.['content-disposition'] || '';
      const nameMatch = disp.match(/filename="?([^"]+)"?/i);
      const safeName = (filename || nameMatch?.[1] || `Document_${id}.pdf`).replace(/[<>&"']/g, '');
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      const target = pageNum > 0 ? `${url}#page=${pageNum}` : url;

      if (viewerTab && !viewerTab.closed) {
        const titlePage = pageNum > 0 ? ` (Page ${pageNum})` : '';
        viewerTab.document.open();
        viewerTab.document.write(
          `<!doctype html><html><head><meta charset="utf-8"><title>${safeName}${titlePage}</title></head>` +
          `<body style="margin:0;display:flex;flex-direction:column;height:100vh;background:#0f172a;font-family:system-ui,sans-serif;">` +
          `<div style="padding:8px 14px;background:#0f172a;color:#f8fafc;font-size:12px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #334155;">` +
          `<span style="font-weight:700;">${safeName}${titlePage}</span>` +
          `<a href="${url}" download="${safeName}" style="color:#93c5fd;font-weight:700;text-decoration:none;">Download PDF</a>` +
          `</div>` +
          `<iframe src="${target}" style="flex:1;width:100%;border:0;background:#f1f5f9;"></iframe>` +
          `</body></html>`
        );
        viewerTab.document.close();
        viewerTab.opener = null;
        viewerTab.addEventListener('beforeunload', () => window.URL.revokeObjectURL(url), { once: true });
        return;
      }

      // Fallback when browser popup blocker prevents opening a new tab
      window.dispatchEvent(new CustomEvent('campusinsight:open-pdf', {
        detail: { url, target, blob, filename: safeName, page: pageNum }
      }));
    } catch (err) {
      if (viewerTab && !viewerTab.closed) {
        viewerTab.close();
      }
      const detail = await extractBlobErrorMessage(err, 'Unable to open PDF document.');
      throw new Error(detail);
    }
  },
  searchRag: (query, subCriterion = 'All', docId = null) => api.post('/documents/rag-query', { query, sub_criterion: subCriterion, doc_id: docId }),
  ragQuery: (query, subCriterion = 'All', docId = null) => api.post('/documents/rag-query', { query, sub_criterion: subCriterion, doc_id: docId }),
};

export const notificationAPI = {
  getNotifications: (params) => api.get('/notifications', { params }),
  markAllRead: () => api.post('/notifications/mark-read'),
};

export const inboxAPI = {
  getInbox: () => api.get('/inbox'),
  markRead: (id) => api.patch(`/inbox/${id}/read`),
  sendMessage: (payload) => api.post('/inbox/send', payload),
};

export const searchAPI = {
  globalSearch: (q) => api.get(`/search/global?q=${encodeURIComponent(q)}`),
};

export const adminAPI = {
  getConfig: () => api.get('/admin/config'),
  updateConfig: (config) => api.patch('/admin/config', config),
  reindexRag: () => api.post('/admin/reindex-rag'),
  clearCache: () => api.post('/admin/clear-cache'),
  certify100Percent: () => api.post('/admin/certify-100-percent'),
  getPendingValidations: () => api.get('/admin/pending-validations'),
  remindValidation: (payload) => api.post('/admin/remind-validation', payload),
};

export const complianceAPI = {
  certify100Percent: () => api.post('/admin/certify-100-percent'),
};

export const criterionAPI = {
  getAnalyses: () => api.get('/criterion/analyses'),
  getSubDetail: (code) => api.get(`/criterion/sub-criterion/${code}`),
  getGaps: (subCriterion = 'All') => api.get(`/criterion/gaps?sub_criterion=${subCriterion}`),
  updateGapStatus: (gapId, status) => api.patch(`/criterion/gaps/${gapId}/status`, { status }),
  getRecommendations: (subCriterion = 'All') => api.get(`/criterion/recommendations?sub_criterion=${subCriterion}`),
  getConflicts: (subCriterion = 'All', status = 'Open') => api.get(`/criterion/conflicts?sub_criterion=${subCriterion}&status=${status}`),
  getEvidence: (subCriterion = 'All') => api.get(`/metrics/matrix?sub_criterion=${subCriterion}`),
  getEvidenceMatrix: (subCriterion = 'All') => api.get(`/metrics/matrix?sub_criterion=${subCriterion}`),
  reanalyze: () => api.post('/criterion/reanalyze'),
};

export const analyticsAPI = {
  getOverview: (docId = null) => api.get(docId && docId !== 'all' && docId !== 'All' ? `/analytics/overview?document_id=${docId}` : '/analytics/overview'),
  getPriorityActions: () => api.get('/analytics/priority-actions'),
  getFixFirst: () => api.get('/analytics/fix-first'),
  getTrustCenter: () => api.get('/analytics/trust-center'),
  getDataLineage: (metricId) => api.get(`/analytics/data-lineage/${metricId}`),
  getShapExplanation: (subCriterion, docId = null) =>
    api.get(docId && docId !== 'all' && docId !== 'All'
      ? `/analytics/shap-explanation/${subCriterion}?document_id=${docId}`
      : `/analytics/shap-explanation/${subCriterion}`),
  getAllShapExplanations: (docId = null) =>
    api.get(docId && docId !== 'all' && docId !== 'All'
      ? `/analytics/shap-explanation/all?document_id=${docId}`
      : '/analytics/shap-explanation/all'),
  getAuditTrail: () => api.get('/analytics/audit-trail'),
  getQualityGate: (docId = null) =>
    api.get(docId && docId !== 'all' && docId !== 'All'
      ? `/criterion/quality-gate?document_id=${docId}`
      : '/criterion/quality-gate'),
};

export const metricsAPI = {
  getEvidenceMatrix: (subCriterion = 'All') => api.get(`/metrics/matrix?sub_criterion=${subCriterion}`),
  getMetricDetail: (metricId) => api.get(`/metrics/${metricId}`),
  findMissingEvidence: () => api.post('/metrics/missing-evidence'),
  overrideMetricStatus: (metricId, newStatus, overrideReason) => 
    api.post(`/metrics/${metricId}/override`, { new_status: newStatus, override_reason: overrideReason }),
};

export const reportAPI = {
  getData: (documentId = null, institutionName = '', criterionScope = 'ALL') => {
    let url = `/reports/data`;
    const params = [];
    if (documentId) params.push(`document_id=${documentId}`);
    if (institutionName) params.push(`institution=${encodeURIComponent(institutionName)}`);
    if (criterionScope) params.push(`criterion_scope=${criterionScope}`);
    if (params.length > 0) url += `?${params.join('&')}`;
    return api.get(url);
  },
  downloadPdf: (institutionName, documentId = null, criterionScope = 'ALL') => {
    let url = `/reports/download-pdf?institution=${encodeURIComponent(institutionName)}`;
    if (documentId) {
      url += `&document_id=${documentId}`;
    }
    if (criterionScope) {
      url += `&criterion_scope=${criterionScope}`;
    }
    return api.get(url, {
      responseType: 'blob'
    });
  },
  downloadCsv: (institutionName, documentId = null, criterionScope = 'ALL') => {
    let url = `/reports/download-csv?institution=${encodeURIComponent(institutionName)}`;
    if (documentId) {
      url += `&document_id=${documentId}`;
    }
    if (criterionScope) {
      url += `&criterion_scope=${criterionScope}`;
    }
    return api.get(url, {
      responseType: 'blob'
    });
  }
};

export const reportsAPI = reportAPI;


export default api;
