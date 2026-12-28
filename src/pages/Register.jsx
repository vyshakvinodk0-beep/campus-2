import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { authAPI } from '../services/api';
import { validateEmailFormat, SECURITY_QUESTIONS, getPasswordStrength } from '../utils/validation';
import {
  Lock, Mail, User, ShieldCheck, ArrowRight,
  Loader2, AlertCircle, KeyRound, Eye, EyeOff, CheckCircle2, Building2
} from 'lucide-react';

const Register = () => {
  const navigate = useNavigate();
  const { login } = useAuth();
  const [formData, setFormData] = useState({
    full_name: '',
    email: '',
    password: '',
    confirm_password: '',
    department: 'Computer Science & Engineering',
    security_question: SECURITY_QUESTIONS[0],
    security_answer: ''
  });
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const departments = [
    'Computer Science & Engineering',
    'Electronics & Communication Engineering',
    'Mechanical Engineering',
    'Civil Engineering',
    'Electrical & Electronics Engineering',
    'Information Technology',
    'General Sciences & Humanities',
    'Management Studies (MBA)',
    'Internal Quality Assurance Cell (IQAC)'
  ];

  const handleChange = (e) => {
    setFormData((prev) => ({ ...prev, [e.target.name]: e.target.value }));
    if (error) setError(null);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);

    if (!formData.full_name.trim() || !formData.email.trim() || !formData.password) {
      setError('Please fill in all mandatory fields.');
      return;
    }

    const emailCheck = validateEmailFormat(formData.email);
    if (!emailCheck.valid) {
      setError(emailCheck.error);
      return;
    }

    if (formData.password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }

    if (formData.password !== formData.confirm_password) {
      setError('Passwords do not match.');
      return;
    }

    if (!formData.security_answer.trim() || formData.security_answer.trim().length < 2) {
      setError('Please enter a security answer (at least 2 characters) for password recovery.');
      return;
    }

    setLoading(true);
    try {
      const res = await authAPI.register({
        full_name: formData.full_name.trim(),
        email: emailCheck.normalized,
        password: formData.password,
        department: formData.department,
        security_question: formData.security_question,
        security_answer: formData.security_answer.trim()
      });

      if (res.data && res.data.access_token) {
        await login(res.data.user, res.data.access_token, true);
        navigate('/');
      }
    } catch (err) {
      setError(err.response?.data?.detail || 'Registration failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const pwStrength = getPasswordStrength(formData.password);
  const passwordsMatch = formData.confirm_password.length > 0 && formData.password === formData.confirm_password;

  return (
    <div className="min-h-screen w-full bg-gradient-to-br from-[#EAF2FC] via-[#F3F8FF] to-[#DFECFC] flex items-center justify-center p-4 sm:p-6 lg:p-8 font-sans">
      <div className="w-full max-w-5xl bg-white/80 backdrop-blur-sm rounded-[2rem] shadow-[0_24px_60px_-20px_rgba(15,23,42,0.18)] border border-white p-3 sm:p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">

        {/* LEFT COLUMN: BRAND SUMMARY */}
        <div className="lg:col-span-5 bg-gradient-to-br from-[#F8FBFF] to-[#EDF4FE] rounded-[1.5rem] p-6 sm:p-8 flex flex-col justify-between gap-6 border border-blue-100/70">
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-gradient-to-tr from-blue-600 to-sky-400 p-0.5 shadow-md shadow-blue-500/20 flex items-center justify-center shrink-0">
                <div className="w-full h-full bg-white rounded-[14px] flex items-center justify-center">
                  <svg className="w-6 h-6" viewBox="0 0 48 48" fill="none">
                    <path d="M24 10L6 19L24 28L42 19L24 10Z" fill="#1D4ED8" />
                    <path d="M12 22.5V31.5C12 35 17.5 38 24 38C30.5 38 36 35 36 31.5V22.5" stroke="#2563EB" strokeWidth="2.5" strokeLinecap="round" />
                    <circle cx="24" cy="24" r="3" fill="#38BDF8" />
                  </svg>
                </div>
              </div>
              <div>
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight leading-none">
                  CampusInsight AI
                </h2>
                <p className="text-xs font-semibold text-blue-600 mt-1">
                  NAAC Accreditation Portal
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight leading-tight">
                Create your<br />
                <span className="text-blue-600">institutional</span> account
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                Join CampusInsight AI for NAAC Criterion 1 document analysis, gap tracking, and SSR readiness reporting.
              </p>
            </div>

            <div className="space-y-2.5 pt-1 text-xs">
              <div className="flex items-start gap-2.5 p-3 rounded-xl bg-white/90 border border-slate-200/70">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold text-slate-900">Faculty Role Provisioned</p>
                  <p className="text-[11px] text-slate-500">
                    New accounts start with Faculty access. Elevated roles (HOD, Principal, Admin) are assigned by your Administrator.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-2.5 p-3 rounded-xl bg-white/90 border border-slate-200/70">
                <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold text-slate-900">No-Email Password Recovery</p>
                  <p className="text-[11px] text-slate-500">
                    Your security question lets you reset a forgotten password instantly without waiting for emails.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="text-xs text-slate-500 pt-3 border-t border-blue-100/80">
            Already have an account?{' '}
            <Link to="/login" className="text-blue-600 font-bold hover:underline">
              Sign in here
            </Link>
          </div>
        </div>

        {/* RIGHT COLUMN: DARK NAVY REGISTER FORM */}
        <div className="lg:col-span-7 bg-[#0B1528] rounded-[1.5rem] p-6 sm:p-8 text-white shadow-xl border border-slate-800/90 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="space-y-1">
              <h2 className="text-xl sm:text-2xl font-black text-white tracking-tight">
                Sign up
              </h2>
              <p className="text-xs text-slate-400">
                Fill in your details below to get started
              </p>
            </div>

            {error && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-medium flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} noValidate className="space-y-3.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label htmlFor="reg-name" className="block font-semibold text-slate-300">
                    Full Name
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                    <input
                      id="reg-name"
                      type="text"
                      name="full_name"
                      autoFocus
                      autoComplete="name"
                      value={formData.full_name}
                      onChange={handleChange}
                      placeholder="Prof. Priya Sharma"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="reg-email" className="block font-semibold text-slate-300">
                    Institutional Email
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                    <input
                      id="reg-email"
                      type="email"
                      name="email"
                      autoComplete="email"
                      value={formData.email}
                      onChange={handleChange}
                      placeholder="faculty@college.edu.in"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label htmlFor="reg-password" className="block font-semibold text-slate-300">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                    <input
                      id="reg-password"
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      autoComplete="new-password"
                      value={formData.password}
                      onChange={handleChange}
                      placeholder="Min. 8 characters"
                      className="w-full pl-9 pr-10 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {formData.password && (
                    <div className="flex items-center gap-2 pt-0.5">
                      <div className="flex-1 grid grid-cols-4 gap-1">
                        {[1, 2, 3, 4].map((level) => (
                          <div
                            key={level}
                            className={`h-1 rounded-full transition-colors ${
                              pwStrength.score >= level ? pwStrength.barColor : 'bg-slate-700'
                            }`}
                          />
                        ))}
                      </div>
                      <span className={`text-[10px] font-bold ${pwStrength.textColor}`}>
                        {pwStrength.label}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="reg-confirm" className="block font-semibold text-slate-300">
                    Confirm Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                    <input
                      id="reg-confirm"
                      type={showPassword ? 'text' : 'password'}
                      name="confirm_password"
                      autoComplete="new-password"
                      value={formData.confirm_password}
                      onChange={handleChange}
                      placeholder="Re-enter password"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                    />
                  </div>
                  {formData.confirm_password && (
                    <p className={`text-[11px] font-medium ${passwordsMatch ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {passwordsMatch ? 'Passwords match' : 'Passwords do not match'}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="reg-dept" className="block font-semibold text-slate-300">
                  Department
                </label>
                <div className="relative">
                  <Building2 className="w-4 h-4 text-slate-500 absolute left-3 top-3 pointer-events-none" />
                  <select
                    id="reg-dept"
                    name="department"
                    value={formData.department}
                    onChange={handleChange}
                    className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                  >
                    {departments.map((d) => (
                      <option key={d} value={d} className="bg-[#0B1528] text-white">
                        {d}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 pt-2 border-t border-slate-800/90">
                <div className="space-y-1">
                  <label htmlFor="reg-question" className="block font-semibold text-slate-300">
                    Security Question
                  </label>
                  <select
                    id="reg-question"
                    name="security_question"
                    value={formData.security_question}
                    onChange={handleChange}
                    className="w-full px-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                  >
                    {SECURITY_QUESTIONS.map((q) => (
                      <option key={q} value={q} className="bg-[#0B1528] text-white">
                        {q}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="reg-answer" className="block font-semibold text-slate-300">
                    Security Answer
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                    <input
                      id="reg-answer"
                      type="text"
                      name="security_answer"
                      autoComplete="off"
                      value={formData.security_answer}
                      onChange={handleChange}
                      placeholder="For password recovery"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#121E36] border border-slate-700/70 text-white placeholder:text-slate-500 font-medium focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/25"
                    />
                  </div>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3.5 px-4 rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 hover:from-blue-500 hover:to-blue-600 active:scale-[0.99] text-white font-bold text-sm shadow-lg shadow-blue-600/25 flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-60 mt-1"
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Creating account...</span>
                  </>
                ) : (
                  <>
                    <span>Create account &amp; continue</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Register;
