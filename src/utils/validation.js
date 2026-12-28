/**
 * Frontend validation helpers synchronized with server/validators.ts.
 * Note: Syntactic email validation does NOT imply the email is registered or verified.
 */
export function validateEmailFormat(raw) {
  if (typeof raw !== 'string') {
    return { valid: false, normalized: '', error: 'Please enter a valid email address.' };
  }
  const email = raw.trim();
  if (!email) {
    return { valid: false, normalized: '', error: 'Email address is required.' };
  }
  if (/\s/.test(email)) {
    return { valid: false, normalized: '', error: 'Email address must not contain spaces.' };
  }
  if (email.length > 254) {
    return { valid: false, normalized: '', error: 'Email address is too long.' };
  }

  const parts = email.split('@');
  if (parts.length !== 2) {
    return { valid: false, normalized: '', error: 'Email address must contain exactly one "@" symbol.' };
  }

  const [local, domain] = parts;
  if (!local || local.length > 64) {
    return { valid: false, normalized: '', error: 'Email username before "@" is missing or invalid.' };
  }
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return { valid: false, normalized: '', error: 'Email username contains invalid dots.' };
  }
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) {
    return { valid: false, normalized: '', error: 'Email username contains invalid characters.' };
  }

  if (!domain || domain.length > 253) {
    return { valid: false, normalized: '', error: 'Email domain after "@" is missing or invalid.' };
  }
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return { valid: false, normalized: '', error: 'Email domain contains invalid or consecutive dots.' };
  }

  const labels = domain.split('.');
  if (labels.length < 2) {
    return { valid: false, normalized: '', error: 'Email address must include a domain extension (e.g., .com, .edu.in).' };
  }

  const labelRegex = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
  for (const label of labels) {
    if (!label || !labelRegex.test(label)) {
      return { valid: false, normalized: '', error: 'Email domain format is invalid.' };
    }
  }

  const tld = labels[labels.length - 1];
  if (!/^[A-Za-z]{2,24}$/.test(tld)) {
    return { valid: false, normalized: '', error: 'Email address must end with a valid domain extension (e.g., .com, .edu.in).' };
  }

  return { valid: true, normalized: email.toLowerCase() };
}

export function isValidEmail(raw) {
  return validateEmailFormat(raw).valid;
}

export const SECURITY_QUESTIONS = [
  'What was the name of your first school?',
  'What is your childhood nickname?',
  'In which city were you born?',
  'What is the name of your favorite teacher?',
  'What is your favorite book or movie?',
  'What was the name of your first pet?'
];

export function getPasswordStrength(password = '') {
  if (!password) return { score: 0, label: '', barColor: 'bg-slate-700', textColor: 'text-slate-400' };
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score += 1;
  if (/\d/.test(password)) score += 1;
  if (/[^A-Za-z0-9]/.test(password)) score += 1;

  if (password.length < 8 || score <= 1) {
    return { score: 1, label: 'Weak', barColor: 'bg-rose-500', textColor: 'text-rose-400' };
  }
  if (score === 2) {
    return { score: 2, label: 'Fair', barColor: 'bg-amber-500', textColor: 'text-amber-400' };
  }
  if (score === 3 || score === 4) {
    return { score: 3, label: 'Good', barColor: 'bg-sky-500', textColor: 'text-sky-400' };
  }
  return { score: 4, label: 'Strong', barColor: 'bg-emerald-500', textColor: 'text-emerald-400' };
}
