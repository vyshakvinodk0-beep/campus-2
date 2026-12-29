import React, { useState, useEffect } from 'react';
import { authAPI, adminAPI, documentAPI } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { validateEmailFormat } from '../utils/validation';
import {
  Users, UserPlus, Shield, ShieldCheck, Mail, Building2,
  CheckCircle2, XCircle, Clock, UserCheck, AlertCircle, Plus, X,
  Bell, Send, FileText, ExternalLink, RefreshCw, Layers, Check, Sparkles, Trash2
} from 'lucide-react';

const UserManagementPage = () => {
  const { user: currentUser } = useAuth();
  const [activeTab, setActiveTab] = useState('oversight'); // 'oversight' | 'users'

  // Users state
  const [users, setUsers] = useState([]);
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [formData, setFormData] = useState({
    full_name: '',
    email: '',
    role: 'Faculty',
    department: 'Computer Science & Engineering',
    password: ''
  });
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState(null);
  const [userToRemove, setUserToRemove] = useState(null);
  const [removeLoading, setRemoveLoading] = useState(false);
  const [removeError, setRemoveError] = useState(null);
  const [userActionBanner, setUserActionBanner] = useState(null);

  // Validation Oversight state
  const [pendingDocs, setPendingDocs] = useState([]);
  const [loadingPending, setLoadingPending] = useState(true);
  const [remindingIds, setRemindingIds] = useState({});
  const [remindSuccessBanner, setRemindSuccessBanner] = useState(null);
  const [customNoteModal, setCustomNoteModal] = useState(null); // doc item or null
  const [customNoteText, setCustomNoteText] = useState('');

  const fetchUsers = async () => {
    setLoadingUsers(true);
    try {
      const res = await authAPI.getUsers();
      setUsers(res.data || []);
    } catch (err) {
      console.error('Failed to load users:', err);
    } finally {
      setLoadingUsers(false);
    }
  };

  const fetchPendingValidations = async () => {
    setLoadingPending(true);
    try {
      const res = await adminAPI.getPendingValidations();
      setPendingDocs(res.data || []);
    } catch (err) {
      console.error('Failed to load pending validations:', err);
    } finally {
      setLoadingPending(false);
    }
  };

  useEffect(() => {
    fetchUsers();
    fetchPendingValidations();
  }, []);

  const handleRoleChange = async (userId, newRole) => {
    try {
      await authAPI.updateUserRole(userId, newRole);
      setUsers(prev => prev.map(u => u.id === userId ? { ...u, role: newRole } : u));
    } catch (err) {
      alert(err.response?.data?.detail || 'Failed to update user role');
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    setModalError(null);
    const emailCheck = validateEmailFormat(formData.email);
    if (!emailCheck.valid) {
      setModalError(emailCheck.error);
      return;
    }
    if (!formData.password || formData.password.length < 8) {
      setModalError('Temporary password must be at least 8 characters long.');
      return;
    }
    setModalLoading(true);
    try {
      await authAPI.createUser({ ...formData, email: emailCheck.normalized });
      setShowCreateModal(false);
      setFormData({
        full_name: '',
        email: '',
        role: 'Faculty',
        department: 'Computer Science & Engineering',
        password: ''
      });
      fetchUsers();
    } catch (err) {
      setModalError(err.response?.data?.detail || 'Failed to create user');
    } finally {
      setModalLoading(false);
    }
  };

  const handleConfirmRemoveUser = async () => {
    if (!userToRemove) return;
    setRemoveError(null);
    setRemoveLoading(true);
    try {
      const res = await authAPI.deleteUser(userToRemove.id);
      setUsers(prev => prev.filter(u => u.id !== userToRemove.id));
      setUserActionBanner(res.data?.message || `Removed ${userToRemove.email} from CampusInsight AI.`);
      setUserToRemove(null);
      setTimeout(() => setUserActionBanner(null), 5000);
    } catch (err) {
      setRemoveError(err.response?.data?.detail || 'Failed to remove user.');
    } finally {
      setRemoveLoading(false);
    }
  };

  const handleQuickRemind = async (docItem, customNote = '') => {
    const docId = docItem.id;
    const targetRole = docItem.target_role || (docItem.validation_status.includes('Principal') ? 'Principal' : 'HOD');
    const deptName = docItem.department || 'Computer Science & Engineering';

    try {
      setRemindingIds(prev => ({ ...prev, [docId]: 'loading' }));
      const res = await adminAPI.remindValidation({
        document_id: docId,
        target_role: targetRole,
        department: deptName,
        note: customNote || undefined
      });

      setRemindingIds(prev => ({ ...prev, [docId]: 'done' }));
      setRemindSuccessBanner(res.data?.message || `Urgent reminder dispatched to ${targetRole} (${deptName})!`);
      if (customNoteModal) {
        setCustomNoteModal(null);
        setCustomNoteText('');
      }

      // Auto clear banner after 6s
      setTimeout(() => {
        setRemindSuccessBanner(null);
      }, 6000);
    } catch (err) {
      console.error('Failed to dispatch reminder:', err);
      alert(err.response?.data?.detail || 'Failed to send reminder.');
      setRemindingIds(prev => ({ ...prev, [docId]: 'error' }));
    }
  };

  const handleRemindAll = async () => {
    if (pendingDocs.length === 0) return;
    try {
      for (const d of pendingDocs) {
        setRemindingIds(prev => ({ ...prev, [d.id]: 'loading' }));
        await adminAPI.remindValidation({
          document_id: d.id,
          target_role: d.target_role,
          department: d.department || 'Computer Science & Engineering'
        });
        setRemindingIds(prev => ({ ...prev, [d.id]: 'done' }));
      }
      setRemindSuccessBanner(`Batch reminders dispatched to all ${pendingDocs.length} reviewers across HOD & Principal queues!`);
      setTimeout(() => setRemindSuccessBanner(null), 6000);
    } catch (err) {
      console.error('Error during batch remind:', err);
    }
  };

  const roles = ['Administrator', 'Principal', 'HOD', 'Faculty'];

  const getRoleBadge = (role) => {
    switch (role) {
      case 'Administrator':
        return 'bg-purple-100 text-purple-800 border-purple-200';
      case 'Principal':
        return 'bg-amber-100 text-amber-800 border-amber-200';
      case 'HOD':
        return 'bg-blue-100 text-blue-800 border-blue-200';
      default:
        return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    }
  };

  if (currentUser?.role !== 'Administrator') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] p-4 text-center space-y-4 font-sans">
        <div className="w-16 h-16 rounded-3xl bg-purple-50 border border-purple-200 flex items-center justify-center text-purple-700 shadow-sm">
          <Shield className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-black text-slate-900">Administrator Access Required</h2>
        <p className="text-xs text-slate-600 max-w-md">
          Governance Oversight & Role-Based Access Control (RBAC) is restricted to Institutional System Administrators.
          You are currently signed in as <b>{currentUser?.full_name}</b> (<span className="text-blue-700 font-bold">{currentUser?.role}</span>).
        </p>
        <p className="text-[11px] text-slate-500">
          Tip: You can switch to the <b>Administrator</b> persona using the top navigation profile menu.
        </p>
        <button
          onClick={() => window.location.href = '/'}
          className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md transition-colors cursor-pointer"
        >
          Return to Overview Dashboard
        </button>
      </div>
    );
  }

  const hodPendingCount = pendingDocs.filter(d => d.target_role === 'HOD').length;
  const principalPendingCount = pendingDocs.filter(d => d.target_role === 'Principal').length;

  return (
    <div className="space-y-6 pb-12 font-sans">

      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-purple-100 text-purple-800 border border-purple-200">
              Admin Governance Center
            </span>
            <span className="text-xs text-slate-500 font-medium">Institutional Command & Oversight</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight">System Administration & Oversight</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Monitor accreditation validation velocity, dispatch review reminders to department heads, and govern user permissions.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {activeTab === 'oversight' ? (
            <button
              onClick={handleRemindAll}
              disabled={pendingDocs.length === 0}
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-purple-500/20 transition-all cursor-pointer disabled:opacity-50"
            >
              <Bell className="w-4 h-4" />
              <span>Remind All Reviewers ({pendingDocs.length})</span>
            </button>
          ) : (
            <button
              onClick={() => setShowCreateModal(true)}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-blue-500/20 transition-all cursor-pointer"
            >
              <UserPlus className="w-4 h-4" />
              <span>Provision New User</span>
            </button>
          )}

          <button
            onClick={() => { fetchPendingValidations(); fetchUsers(); }}
            className="p-2 rounded-xl bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 shadow-2xs transition-colors cursor-pointer"
            title="Refresh Governance Data"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* SUCCESS NOTIFICATION BANNER */}
      {remindSuccessBanner && (
        <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-center justify-between shadow-xs animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{remindSuccessBanner}</span>
          </div>
          <button onClick={() => setRemindSuccessBanner(null)} className="text-emerald-700 hover:text-emerald-900 p-1">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* TOP NAVIGATION TABS */}
      <div className="flex items-center gap-2 bg-slate-100/80 p-1.5 rounded-2xl border border-slate-200/80 max-w-fit">
        <button
          onClick={() => setActiveTab('oversight')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer ${activeTab === 'oversight'
            ? 'bg-white text-purple-900 shadow-xs border border-slate-200/60'
            : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
        >
          <Bell className="w-4 h-4 text-purple-600" />
          <span>Validation Oversight & Reminders</span>
          {pendingDocs.length > 0 && (
            <span className="px-2 py-0.2 rounded-full text-[10px] font-black bg-rose-500 text-white animate-pulse">
              {pendingDocs.length} pending
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('users')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer ${activeTab === 'users'
            ? 'bg-white text-blue-900 shadow-xs border border-slate-200/60'
            : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
        >
          <Users className="w-4 h-4 text-blue-600" />
          <span>Institutional Users & RBAC</span>
          <span className="px-2 py-0.2 rounded-full text-[10px] font-bold bg-slate-200 text-slate-700">
            {users.length}
          </span>
        </button>
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: VALIDATION OVERSIGHT & REMINDERS                                   */}
      {/* ========================================================================= */}
      {activeTab === 'oversight' && (
        <div className="space-y-6 animate-in fade-in duration-150">

          {/* Executive KPI Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <div className="p-4 rounded-3xl bg-blue-50/80 border border-blue-200/80 space-y-1 shadow-2xs">
              <span className="text-[10px] font-extrabold uppercase text-blue-800 tracking-wider flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-blue-600" />
                Pending HOD (CSE) Review
              </span>
              <p className="text-2xl font-black text-blue-950">{hodPendingCount}</p>
              <p className="text-[11px] text-blue-700 font-medium">Stage 1 Departmental Curricular Review</p>
            </div>

            <div className="p-4 rounded-3xl bg-amber-50/80 border border-amber-200/80 space-y-1 shadow-2xs">
              <span className="text-[10px] font-extrabold uppercase text-amber-800 tracking-wider flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-amber-600" />
                Pending Principal Seal
              </span>
              <p className="text-2xl font-black text-amber-950">{principalPendingCount}</p>
              <p className="text-[11px] text-amber-700 font-medium">Stage 2 Final Institutional Certification</p>
            </div>

            <div className="p-4 rounded-3xl bg-emerald-50/80 border border-emerald-200/80 space-y-1 shadow-2xs">
              <span className="text-[10px] font-extrabold uppercase text-emerald-800 tracking-wider flex items-center gap-1.5">
                <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                Workflow Velocity
              </span>
              <p className="text-2xl font-black text-emerald-950">&lt; 24 hrs</p>
              <p className="text-[11px] text-emerald-700 font-medium">Target Turnaround Before DVV</p>
            </div>

            <div className="p-4 rounded-3xl bg-purple-50/80 border border-purple-200/80 space-y-1 shadow-2xs">
              <span className="text-[10px] font-extrabold uppercase text-purple-800 tracking-wider flex items-center gap-1.5">
                <ShieldCheck className="w-3 h-3 text-purple-600" />
                Governance Role
              </span>
              <p className="text-base font-black text-purple-950 mt-1">Audit Supervisory</p>
              <p className="text-[11px] text-purple-700 font-medium">Admin Nudges Reviewers Promptly</p>
            </div>
          </div>

          {/* Pending Reviewers Queue */}
          <div className="bg-white rounded-3xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-black text-slate-900 flex items-center gap-2">
                  <Clock className="w-4 h-4 text-purple-600" />
                  <span>Evidence Documents Awaiting Department / Executive Validation</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Notice: Physical academic approval is handled by HOD (CSE) and Principal. Use the action buttons below to notify them if a validation is delayed.
                </p>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-500 font-bold">
                  Queue Total: <strong className="text-purple-700 font-black">{pendingDocs.length} items</strong>
                </span>
              </div>
            </div>

            {loadingPending ? (
              <div className="p-12 text-center text-xs text-slate-500">
                Loading validation oversight queue...
              </div>
            ) : pendingDocs.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 mx-auto flex items-center justify-center">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <h4 className="text-sm font-extrabold text-slate-900">Zero Validation Backlog!</h4>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  All uploaded evidence documents have completed departmental HOD review and received the Principal institutional accreditation seal.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
                      <th className="py-3 px-4">Document & Scope</th>
                      <th className="py-3 px-4">Pending Stage</th>
                      <th className="py-3 px-4">Responsible Reviewer</th>
                      <th className="py-3 px-4">Source Provenance</th>
                      <th className="py-3 px-4 text-right">Admin Governance Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pendingDocs.map(doc => {
                      const isReminding = remindingIds[doc.id] === 'loading';
                      const isReminded = remindingIds[doc.id] === 'done';
                      const isHod = doc.target_role === 'HOD';

                      return (
                        <tr key={doc.id} className="hover:bg-slate-50/80 transition-colors">

                          {/* Document Title & Sub-Criterion */}
                          <td className="py-4 px-4">
                            <div className="flex items-start gap-2.5">
                              <div className="p-2 rounded-xl bg-purple-50 text-purple-700 border border-purple-200 mt-0.5">
                                <FileText className="w-4 h-4" />
                              </div>
                              <div>
                                <span className="font-extrabold text-slate-900 text-xs block">
                                  {doc.original_name || doc.filename}
                                </span>
                                <div className="flex items-center gap-1.5 mt-1">
                                  <span className="px-2 py-0.2 rounded-md font-bold text-[10px] bg-blue-100 text-blue-800 border border-blue-200">
                                    Sub-{doc.sub_criterion}
                                  </span>
                                  <span className="text-[10px] text-slate-400">
                                    {doc.page_count} Pages • Quality {doc.ocr_quality_score}%
                                  </span>
                                </div>
                              </div>
                            </div>
                          </td>

                          {/* Current Pending Stage */}
                          <td className="py-4 px-4">
                            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border ${isHod
                              ? 'bg-blue-50 text-blue-800 border-blue-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                              }`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${isHod ? 'bg-blue-600' : 'bg-amber-600'}`} />
                              {doc.validation_status}
                            </span>
                          </td>

                          {/* Responsible Department & Approver */}
                          <td className="py-4 px-4">
                            <div>
                              <p className="font-bold text-slate-900">
                                {isHod ? 'HOD (Stage 1 Reviewer)' : 'Principal (Executive Seal)'}
                              </p>
                              <p className="text-[11px] text-slate-500 font-medium">
                                Dept: {doc.department || 'Computer Science & Engineering'}
                              </p>
                            </div>
                          </td>

                          {/* View Source PDF (authenticated blob fetch) */}
                          <td className="py-4 px-4">
                            <button
                              type="button"
                              onClick={() => documentAPI.openFile(doc.id, 1, doc.original_name || doc.filename || '').catch(err => alert(err?.message || 'Unable to open PDF document.'))}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] transition-colors cursor-pointer"
                              title="Open original uploaded file in PDF viewer"
                            >
                              <span>View PDF</span>
                              <ExternalLink className="w-3 h-3 text-slate-500" />
                            </button>
                          </td>

                          {/* Reminder Buttons */}
                          <td className="py-4 px-4 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                onClick={() => handleQuickRemind(doc)}
                                disabled={isReminding || isReminded}
                                className={`px-3 py-1.5 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-xs cursor-pointer ${isReminded
                                  ? 'bg-emerald-600 text-white cursor-default'
                                  : isHod
                                    ? 'bg-blue-600 hover:bg-blue-700 text-white'
                                    : 'bg-amber-600 hover:bg-amber-700 text-white'
                                  }`}
                                title={`Send instant notification to ${isHod ? 'HOD (CSE)' : 'Principal'}`}
                              >
                                {isReminding ? (
                                  <span className="animate-pulse">Sending...</span>
                                ) : isReminded ? (
                                  <>
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Reminded!</span>
                                  </>
                                ) : (
                                  <>
                                    <Bell className="w-3.5 h-3.5" />
                                    <span>{isHod ? 'Remind HOD (CSE)' : 'Remind Principal'}</span>
                                  </>
                                )}
                              </button>

                              <button
                                onClick={() => {
                                  setCustomNoteModal(doc);
                                  setCustomNoteText(`Dear ${isHod ? 'HOD (CSE)' : 'Principal'},\n\nPlease note that "${doc.original_name || doc.filename}" is pending your validation for Criterion ${doc.sub_criterion}. Please review and approve at your earliest convenience.`);
                                }}
                                className="p-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 border border-slate-200 transition-colors cursor-pointer"
                                title="Send reminder with custom message"
                              >
                                <Send className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>

                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: USER DIRECTORY & RBAC                                              */}
      {/* ========================================================================= */}
      {activeTab === 'users' && (
        <div className="space-y-6 animate-in fade-in duration-150">

          <div className="bg-white rounded-3xl border border-slate-200 shadow-xs overflow-hidden">
            {userActionBanner && (
              <div className="mx-5 mt-4 p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{userActionBanner}</span>
                </div>
                <button onClick={() => setUserActionBanner(null)} className="text-emerald-700 hover:text-emerald-900 p-0.5">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-base font-black text-slate-900 flex items-center gap-2">
                  <Users className="w-4 h-4 text-blue-600" />
                  <span>Institutional User Directory & Role-Based Access Control</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Assign statutory institutional roles: Administrator, Principal, Head of Department (HOD), and Faculty.
                </p>
              </div>
              <span className="text-xs font-bold text-slate-500">
                Total Users: <strong className="text-blue-700 font-black">{users.length}</strong>
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
                    <th className="py-3 px-4">User</th>
                    <th className="py-3 px-4">Department</th>
                    <th className="py-3 px-4">Role & Permissions</th>
                    <th className="py-3 px-4">Activity Status</th>
                    <th className="py-3 px-4 text-right">Role Governance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((u) => (
                    <tr key={u.id} className="hover:bg-slate-50/70 transition-colors">

                      {/* User Info */}
                      <td className="py-4 px-4">
                        <div className="flex items-center gap-3">
                          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white font-bold text-xs flex items-center justify-center shadow-xs">
                            {u.full_name?.charAt(0) || 'U'}
                          </div>
                          <div>
                            <p className="font-bold text-slate-900">{u.full_name}</p>
                            <p className="text-[11px] text-slate-500">{u.email}</p>
                          </div>
                        </div>
                      </td>

                      {/* Department */}
                      <td className="py-4 px-4 text-slate-700 font-medium">
                        {u.department}
                      </td>

                      {/* Role Badge */}
                      <td className="py-4 px-4">
                        <span className={`inline-block px-2.5 py-1 rounded-full text-[11px] font-bold border ${getRoleBadge(u.role)}`}>
                          {u.role}
                        </span>
                      </td>

                      {/* Activity Status */}
                      <td className="py-4 px-4">
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <span className="w-2 h-2 rounded-full bg-emerald-500" />
                          <span className="text-slate-700 font-medium">
                            {u.has_logged_in ? `${u.login_count || 1} logins` : 'Active'}
                          </span>
                        </div>
                      </td>

                      {/* Role Change & User Removal Actions */}
                      <td className="py-4 px-4 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <select
                            value={u.role}
                            onChange={(e) => handleRoleChange(u.id, e.target.value)}
                            disabled={currentUser?.role !== 'Administrator'}
                            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-800 focus:outline-none disabled:opacity-50 cursor-pointer"
                          >
                            {roles.map(r => (
                              <option key={r} value={r}>{r}</option>
                            ))}
                          </select>

                          <button
                            type="button"
                            onClick={() => { setRemoveError(null); setUserToRemove(u); }}
                            disabled={currentUser?.role !== 'Administrator' || u.id === currentUser?.id}
                            title={u.id === currentUser?.id ? 'You cannot remove your own active Administrator account' : `Remove ${u.full_name || u.email}`}
                            className="p-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-600 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>

                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* CUSTOM NOTE REMINDER MODAL */}
      {customNoteModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <Bell className="w-5 h-5 text-purple-600" />
                <span>Send Validation Nudge</span>
              </h3>
              <button onClick={() => setCustomNoteModal(null)} className="p-1 text-slate-400 hover:text-slate-600 rounded-lg">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs space-y-2">
              <p className="text-slate-600">
                Document: <strong className="text-slate-900">{customNoteModal.original_name || customNoteModal.filename}</strong>
              </p>
              <p className="text-slate-600">
                Recipient: <span className="font-bold text-purple-700">{customNoteModal.target_role === 'HOD' ? 'HOD (Dept of CSE)' : 'Principal'}</span>
              </p>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Reminder Message / Instructions</label>
                <textarea
                  rows={4}
                  value={customNoteText}
                  onChange={(e) => setCustomNoteText(e.target.value)}
                  className="w-full p-2.5 rounded-xl border border-slate-200 font-medium text-xs focus:outline-none focus:border-purple-600"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCustomNoteModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleQuickRemind(customNoteModal, customNoteText)}
                disabled={remindingIds[customNoteModal.id] === 'loading'}
                className="px-5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs shadow-md cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{remindingIds[customNoteModal.id] === 'loading' ? 'Dispatching...' : 'Dispatch Reminder'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PROVISION USER MODAL */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <UserPlus className="w-5 h-5 text-blue-600" />
                <span>Provision Institutional User</span>
              </h3>
              <button onClick={() => setShowCreateModal(false)} className="p-1 text-slate-400 hover:text-slate-600 rounded-lg">
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleCreateUser} noValidate className="space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  value={formData.full_name}
                  onChange={(e) => setFormData({ ...formData, full_name: e.target.value })}
                  placeholder="Dr. Rajesh Gupta"
                  className="w-full p-2.5 rounded-xl border border-slate-200 font-medium focus:outline-none focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Institutional Email</label>
                <input
                  type="email"
                  required
                  value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  placeholder="rajesh.gupta@institution.edu"
                  className="w-full p-2.5 rounded-xl border border-slate-200 font-medium focus:outline-none focus:border-blue-600"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Role</label>
                  <select
                    value={formData.role}
                    onChange={(e) => setFormData({ ...formData, role: e.target.value })}
                    className="w-full p-2.5 rounded-xl border border-slate-200 font-medium bg-white focus:outline-none"
                  >
                    {roles.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Department</label>
                  <input
                    type="text"
                    value={formData.department}
                    onChange={(e) => setFormData({ ...formData, department: e.target.value })}
                    className="w-full p-2.5 rounded-xl border border-slate-200 font-medium focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Temporary Initial Password</label>
                <input
                  type="password"
                  value={formData.password}
                  onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                  className="w-full p-2.5 rounded-xl border border-slate-200 font-medium focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalLoading}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-md cursor-pointer disabled:opacity-50"
                >
                  {modalLoading ? 'Provisioning...' : 'Create User'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* REMOVE USER CONFIRMATION MODAL */}
      {userToRemove && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <Trash2 className="w-5 h-5 text-rose-600" />
                <span>Remove Institutional User</span>
              </h3>
              <button
                type="button"
                onClick={() => { setUserToRemove(null); setRemoveError(null); }}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {removeError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                <span>{removeError}</span>
              </div>
            )}

            <div className="text-xs text-slate-600 space-y-2">
              <p>
                Are you sure you want to permanently remove <strong className="text-slate-900">{userToRemove.full_name}</strong> ({userToRemove.email})?
              </p>
              <p className="text-[11px] text-slate-500">
                Role: <strong className="text-slate-700">{userToRemove.role}</strong> · Department: <strong className="text-slate-700">{userToRemove.department}</strong>. Their access and active sessions will be revoked immediately.
              </p>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => { setUserToRemove(null); setRemoveError(null); }}
                disabled={removeLoading}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRemoveUser}
                disabled={removeLoading}
                className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs shadow-md cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{removeLoading ? 'Removing...' : 'Remove User'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default UserManagementPage;
