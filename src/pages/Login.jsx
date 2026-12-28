import React, { useState, useEffect } from 'react';
import { useNavigate, Link, Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { authAPI } from '../services/api';
import { validateEmailFormat, SECURITY_QUESTIONS, getPasswordStrength } from '../utils/validation';
import {
  ShieldCheck, Mail, Lock, AlertCircle, Loader2, KeyRound,
  Send, Eye, EyeOff, ArrowRight, FileText, BarChart3, Users,
  CheckCircle2, Shield, X, Clock, Info
} from 'lucide-react';

const BrandMark = ({ size = 'lg' }) => (
  <div
    className={`${
      size === 'lg' ? 'w-12 h-12 rounded-2xl' : 'w-10 h-10 rounded-xl'
    } bg-gradient-to-tr from-blue-600 to-sky-400 p-0.5 shadow-md shadow-blue-500/20 flex items-center justify-center shrink-0`}
  >
    <div className="w-full h-full bg-white rounded-[inherit] flex items-center justify-center">
      <svg className={size === 'lg' ? 'w-7 h-7' : 'w-6 h-6'} viewBox="0 0 48 48" fill="none">
        <path d="M24 10L6 19L24 28L42 19L24 10Z" fill="#1D4ED8" />
        <path d="M12 22.5V31.5C12 35 17.5 38 24 38C30.5 38 36 35 36 31.5V22.5" stroke="#2563EB" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M40 20.5V29C40 29 39 31 38 31" stroke="#0284C7" strokeWidth="2" strokeLinecap="round" />
        <circle cx="24" cy="24" r="3" fill="#38BDF8" />
      </svg>
    </div>
  </div>
);

const Login = () => {
  const { user, loading: authLoading, login, verifyAndLoginOtp } = useAuth();
  const navigate = useNavigate();

  // Primary Login Form States
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState(null);
  const [successMessage, setSuccessMessage] = useState(null);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);
  const [loading, setLoading] = useState(false);

  // Authentication Method Toggle: 'password' | 'otp'
  const [authMethod, setAuthMethod] = useState('password');
  const [smtpConfigured, setSmtpConfigured] = useState(null);
  const [otpEmail, setOtpEmail] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [otpSentState, setOtpSentState] = useState(false);
  const [otpLoading, setOtpLoading] = useState(false);
  const [otpMessage, setOtpMessage] = useState(null);
  const [otpError, setOtpError] = useState(null);

  // Timers for OTP
  const [expiryTimeLeft, setExpiryTimeLeft] = useState(0);
  const [cooldownTimeLeft, setCooldownTimeLeft] = useState(0);

  // Password Reset Modal States (No-Email Security Question Reset)
  const [isResetModalOpen, setIsResetModalOpen] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetQuestion, setResetQuestion] = useState(SECURITY_QUESTIONS[0]);
  const [resetAnswer, setResetAnswer] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [resetMessage, setResetMessage] = useState(null);
  const [resetIsError, setResetIsError] = useState(false);

  // Check session expiry notice, query param ?reset=1, and SMTP status on mount
  useEffect(() => {
    if (sessionStorage.getItem('session_expired') === '1') {
      setSessionExpiredNotice(true);
      sessionStorage.removeItem('session_expired');
    }

    const params = new URLSearchParams(window.location.search);
    if (params.get('reset') === '1') {
      const prefill = params.get('email') || '';
      setResetEmail(prefill);
      setResetMessage(null);
      setResetIsError(false);
      setIsResetModalOpen(true);
    }

    authAPI.getHealth()
      .then((res) => setSmtpConfigured(Boolean(res.data?.smtp_configured)))
      .catch(() => setSmtpConfigured(null));
  }, []);

  // Close reset modal on Escape key
  useEffect(() => {
    if (!isResetModalOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setIsResetModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isResetModalOpen]);

  useEffect(() => {
    if (expiryTimeLeft <= 0) return;
    const timer = setInterval(() => setExpiryTimeLeft((prev) => prev - 1), 1000);
    return () => clearInterval(timer);
  }, [expiryTimeLeft]);

  useEffect(() => {
    if (cooldownTimeLeft <= 0) return;
    const timer = setInterval(() => setCooldownTimeLeft((prev) => prev - 1), 1000);
    return () => clearInterval(timer);
  }, [cooldownTimeLeft]);

  const formatTimer = (seconds) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#EAF2FC] flex items-center justify-center p-4">
        <div className="text-center space-y-3">
          <Loader2 className="w-9 h-9 text-blue-600 animate-spin mx-auto" />
          <p className="text-xs text-slate-600 font-semibold">Loading CampusInsight AI...</p>
        </div>
      </div>
    );
  }

  if (user) {
    return <Navigate to="/" replace />;
  }

  const switchAuthMethod = (method) => {
    setAuthMethod(method);
    setError(null);
    setOtpError(null);
    setOtpMessage(null);
    setFieldErrors({});
  };

  const handlePasswordKeyEvent = (e) => {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(e.getModifierState('CapsLock'));
    }
  };

  const handlePasswordLogin = async (e) => {
    e.preventDefault();
    const nextFieldErrors = {};
    const emailCheck = validateEmailFormat(email);
    if (!emailCheck.valid) nextFieldErrors.email = emailCheck.error;
    if (!password) nextFieldErrors.password = 'Please enter your password.';

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      setError(nextFieldErrors.email || nextFieldErrors.password);
      return;
    }

    setFieldErrors({});
    setSessionExpiredNotice(false);
    setSuccessMessage(null);
    setLoading(true);
    setError(null);
    try {
      await login(emailCheck.normalized, password, rememberMe);
      navigate('/');
    } catch (err) {
      if (err.response?.status === 401 || err.response?.status === 429) {
        setError(err.response?.data?.detail || 'Invalid email or password.');
      } else if (err.code === 'ERR_NETWORK' || !err.response) {
        setError('Unable to reach the server. Please verify the server is running and try again.');
      } else {
        setError(err.response?.data?.detail || 'Sign in failed. Please check your credentials.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSendStandaloneOtp = async (e) => {
    if (e) e.preventDefault();
    const emailCheck = validateEmailFormat(otpEmail || email);
    if (!emailCheck.valid) {
      setOtpError(emailCheck.error);
      return;
    }
    setOtpLoading(true);
    setOtpError(null);
    setOtpMessage(null);
    try {
      const res = await authAPI.sendOtp(emailCheck.normalized, 'login');
      setOtpSentState(true);
      setExpiryTimeLeft(600);
      setCooldownTimeLeft(30);
      setOtpMessage(res.data?.message || `Verification code sent to ${emailCheck.normalized}.`);
    } catch (err) {
      setOtpError(err.response?.data?.detail || 'Email OTP sign-in is currently unavailable. Please use Password Sign In.');
    } finally {
      setOtpLoading(false);
    }
  };

  const handleVerifyStandaloneOtp = async (e) => {
    e.preventDefault();
    const emailCheck = validateEmailFormat(otpEmail || email);
    if (!emailCheck.valid) {
      setOtpError(emailCheck.error);
      return;
    }
    const cleanOtp = otpInput.trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      setOtpError('Please enter a valid 6-digit verification code.');
      return;
    }
    setOtpLoading(true);
    setOtpError(null);
    setOtpMessage(null);
    try {
      await verifyAndLoginOtp(emailCheck.normalized, cleanOtp, 'login', rememberMe);
      navigate('/');
    } catch (err) {
      setOtpError(err.response?.data?.detail || 'Invalid or expired OTP code.');
    } finally {
      setOtpLoading(false);
    }
  };

  const openResetModal = (prefillEmail = '') => {
    setResetEmail(prefillEmail || email || '');
    setResetQuestion(SECURITY_QUESTIONS[0]);
    setResetAnswer('');
    setNewPassword('');
    setConfirmNewPassword('');
    setShowResetPassword(false);
    setResetMessage(null);
    setResetIsError(false);
    setIsResetModalOpen(true);
  };

  const handleCompleteReset = async (e) => {
    e.preventDefault();
    const emailCheck = validateEmailFormat(resetEmail);
    if (!emailCheck.valid) {
      setResetIsError(true);
      setResetMessage(emailCheck.error);
      return;
    }
    if (!resetAnswer.trim() || resetAnswer.trim().length < 2) {
      setResetIsError(true);
      setResetMessage('Please enter your security answer.');
      return;
    }
    if (newPassword.length < 8) {
      setResetIsError(true);
      setResetMessage('New password must be at least 8 characters long.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setResetIsError(true);
      setResetMessage('New passwords do not match.');
      return;
    }
    setResetLoading(true);
    setResetMessage(null);
    setResetIsError(false);
    try {
      const res = await authAPI.resetPassword(emailCheck.normalized, resetQuestion, resetAnswer.trim(), newPassword);
      setIsResetModalOpen(false);
      setAuthMethod('password');
      setEmail(emailCheck.normalized);
      setPassword('');
      setError(null);
      setFieldErrors({});
      setSuccessMessage(res.data?.message || 'Password updated successfully. Sign in with your new password.');
    } catch (err) {
      setResetIsError(true);
      setResetMessage(err.response?.data?.detail || 'Invalid email, security question, or answer.');
    } finally {
      setResetLoading(false);
    }
  };

  const resetPwStrength = getPasswordStrength(newPassword);
  const resetPasswordsMatch = confirmNewPassword.length > 0 && newPassword === confirmNewPassword;

  return (
    <div className="min-h-screen w-full bg-gradient-to-br from-[#EAF2FC] via-[#F3F8FF] to-[#DFECFC] flex items-center justify-center p-4 sm:p-6 lg:p-8 font-sans">
      <div className="w-full max-w-5xl bg-white/80 backdrop-blur-sm rounded-[2rem] shadow-[0_24px_60px_-20px_rgba(15,23,42,0.18)] border border-white p-3 sm:p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">

        {/* LEFT COLUMN: HERO & VALUE PROPOSITIONS */}
        <div className="lg:col-span-7 bg-gradient-to-br from-[#F8FBFF] to-[#EDF4FE] rounded-[1.5rem] p-6 sm:p-9 flex flex-col justify-between gap-7 border border-blue-100/70">
          <div className="space-y-6">
            {/* Brand */}
            <div className="flex items-center gap-3.5">
              <BrandMark size="lg" />
              <div>
                <h2 className="text-xl sm:text-2xl font-extrabold text-slate-900 tracking-tight leading-none">
                  CampusInsight AI
                </h2>
                <p className="text-xs font-semibold text-blue-600 tracking-wide mt-1">
                  NAAC Accreditation Portal
                </p>
              </div>
            </div>

            {/* Headline */}
            <div className="space-y-2.5">
              <h1 className="text-3xl sm:text-[38px] font-black text-slate-900 tracking-tight leading-[1.12]">
                Intelligent Insights.<br />
                <span className="text-blue-600">Stronger</span> Institutions.
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed max-w-md">
                AI-powered document analysis and evidence verification built for NAAC Criterion 1 accreditation workflows.
              </p>
            </div>

            {/* Feature Cards (clean, no overlapping SVG behind text) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="flex items-start gap-3 p-3.5 rounded-2xl bg-white/90 border border-slate-200/70 shadow-2xs">
                <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-100 flex items-center justify-center text-blue-600 shrink-0">
                  <FileText className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900">AI-Powered Analysis</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Automated evaluation &amp; gap detection
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 p-3.5 rounded-2xl bg-white/90 border border-slate-200/70 shadow-2xs">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-600 shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900">Evidence Integrity</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Verify, trace &amp; cite primary artifacts
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 p-3.5 rounded-2xl bg-white/90 border border-slate-200/70 shadow-2xs">
                <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
                  <BarChart3 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900">Actionable Insights</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Readiness scores &amp; audit-ready reports
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 p-3.5 rounded-2xl bg-white/90 border border-slate-200/70 shadow-2xs">
                <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 flex items-center justify-center text-amber-600 shrink-0">
                  <Users className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900">Role-Based Access</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Faculty, HOD, Principal &amp; IQAC workflows
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Trust Footer Pill */}
          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-blue-100/80">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-slate-600">
              <Shield className="w-4 h-4 text-blue-600" />
              <span>
                Trusted by Institutions. Secured with <strong className="text-slate-900">JWT &amp; RBAC.</strong>
              </span>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: DARK NAVY SIGN-IN CARD */}
        <div className="lg:col-span-5 bg-[#0B1528] rounded-[1.5rem] p-6 sm:p-8 text-white shadow-xl border border-slate-800/90 flex flex-col justify-between gap-5">
          <div className="space-y-5">
            {/* Header */}
            <div className="space-y-1">
              <h2 className="text-2xl font-black text-white tracking-tight">
                Welcome back
              </h2>
              <p className="text-xs text-slate-400">
                Sign in to access your CampusInsight AI workspace
              </p>
            </div>

            {/* Segmented Auth Mode Switcher */}
            <div className="grid grid-cols-2 p-1 rounded-xl bg-[#121E36] border border-slate-700/70">
              <button
                type="button"
                onClick={() => switchAuthMethod('password')}
                className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  authMethod === 'password'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Password</span>
              </button>
              <button
                type="button"
                onClick={() => switchAuthMethod('otp')}
                className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  authMethod === 'otp'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Mail className="w-3.5 h-3.5" />
                <span>Email OTP</span>
              </button>
            </div>

            {/* Status Banners */}
            {sessionExpiredNotice && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-medium flex items-center gap-2">
                <Clock className="w-4 h-4 shrink-0 text-amber-400" />
                <span>Your session expired. Please sign in again.</span>
              </div>
            )}

            {successMessage && (
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-medium flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
                <span>{successMessage}</span>
              </div>
            )}

            {authMethod === 'password' && error && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-medium flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {/* METHOD 1: PASSWORD LOGIN */}
            {authMethod === 'password' && (
              <form onSubmit={handlePasswordLogin} noValidate className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="login-email" className="block text-xs font-semibold text-slate-300">
                    Institutional Email
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-500" />
                    <input
                      id="login-email"
                      type="email"
                      autoFocus
                      autoComplete="email"
                      placeholder="faculty@college.edu.in"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (error) setError(null);
                        if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: null }));
                      }}
                      className={`w-full pl-10 pr-4 py-3 rounded-xl bg-[#121E36] border text-white placeholder:text-slate-500 text-sm font-medium focus:outline-none focus:ring-2 transition-all ${
                        fieldErrors.email
                          ? 'border-rose-500/70 focus:border-rose-500 focus:ring-rose-500/20'
                          : 'border-slate-700/70 focus:border-blue-500 focus:ring-blue-500/25'
                      }`}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label htmlFor="login-password" className="block text-xs font-semibold text-slate-300">
                      Password
                    </label>
                    <button
                      type="button"
                      onClick={() => openResetModal(email)}
                      className="text-xs font-semibold text-blue-400 hover:text-blue-300 transition-colors cursor-pointer"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <Lock className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-500" />
                    <input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder="Enter your password"
                      value={password}
                      onKeyUp={handlePasswordKeyEvent}
                      onKeyDown={handlePasswordKeyEvent}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (error) setError(null);
                        if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: null }));
                      }}
                      className={`w-full pl-10 pr-11 py-3 rounded-xl bg-[#121E36] border text-white placeholder:text-slate-500 text-sm font-medium focus:outline-none focus:ring-2 transition-all ${
                        fieldErrors.password
                          ? 'border-rose-500/70 focus:border-rose-500 focus:ring-rose-500/20'
                          : 'border-slate-700/70 focus:border-blue-500 focus:ring-blue-500/25'
                      }`}
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-3 text-slate-400 hover:text-slate-200 transition-colors p-0.5 cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {capsLockOn && (
                    <p className="text-[11px] font-medium text-amber-400 flex items-center gap-1 pt-0.5">
                      <AlertCircle className="w-3.5 h-3.5" />
                      <span>Caps Lock is on</span>
                    </p>
                  )}
                </div>

                <label className="flex items-center gap-2 cursor-pointer select-none pt-0.5 w-fit">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded text-blue-600 bg-[#121E36] border-slate-600 focus:ring-blue-500 cursor-pointer"
                  />
                  <span className="text-xs text-slate-300">
                    Keep me signed in
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-3.5 px-4 rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 hover:from-blue-500 hover:to-blue-600 active:scale-[0.99] text-white font-bold text-sm shadow-lg shadow-blue-600/25 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Signing in...</span>
                    </>
                  ) : (
                    <>
                      <span>Sign in</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>
            )}

            {/* METHOD 2: EMAIL OTP LOGIN */}
            {authMethod === 'otp' && (
              <div className="space-y-4">
                {smtpConfigured === false && !otpSentState && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-start gap-2">
                    <Info className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
                    <div className="space-y-1">
                      <p className="font-semibold">Email OTP requires SMTP setup on this server.</p>
                      <button
                        type="button"
                        onClick={() => switchAuthMethod('password')}
                        className="text-amber-300 font-bold underline hover:text-amber-100 cursor-pointer"
                      >
                        Use Password Sign In instead
                      </button>
                    </div>
                  </div>
                )}

                {otpMessage && (
                  <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-medium flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
                    <span>{otpMessage}</span>
                  </div>
                )}

                {otpError && (
                  <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-medium flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                    <span>{otpError}</span>
                  </div>
                )}

                {!otpSentState ? (
                  <form onSubmit={handleSendStandaloneOtp} noValidate className="space-y-4">
                    <div className="space-y-1.5">
                      <label htmlFor="otp-email" className="block text-xs font-semibold text-slate-300">
                        Institutional Email
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-500" />
                        <input
                          id="otp-email"
                          type="email"
                          autoComplete="email"
                          placeholder="faculty@college.edu.in"
                          value={otpEmail || email}
                          onChange={(e) => {
                            setOtpEmail(e.target.value);
                            setEmail(e.target.value);
                            if (otpError) setOtpError(null);
                          }}
                          className="w-full pl-10 pr-4 py-3 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 text-sm font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25 transition-all"
                        />
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={otpLoading}
                      className="w-full py-3.5 px-4 rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 hover:from-blue-500 hover:to-blue-600 text-white font-bold text-sm shadow-lg shadow-blue-600/25 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                    >
                      {otpLoading ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <>
                          <Send className="w-4 h-4" />
                          <span>Send 6-Digit OTP Code</span>
                        </>
                      )}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleVerifyStandaloneOtp} noValidate className="space-y-4">
                    <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/30 text-xs flex items-center justify-between text-blue-200 font-semibold">
                      <span className="truncate">To: {otpEmail || email}</span>
                      {expiryTimeLeft > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-[11px] font-mono shrink-0">
                          {formatTimer(expiryTimeLeft)}
                        </span>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label htmlFor="otp-code" className="block text-xs font-semibold text-slate-300">
                          6-Digit Security OTP
                        </label>
                        <button
                          type="button"
                          onClick={handleSendStandaloneOtp}
                          disabled={otpLoading || cooldownTimeLeft > 0}
                          className="text-[11px] font-bold text-blue-400 hover:underline disabled:text-slate-500 cursor-pointer disabled:cursor-not-allowed"
                        >
                          {cooldownTimeLeft > 0 ? `Resend in ${cooldownTimeLeft}s` : 'Resend Code'}
                        </button>
                      </div>
                      <input
                        id="otp-code"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="000000"
                        value={otpInput}
                        onChange={(e) => {
                          setOtpInput(e.target.value.replace(/\D/g, ''));
                          if (otpError) setOtpError(null);
                        }}
                        className="w-full py-3 px-4 text-center font-mono text-xl tracking-[0.45em] font-bold rounded-xl bg-[#121E36] border border-slate-700/70 text-white focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                      />
                    </div>

                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setOtpSentState(false);
                          setOtpInput('');
                          setOtpError(null);
                          setOtpMessage(null);
                        }}
                        className="w-1/3 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs transition-all cursor-pointer"
                      >
                        Back
                      </button>
                      <button
                        type="submit"
                        disabled={otpLoading || otpInput.length !== 6}
                        className="w-2/3 py-3 rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 hover:from-blue-500 text-white font-bold text-xs shadow-md shadow-blue-600/25 transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {otpLoading ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <>
                            <ShieldCheck className="w-4 h-4" />
                            <span>Verify &amp; Sign In</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>

          {/* Footer Signup Link */}
          <div className="text-center text-xs text-slate-400 pt-4 border-t border-slate-800/90">
            Don&apos;t have an account?{' '}
            <Link to="/register" className="text-blue-400 font-bold hover:text-blue-300 hover:underline">
              Create account
            </Link>
          </div>
        </div>
      </div>

      {/* DARK-THEMED RESET PASSWORD MODAL */}
      {isResetModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsResetModalOpen(false);
          }}
        >
          <div className="w-full max-w-md bg-[#0F1B33] text-white rounded-3xl border border-slate-700/80 p-6 sm:p-7 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-white">Reset Password</h3>
                  <p className="text-[11px] text-slate-400">Verify with your security question</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => setIsResetModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {resetMessage && (
              <div
                className={`p-3 rounded-xl text-xs font-medium border flex items-start gap-2 ${
                  !resetIsError
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{resetMessage}</span>
              </div>
            )}

            <form onSubmit={handleCompleteReset} noValidate className="space-y-3.5 text-xs">
              <div>
                <label className="block font-semibold text-slate-300 mb-1">Registered Email</label>
                <input
                  type="email"
                  autoComplete="email"
                  placeholder="faculty@college.edu.in"
                  value={resetEmail}
                  onChange={(e) => {
                    setResetEmail(e.target.value);
                    if (resetMessage) setResetMessage(null);
                  }}
                  className="w-full p-2.5 rounded-xl bg-[#162441] border border-slate-700 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-300 mb-1">Security Question</label>
                <select
                  value={resetQuestion}
                  onChange={(e) => setResetQuestion(e.target.value)}
                  className="w-full p-2.5 rounded-xl bg-[#162441] border border-slate-700 text-white font-medium focus:outline-none focus:border-blue-500"
                >
                  {SECURITY_QUESTIONS.map((q) => (
                    <option key={q} value={q} className="bg-[#0F1B33] text-white">
                      {q}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-300 mb-1">Security Answer</label>
                <input
                  type="text"
                  autoComplete="off"
                  placeholder="Enter your answer"
                  value={resetAnswer}
                  onChange={(e) => {
                    setResetAnswer(e.target.value);
                    if (resetMessage) setResetMessage(null);
                  }}
                  className="w-full p-2.5 rounded-xl bg-[#162441] border border-slate-700 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block font-semibold text-slate-300">New Password</label>
                <div className="relative">
                  <input
                    type={showResetPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Minimum 8 characters"
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value);
                      if (resetMessage) setResetMessage(null);
                    }}
                    className="w-full p-2.5 pr-10 rounded-xl bg-[#162441] border border-slate-700 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    aria-label={showResetPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowResetPassword(!showResetPassword)}
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-white cursor-pointer"
                  >
                    {showResetPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {newPassword && (
                  <div className="flex items-center gap-2 pt-0.5">
                    <div className="flex-1 grid grid-cols-4 gap-1">
                      {[1, 2, 3, 4].map((level) => (
                        <div
                          key={level}
                          className={`h-1 rounded-full transition-colors ${
                            resetPwStrength.score >= level ? resetPwStrength.barColor : 'bg-slate-700'
                          }`}
                        />
                      ))}
                    </div>
                    <span className={`text-[10px] font-bold ${resetPwStrength.textColor}`}>
                      {resetPwStrength.label}
                    </span>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <label className="block font-semibold text-slate-300">Confirm New Password</label>
                <input
                  type={showResetPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="Re-enter new password"
                  value={confirmNewPassword}
                  onChange={(e) => {
                    setConfirmNewPassword(e.target.value);
                    if (resetMessage) setResetMessage(null);
                  }}
                  className="w-full p-2.5 rounded-xl bg-[#162441] border border-slate-700 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500"
                />
                {confirmNewPassword && (
                  <p className={`text-[11px] font-medium ${resetPasswordsMatch ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {resetPasswordsMatch ? 'Passwords match' : 'Passwords do not match'}
                  </p>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsResetModalOpen(false)}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={resetLoading}
                  className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold shadow-md disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
                >
                  {resetLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                  <span>Reset Password</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Login;
