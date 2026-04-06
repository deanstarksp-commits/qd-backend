/**
 * AuditLogger – writes every kiosk event to:
 *   1. An SQLite DB (audit.db) for real-time query diagnostics
 *   2. A per-transaction .xlsx file in Quick_Dev_Trans_Audit_files/
 */

const fs      = require('fs');
const path    = require('path');
const sqlite3 = require('sqlite3').verbose();
const XLSX    = require('xlsx');

// ── Paths ────────────────────────────────────────────────────────────────────
// Use /tmp on Railway (writable on all cloud hosts), local folder in dev
const IS_CLOUD = !!process.env.RAILWAY_PUBLIC_DOMAIN;
const AUDIT_DIR  = IS_CLOUD
    ? '/tmp/Quick_Dev_Trans_Audit_files'
    : require('path').join(__dirname, '..', '..', 'Quick_Dev_Trans_Audit_files');
const DB_PATH    = IS_CLOUD ? '/tmp/audit.db' : require('path').join(__dirname, 'audit.db');
const SEQ_FILE   = IS_CLOUD ? '/tmp/tx_sequence.json' : require('path').join(__dirname, 'tx_sequence.json');

// Ensure the audit folder exists
if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });

// ── Sequence counter (persisted) ─────────────────────────────────────────────
function getNextTxNumber() {
    let seq = { next: 1 };
    if (fs.existsSync(SEQ_FILE)) {
        try { seq = JSON.parse(fs.readFileSync(SEQ_FILE, 'utf8')); } catch (_) {}
    }
    const current = seq.next;
    fs.writeFileSync(SEQ_FILE, JSON.stringify({ next: current + 1 }));
    return current;
}

// ── SQLite Audit DB ───────────────────────────────────────────────────────────
const auditDb = new sqlite3.Database(DB_PATH, (err) => {
    if (err) { console.error('[AUDIT-DB] Failed to open audit.db', err.message); return; }
    console.log('[AUDIT-DB] audit.db opened');
});

auditDb.serialize(() => {
    auditDb.run(`
        CREATE TABLE IF NOT EXISTS audit_events (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            tx_number     INTEGER NOT NULL,
            line_number   INTEGER NOT NULL,
            event_time    TEXT NOT NULL,
            description   TEXT NOT NULL,
            code_command  TEXT,
            tx_file       TEXT
        )
    `);
    // Index for fast per-transaction queries
    auditDb.run(`CREATE INDEX IF NOT EXISTS idx_tx ON audit_events(tx_number)`);
});

// ── Per-transaction XLSX session ─────────────────────────────────────────────
class AuditSession {
    constructor(txNumber, label) {
        this.txNumber  = txNumber;
        this.label     = label;   // e.g. "visitor-1401" or "delivery-DoorDash-1401"
        this.lineNum   = 0;
        this.rows      = [];      // In-memory rows for XLSX

        // Build filename:  2026-04-05_20-52-18_TX-0042_visitor-1401.xlsx
        const now   = new Date();
        const dtStr = now.toISOString()
            .replace('T', '_').replace(/:/g, '-').substring(0, 19);
        const txStr = String(txNumber).padStart(4, '0');
        this.fileName = `${dtStr}_TX-${txStr}_${label}.xlsx`;
        this.filePath = path.join(AUDIT_DIR, this.fileName);

        this._writeHeader();
    }

    _writeHeader() {
        this.rows.push(['Line #', 'Date / Time', 'Description', 'Code Command']);
    }

    /**
     * Log one event. Writes immediately to both SQLite and XLSX on disk.
     */
    log(description, codeCommand = '') {
        this.lineNum++;
        const ts = new Date().toISOString().replace('T', ' ').substring(0, 23); // include ms

        // Add to in-memory array
        this.rows.push([this.lineNum, ts, description, codeCommand]);

        // Flush XLSX to disk (full rewrite every time for simplicity/safety)
        try {
            const wb  = XLSX.utils.book_new();
            const ws  = XLSX.utils.aoa_to_sheet(this.rows);

            // Column widths
            ws['!cols'] = [
                { wch: 8 }, { wch: 26 }, { wch: 70 }, { wch: 80 }
            ];
            XLSX.utils.book_append_sheet(wb, ws, 'Audit');
            XLSX.writeFile(wb, this.filePath);
        } catch (e) {
            console.error('[AUDIT] XLSX write error:', e.message);
        }

        // Insert into SQLite
        auditDb.run(
            `INSERT INTO audit_events (tx_number, line_number, event_time, description, code_command, tx_file)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [this.txNumber, this.lineNum, ts, description, codeCommand, this.fileName],
            (err) => { if (err) console.error('[AUDIT-DB] Insert error:', err.message); }
        );

        return this; // chainable
    }
}

// ── Module exports ────────────────────────────────────────────────────────────
module.exports = {
    /**
     * Start a new audit session (one per Twilio call).
     * @param {string} label  Short human-readable label for the session
     * @returns {AuditSession}
     */
    newSession(label) {
        const txNum = getNextTxNumber();
        console.log(`[AUDIT] New session TX-${String(txNum).padStart(4,'0')}: ${label}`);
        return new AuditSession(txNum, label.replace(/[^a-zA-Z0-9_-]/g, '_'));
    },

    /**
     * Query the last N events for diagnostics. Returns a promise.
     */
    queryRecent(limit = 50) {
        return new Promise((resolve, reject) => {
            auditDb.all(
                `SELECT * FROM audit_events ORDER BY id DESC LIMIT ?`,
                [limit],
                (err, rows) => err ? reject(err) : resolve(rows)
            );
        });
    },

    /**
     * Query all events for a specific transaction number.
     */
    queryTx(txNumber) {
        return new Promise((resolve, reject) => {
            auditDb.all(
                `SELECT * FROM audit_events WHERE tx_number = ? ORDER BY line_number ASC`,
                [txNumber],
                (err, rows) => err ? reject(err) : resolve(rows)
            );
        });
    },

    auditDb
};
