/**
 * SQLite Persistence Layer (built-in node:sqlite, zero external dependencies).
 * Safely persists users, documents, evidence, gaps, recommendations, conflicts,
 * inbox messages, audit logs, OTP records, and system configuration across restarts.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const requireFromHere = typeof require === 'function' ? require : createRequire(import.meta.url);
const { DatabaseSync } = requireFromHere('node:sqlite');

export const DATA_DIR = path.resolve(process.env.CAMPUSINSIGHT_DATA_DIR || path.join(process.cwd(), 'data'));
export const SQLITE_PATH = path.join(DATA_DIR, 'campusinsight.sqlite');

export interface PersistedSnapshot {
  users: any[];
  metrics: any[];
  analyses: any[];
  documents: any[];
  evidence: any[];
  gaps: any[];
  recommendations: any[];
  conflicts: any[];
  inbox: any[];
  auditLogs: any[];
  systemConfig: any;
  otpEntries: Array<{ key: string; code_hash: string; expiresAt: number; purpose: string; attempts: number }>;
  docPages: Record<number, Array<{ pageNumber: number; text: string }>>;
  qualityGates: Record<number, any>;
}

class SqlitePersistence {
  private sqlite: any = null;

  constructor() {
    this.init();
  }

  private init() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    this.sqlite = new DatabaseSync(SQLITE_PATH);
    this.sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        department TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        department TEXT,
        file_hash TEXT,
        filename TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS document_pages (
        document_id INTEGER PRIMARY KEY,
        pages_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS document_quality_gates (
        document_id INTEGER PRIMARY KEY,
        gate_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evidence (
        id INTEGER PRIMARY KEY,
        document_id INTEGER,
        owner_id INTEGER,
        metric_id TEXT,
        sub_criterion TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gaps (
        id INTEGER PRIMARY KEY,
        source_document_id INTEGER,
        owner_id INTEGER,
        sub_criterion TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recommendations (
        id INTEGER PRIMARY KEY,
        source_document_id INTEGER,
        owner_id INTEGER,
        sub_criterion TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conflicts (
        id INTEGER PRIMARY KEY,
        source_document_id INTEGER,
        owner_id INTEGER,
        sub_criterion TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY,
        recipient_user_id INTEGER,
        recipient_role TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        timestamp TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS otp_store (
        email TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        purpose TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
  }

  public hasUsers(): boolean {
    const row = this.sqlite.prepare('SELECT COUNT(*) AS cnt FROM users').get();
    return Number(row?.cnt || 0) > 0;
  }

  public loadAll(): Partial<PersistedSnapshot> {
    const readJsonRows = (table: string) => {
      const rows = this.sqlite.prepare(`SELECT payload_json FROM ${table} ORDER BY id ASC`).all() as Array<{ payload_json: string }>;
      return rows.map(r => JSON.parse(r.payload_json));
    };

    const configRow = this.sqlite.prepare(`SELECT value_json FROM kv_store WHERE key = 'systemConfig'`).get() as { value_json: string } | undefined;
    const otpRows = this.sqlite.prepare(`SELECT email, code_hash, expires_at, purpose, attempts FROM otp_store`).all() as Array<any>;
    const pageRows = this.sqlite.prepare(`SELECT document_id, pages_json FROM document_pages`).all() as Array<any>;
    const gateRows = this.sqlite.prepare(`SELECT document_id, gate_json FROM document_quality_gates`).all() as Array<any>;

    const docPages: Record<number, Array<{ pageNumber: number; text: string }>> = {};
    for (const r of pageRows) {
      docPages[Number(r.document_id)] = JSON.parse(r.pages_json);
    }

    const qualityGates: Record<number, any> = {};
    for (const r of gateRows) {
      qualityGates[Number(r.document_id)] = JSON.parse(r.gate_json);
    }

    return {
      users: readJsonRows('users'),
      documents: readJsonRows('documents'),
      evidence: readJsonRows('evidence'),
      gaps: readJsonRows('gaps'),
      recommendations: readJsonRows('recommendations'),
      conflicts: readJsonRows('conflicts'),
      inbox: readJsonRows('inbox'),
      auditLogs: this.sqlite.prepare(`SELECT payload_json FROM audit_logs ORDER BY id DESC`).all().map((r: any) => JSON.parse(r.payload_json)),
      systemConfig: configRow ? JSON.parse(configRow.value_json) : undefined,
      otpEntries: otpRows.map(r => ({
        key: r.email,
        code_hash: r.code_hash,
        expiresAt: Number(r.expires_at),
        purpose: r.purpose,
        attempts: Number(r.attempts || 0)
      })),
      docPages,
      qualityGates
    };
  }

  public saveAll(snapshot: {
    users: any[];
    documents: any[];
    evidence: any[];
    gaps: any[];
    recommendations: any[];
    conflicts: any[];
    inbox: any[];
    auditLogs: any[];
    systemConfig: any;
    otpStore: Map<string, { code_hash: string; expiresAt: number; purpose: string; attempts: number }>;
    docPages: Map<number, Array<{ pageNumber: number; text: string }>>;
    qualityGates: Map<number, any>;
  }) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      this.sqlite.exec(`
        DELETE FROM users;
        DELETE FROM documents;
        DELETE FROM document_pages;
        DELETE FROM document_quality_gates;
        DELETE FROM evidence;
        DELETE FROM gaps;
        DELETE FROM recommendations;
        DELETE FROM conflicts;
        DELETE FROM inbox;
        DELETE FROM audit_logs;
        DELETE FROM otp_store;
      `);

      const insUser = this.sqlite.prepare('INSERT INTO users (id, email, role, department, payload_json) VALUES (?, ?, ?, ?, ?)');
      for (const u of snapshot.users) {
        insUser.run(u.id, u.email.toLowerCase(), u.role, u.department || '', JSON.stringify(u));
      }

      const insDoc = this.sqlite.prepare('INSERT INTO documents (id, user_id, department, file_hash, filename, payload_json) VALUES (?, ?, ?, ?, ?, ?)');
      for (const d of snapshot.documents) {
        insDoc.run(d.id, d.user_id ?? null, d.department || '', d.file_hash || '', d.filename || '', JSON.stringify(d));
      }

      const insPages = this.sqlite.prepare('INSERT INTO document_pages (document_id, pages_json) VALUES (?, ?)');
      for (const [docId, pages] of snapshot.docPages.entries()) {
        insPages.run(docId, JSON.stringify(pages));
      }

      const insGate = this.sqlite.prepare('INSERT INTO document_quality_gates (document_id, gate_json) VALUES (?, ?)');
      for (const [docId, gate] of snapshot.qualityGates.entries()) {
        insGate.run(docId, JSON.stringify(gate));
      }

      const insEv = this.sqlite.prepare('INSERT INTO evidence (id, document_id, owner_id, metric_id, sub_criterion, payload_json) VALUES (?, ?, ?, ?, ?, ?)');
      for (const e of snapshot.evidence) {
        insEv.run(e.id, e.document_id ?? null, e.owner_id ?? null, e.metric_id || '', e.sub_criterion || '', JSON.stringify(e));
      }

      const insGap = this.sqlite.prepare('INSERT INTO gaps (id, source_document_id, owner_id, sub_criterion, payload_json) VALUES (?, ?, ?, ?, ?)');
      for (const g of snapshot.gaps) {
        insGap.run(g.id, g.source_document_id ?? null, g.owner_id ?? null, g.sub_criterion || '', JSON.stringify(g));
      }

      const insRec = this.sqlite.prepare('INSERT INTO recommendations (id, source_document_id, owner_id, sub_criterion, payload_json) VALUES (?, ?, ?, ?, ?)');
      for (const r of snapshot.recommendations) {
        insRec.run(r.id, r.source_document_id ?? null, r.owner_id ?? null, r.sub_criterion || '', JSON.stringify(r));
      }

      const insConflict = this.sqlite.prepare('INSERT INTO conflicts (id, source_document_id, owner_id, sub_criterion, payload_json) VALUES (?, ?, ?, ?, ?)');
      for (const c of snapshot.conflicts) {
        insConflict.run(c.id, c.source_document_id ?? null, c.owner_id ?? null, c.sub_criterion || '', JSON.stringify(c));
      }

      const insInbox = this.sqlite.prepare('INSERT INTO inbox (id, recipient_user_id, recipient_role, payload_json) VALUES (?, ?, ?, ?)');
      for (const m of snapshot.inbox) {
        insInbox.run(m.id, m.recipient_user_id ?? null, m.recipient_role || '', JSON.stringify(m));
      }

      const insAudit = this.sqlite.prepare('INSERT INTO audit_logs (id, user_id, timestamp, payload_json) VALUES (?, ?, ?, ?)');
      for (const l of snapshot.auditLogs) {
        insAudit.run(l.id, l.user_id ?? null, l.timestamp || '', JSON.stringify(l));
      }

      const insOtp = this.sqlite.prepare('INSERT INTO otp_store (email, code_hash, expires_at, purpose, attempts) VALUES (?, ?, ?, ?, ?)');
      for (const [email, entry] of snapshot.otpStore.entries()) {
        insOtp.run(email, entry.code_hash, entry.expiresAt, entry.purpose, entry.attempts || 0);
      }

      this.sqlite.prepare(`
        INSERT INTO kv_store (key, value_json) VALUES ('systemConfig', ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
      `).run(JSON.stringify(snapshot.systemConfig));

      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      console.error('SQLite saveAll error:', err);
      throw err;
    }
  }
}

export const persistence = new SqlitePersistence();
