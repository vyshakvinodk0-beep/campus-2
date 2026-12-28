import React, { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { analyticsAPI, authAPI } from '../services/api';
import { SECURITY_QUESTIONS } from '../utils/validation';
import NotificationBell from './NotificationBell';
import {
  Search, ShieldCheck, LogOut, User, Sparkles, Building2,
  ChevronDown, CheckCircle2, Shield, Layers, RotateCcw, AlertTriangle, XCircle,
  KeyRound, Eye, EyeOff, Loader2, AlertCircle, X
} from 'lucide-react';

const Navbar = ({ onOpenSearch }) => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [qualityGateStatus, setQualityGateStatus] = useState({ passed: 0, total: 0, hasWarning: false, hasFail: false });
  const [showSecurityModal, setShowSecurityModal] = useState(false);
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [securityQuestionInput, setSecurityQuestionInput] = useState(user?.security_question || SECURITY_QUESTIONS[0]);
  const [securityAnswerInput, setSecurityAnswerInput] = useState('');
  const [securityLoading, setSecurityLoading] = useState(false);
  const [securityError, setSecurityError] = useState(null);
  const [securitySaved, setSecuritySaved] = useState(false);
  const [hasSecurityQuestion, setHasSecurityQuestion] = useState(Boolean(user?.has_security_question));

  useEffect(() => {
    setHasSecurityQuestion(Boolean(user?.has_security_question));
    setSecurityQuestionInput(user?.security_question || SECURITY_QUESTIONS[0]);
  }, [user?.id, user?.has_security_question, user?.security_question]);

  const openSecurityModal = () => {
    setShowUserMenu(false);
    setCurrentPasswordInput('');
    setShowCurrentPassword(false);
    setSecurityAnswerInput('');
    setSecurityError(null);
    setSecuritySaved(false);
    setShowSecurityModal(true);
  };

  const handleSaveSecurityQuestion = async (e) => {
    e.preventDefault();
    if (!currentPasswordInput) {
      setSecurityError('Please enter your current password.');
      return;
    }
    if (!securityAnswerInput.trim() || securityAnswerInput.trim().length < 2) {
      setSecurityError('Please enter a security answer (at least 2 characters).');
      return;
    }
    setSecurityLoading(true);
    setSecurityError(null);
    try {
      await authAPI.updateSecurityQuestion(currentPasswordInput, securityQuestionInput, securityAnswerInput.trim());
      setHasSecurityQuestion(true);
      setSecuritySaved(true);
      setCurrentPasswordInput('');
      setSecurityAnswerInput('');
    } catch (err) {
      setSecurityError(err.response?.data?.detail || 'Failed to save security question.');
    } finally {
      setSecurityLoading(false);
    }
  };

  useEffect(() => {
    analyticsAPI.getQualityGate()
      .then(res => {
        const checks = res.data?.checks || [];
        const passed = checks.filter(c => (c.status ? c.status === 'PASS' : c.passed === true)).length;
        const hasWarning = checks.some(c => c.status === 'WARNING');
        const hasFail = checks.some(c => (c.status ? c.status === 'FAIL' : c.passed === false));
        setQualityGateStatus({ passed, total: checks.length, hasWarning, hasFail });
      })
      .catch(() => { });
  }, [user?.id]);

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const getRoleBadgeColor = (role) => {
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

  return (
    <header className="sticky top-0 z-40 bg-white border-b border-slate-200/80 backdrop-blur-md shadow-xs">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
        {/* Left: Brand / Title */}
        <div className="flex items-center gap-4">
          <Link to="/" className="flex items-center gap-3 group">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-blue-600 to-sky-400 p-0.5 shadow-md shadow-blue-500/20 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
              <div className="w-full h-full bg-white rounded-[14px] flex items-center justify-center">
                <svg className="w-6 h-6" viewBox="0 0 48 48" fill="none">
                  <path d="M24 10L6 19L24 28L42 19L24 10Z" fill="#1D4ED8" />
                  <path d="M12 22.5V31.5C12 35 17.5 38 24 38C30.5 38 36 35 36 31.5V22.5" stroke="#2563EB" strokeWidth="2.5" strokeLinecap="round" />
                  <circle cx="24" cy="24" r="3" fill="#38BDF8" />
                </svg>
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-black text-slate-900 tracking-tight leading-none">
                  CampusInsight AI
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                  Criterion 1
                </span>
              </div>
              <span className="text-[11px] font-semibold text-slate-500 block leading-tight mt-0.5">
                NAAC Curricular Aspects Intelligence
              </span>
            </div>
          </Link>
        </div>

        {/* Center: Search Bar Trigger */}
        <div className="flex-1 max-w-md hidden md:block">
          <button
            type="button"
            onClick={onOpenSearch}
            className="w-full px-3.5 py-2 rounded-xl bg-slate-50 hover:bg-slate-100/80 border border-slate-200 text-slate-400 hover:text-slate-600 text-xs font-medium flex items-center justify-between transition-colors shadow-2xs cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <Search className="w-4 h-4 text-slate-400" />
              <span>Search evidence, metrics, documents, RAG query...</span>
            </div>
            <kbd className="px-1.5 py-0.5 text-[10px] font-mono bg-white border border-slate-200 rounded text-slate-500 shadow-2xs">
              Ctrl+K
            </kbd>
          </button>
        </div>

        {/* Right: Simulation Banner, Quality Gate Pill, Notifications & User Info */}
        <div className="flex items-center gap-2.5 sm:gap-3">

          {/* Search Trigger for Mobile */}
          <button
            onClick={onOpenSearch}
            className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 md:hidden border border-slate-200"
            title="Search"
          >
            <Search className="w-4 h-4" />
          </button>

          {/* Quality Gate Status Badge */}
          <Link
            to="/trust-center"
            className={`hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[11px] font-bold transition-colors shadow-2xs ${qualityGateStatus.total === 0
              ? 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
              : qualityGateStatus.hasFail
                ? 'bg-rose-50 border-rose-200 text-rose-800 hover:bg-rose-100'
                : (qualityGateStatus.hasWarning
                  ? 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
                  : 'bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100')
              }`}
            title={qualityGateStatus.total === 0 ? 'Upload a PDF document to run the 12-point Quality Gate' : `AI Quality Gate: ${qualityGateStatus.passed}/${qualityGateStatus.total} Checks Passed`}
          >
            {qualityGateStatus.total === 0 ? (
              <Shield className="w-3.5 h-3.5 text-slate-400" />
            ) : qualityGateStatus.hasFail ? (
              <XCircle className="w-3.5 h-3.5 text-rose-600" />
            ) : qualityGateStatus.hasWarning ? (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            )}
            <span>{qualityGateStatus.total === 0 ? 'No Doc Analyzed' : `${qualityGateStatus.passed}/${qualityGateStatus.total} Quality Gate`}</span>
          </Link>

          {/* Notification Bell */}
          <NotificationBell />

          {/* User Profile / Menu */}
          <div className="relative">
            <button
              onClick={() => setShowUserMenu(!showUserMenu)}
              className="flex items-center gap-2.5 p-1.5 pr-2.5 rounded-2xl border transition-all cursor-pointer hover:bg-slate-100 border-transparent hover:border-slate-200"
            >
              <div className={`w-8 h-8 rounded-xl font-bold text-xs flex items-center justify-center shadow-xs text-white ${user?.role === 'Administrator' ? 'bg-gradient-to-tr from-purple-600 to-indigo-600' :
                user?.role === 'Principal' ? 'bg-gradient-to-tr from-amber-600 to-orange-600' :
                  user?.role === 'HOD' ? 'bg-gradient-to-tr from-blue-600 to-sky-600' :
                    'bg-gradient-to-tr from-emerald-600 to-teal-600'
                }`}>
                {user?.full_name?.charAt(0) || 'U'}
              </div>
              <div className="text-left hidden lg:block">
                <div className="text-xs font-bold text-slate-900 leading-tight flex items-center gap-1">
                  <span>{user?.full_name || 'Faculty Member'}</span>
                </div>
                <span className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-bold border ${getRoleBadgeColor(user?.role)}`}>
                  {user?.role || 'Faculty'}
                </span>
              </div>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 hidden lg:block" />
            </button>

            {showUserMenu && (
              <div className="absolute right-0 mt-2 w-72 bg-white rounded-3xl border border-slate-200 shadow-2xl p-2.5 z-50 animate-in fade-in zoom-in-95 duration-150">
                {/* User Profile Info Card */}
                <div className="px-3 py-2.5 bg-slate-50/80 rounded-2xl border border-slate-100">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-extrabold text-slate-900 truncate">{user?.full_name}</p>
                    <span className={`px-2 py-0.5 rounded-full text-[9px] font-extrabold border ${getRoleBadgeColor(user?.role)}`}>
                      {user?.role}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 truncate mt-0.5">{user?.email}</p>
                  <p className="text-[10px] text-slate-400 font-medium mt-1">
                    Department: <strong className="text-slate-700">{user?.department || 'CSE'}</strong>
                  </p>
                </div>

                {/* Institutional Security & Session Badge */}
                <div className="my-2 p-2.5 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between text-[11px] font-bold text-slate-700">
                    <span className="flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Security & Session</span>
                    </span>
                    <span className="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                      Verified
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-600 font-medium">
                    Institutional Role: <strong className="text-slate-900">{user?.role || 'Authenticated Staff'}</strong>
                  </div>
                  <div className="text-[10px] text-slate-400">
                    Role-Based Access Control (RBAC) Enforced
                  </div>
                </div>

                <div className="py-1 space-y-0.5">
                  <Link
                    to="/trust-center"
                    onClick={() => setShowUserMenu(false)}
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:text-slate-900"
                  >
                    <Shield className="w-4 h-4 text-blue-600" />
                    <span>Trust & Quality Gate</span>
                  </Link>

                  <button
                    type="button"
                    onClick={openSecurityModal}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <KeyRound className="w-4 h-4 text-emerald-600" />
                      <span>Security Question</span>
                    </span>
                    <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold border ${hasSecurityQuestion
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-amber-50 text-amber-700 border-amber-200'
                      }`}>
                      {hasSecurityQuestion ? 'Active' : 'Not Set'}
                    </span>
                  </button>

                  {user?.role === 'Administrator' && (
                    <Link
                      to="/manage-users"
                      onClick={() => setShowUserMenu(false)}
                      className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:text-slate-900"
                    >
                      <User className="w-4 h-4 text-purple-600" />
                      <span>Manage Users</span>
                    </Link>
                  )}
                </div>

                <div className="pt-1.5 border-t border-slate-100">
                  <button
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {showSecurityModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-3xl border border-slate-200 shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-emerald-600" />
                <h3 className="text-sm font-black text-slate-900">Password Recovery Question</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowSecurityModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {securitySaved ? (
              <div className="space-y-3 text-xs">
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-center gap-2 font-medium">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  <span>Security question saved. You can now use it anytime under <b>Forgot password?</b></span>
                </div>
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => setShowSecurityModal(false)}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSaveSecurityQuestion} className="space-y-3.5 text-xs">
                <p className="text-slate-600 leading-relaxed">
                  {hasSecurityQuestion
                    ? 'Update the question and answer used to reset your password without email.'
                    : 'Set a security question and answer so you can reset your password anytime without email.'}
                </p>

                {securityError && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-medium flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{securityError}</span>
                  </div>
                )}

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Current Password</label>
                  <div className="relative">
                    <input
                      type={showCurrentPassword ? 'text' : 'password'}
                      required
                      value={currentPasswordInput}
                      onChange={(e) => setCurrentPasswordInput(e.target.value)}
                      placeholder="Enter your current password"
                      className="w-full p-2.5 pr-10 rounded-xl border border-slate-300 font-medium text-slate-900 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowCurrentPassword(!showCurrentPassword)}
                      className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                    >
                      {showCurrentPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Security Question</label>
                  <select
                    value={securityQuestionInput}
                    onChange={(e) => setSecurityQuestionInput(e.target.value)}
                    className="w-full p-2.5 rounded-xl border border-slate-300 font-medium text-slate-900 bg-white focus:outline-none focus:border-blue-500"
                  >
                    {SECURITY_QUESTIONS.map((q) => (
                      <option key={q} value={q}>{q}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Security Answer</label>
                  <input
                    type="text"
                    required
                    autoComplete="off"
                    value={securityAnswerInput}
                    onChange={(e) => setSecurityAnswerInput(e.target.value)}
                    placeholder="Enter your answer"
                    className="w-full p-2.5 rounded-xl border border-slate-300 font-medium text-slate-900 focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowSecurityModal(false)}
                    className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={securityLoading}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {securityLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
                    <span>Save Question</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </header>
  );
};

export default Navbar;
