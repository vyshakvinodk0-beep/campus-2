/**
 * Shared validation, normalization, RBAC, and sanitization utilities.
 */

export const ALLOWED_ROLES = ['Faculty', 'HOD', 'Principal', 'Administrator'] as const;
export type UserRole = typeof ALLOWED_ROLES[number];

export const SECURITY_QUESTIONS = [
  'What was the name of your first school?',
  'What is your childhood nickname?',
  'In which city were you born?',
  'What is the name of your favorite teacher?',
  'What is your favorite book or movie?',
  'What was the name of your first pet?'
] as const;

export function normalizeSecurityAnswer(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Strict email format validation:
 * - Non-empty, no whitespace, single '@'
 * - Valid local part (<=64 chars, no leading/trailing dot, no consecutive dots)
 * - Valid domain (<=253 chars) with at least one '.' separating labels
 * - Every domain label starts/ends with alphanumeric, max 63 chars
 * - Alphabetic TLD >= 2 chars (rejects faculty@gmail, faculty@gmailcom, faculty@.com,
 *   faculty@gmail..com, faculty@gmail.com., @gmail.com, facultygmail.com, empty)
 */
export function validateEmailFormat(raw: unknown): { valid: boolean; normalized: string; error?: string } {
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

export function isValidEmail(raw: unknown): boolean {
  return validateEmailFormat(raw).valid;
}

export function validatePasswordStrength(raw: unknown): { valid: boolean; error?: string } {
  if (typeof raw !== 'string' || raw.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters long.' };
  }
  if (raw.length > 128) {
    return { valid: false, error: 'Password is too long.' };
  }
  return { valid: true };
}

/**
 * Normalize department names so minor naming variants map consistently for HOD scoping.
 * Distinct departments remain strictly isolated.
 */
export function normalizeDepartment(dept?: string | null): string {
  const s = (dept || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return 'unassigned';
  if (s === 'cse' || s.includes('computer science')) return 'computer science & engineering';
  if (s === 'ece' || s.includes('electronics & communication') || s.includes('electronics and communication')) {
    return 'electronics & communication engineering';
  }
  if (s === 'eee' || s.includes('electrical & electronics') || s.includes('electrical and electronics')) {
    return 'electrical & electronics engineering';
  }
  if (s === 'me' || s.includes('mechanical')) return 'mechanical engineering';
  if (s === 'ce' || s.includes('civil')) return 'civil engineering';
  if (s === 'it' || s.includes('information technology')) return 'information technology';
  if (s === 'mba' || s.includes('management studies')) return 'management studies';
  if (s.includes('iqac') || s.includes('internal quality')) return 'internal quality assurance cell';
  if (s.includes('general sciences') || s.includes('humanities')) return 'general sciences & humanities';
  return s;
}

/**
 * Minimal HTML escaping for user-supplied strings stored in inbox/logs.
 */
export function sanitizePlainText(input: unknown, maxLen = 2000): string {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .trim()
    .slice(0, maxLen);
}

/**
 * Check PDF file magic bytes (%PDF-)
 */
export function hasPdfMagicBytes(buffer: Buffer): boolean {
  if (!buffer || buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

/**
 * Check authorization for viewing/accessing a document record.
 * - Faculty: strictly own documents OR explicitly shared via shared_with_user_ids
 * - HOD: own documents OR faculty submissions in same normalized department
 * - Principal: institutional-level submissions & reports
 * - Administrator: administrative access (all documents, audited)
 */
export function canAccessDocument(
  user: { id: number; role: string; department?: string } | undefined | null,
  doc: { user_id?: number; department?: string; shared_with_user_ids?: number[] } | undefined | null
): boolean {
  if (!user || !doc) return false;
  if (user.role === 'Administrator' || user.role === 'Principal') {
    return true;
  }
  if (doc.user_id !== undefined && Number(doc.user_id) === Number(user.id)) {
    return true;
  }
  if (Array.isArray(doc.shared_with_user_ids) && doc.shared_with_user_ids.map(Number).includes(Number(user.id))) {
    return true;
  }
  if (user.role === 'HOD') {
    return Boolean(doc.department) && normalizeDepartment(doc.department) === normalizeDepartment(user.department);
  }
  return false;
}

/**
 * Check authorization for mutating/deleting a document record.
 * - Faculty: ONLY their own uploaded documents (NOT shared read-only docs)
 * - HOD: own documents OR departmental documents for review/workflow actions (delete requires owner/Admin)
 * - Principal: read/review/approval; delete requires owner/Admin
 * - Administrator: administrative operations
 */
export function canDeleteDocument(
  user: { id: number; role: string } | undefined | null,
  doc: { user_id?: number } | undefined | null
): boolean {
  if (!user || !doc) return false;
  if (user.role === 'Administrator') return true;
  return doc.user_id !== undefined && Number(doc.user_id) === Number(user.id);
}

export function canHodValidateDocument(
  user: { id: number; role: string; department?: string } | undefined | null,
  doc: { user_id?: number; department?: string } | undefined | null
): boolean {
  if (!user || !doc) return false;
  if (user.role === 'Administrator') return true;
  if (user.role !== 'HOD') return false;
  return Boolean(doc.department) && normalizeDepartment(doc.department) === normalizeDepartment(user.department);
}

export function canPrincipalValidateDocument(
  user: { id: number; role: string } | undefined | null
): boolean {
  if (!user) return false;
  return user.role === 'Principal' || user.role === 'Administrator';
}

export function neutralizePromptInjection(untrustedText: string): string {
  return (untrustedText || '')
    .replace(/<\/?UNTRUSTED_DOCUMENT_EVIDENCE[^>]*>/gi, '')
    .replace(/<\/?SYSTEM[^>]*>/gi, '')
    .trim();
}
