const express    = require('express');
const cors       = require('cors');
const fs         = require('fs');
const path       = require('path');
const { loadData } = require('./data_loader');
const localtunnel  = require('localtunnel');
const audit        = require('./audit_logger');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// httpLogger registered below after it's defined

// ── Flat file debug log (kept for quick console reading) ──────────────────────
const LOG_FILE = path.join(__dirname, 'audit.log');
fs.writeFileSync(LOG_FILE, `\n===== SERVER START: ${new Date().toISOString()} =====\n\n`);

function log(tag, msg, data = null) {
    const ts   = new Date().toISOString();
    let   line = `[${ts}] [${tag}] ${msg}`;
    if (data) line += '\n   DATA: ' + JSON.stringify(data, null, 2).replace(/\n/g, '\n   ');
    line += '\n';
    fs.appendFileSync(LOG_FILE, line);
    console.log(line.trim());
}

// ── HTTP request/response logger (placed AFTER body parsers so req.body exists) 
function httpLogger(req, res, next) {
    const q = req.query && Object.keys(req.query).length ? req.query : undefined;
    const b = req.body  && Object.keys(req.body ).length ? req.body  : undefined;
    log('HTTP-IN', `${req.method} ${req.originalUrl}`, { query: q, body: b });
    res.on('finish', () => log('HTTP-OUT', `${req.method} ${req.originalUrl} → ${res.statusCode}`));
    next();
}
app.use(httpLogger); // Safe here: body parsers already registered above

// ── State ─────────────────────────────────────────────────────────────────────
let db;
let PUBLIC_URL = '';
const activeCalls = {};   // suite_number → { status, sid, mobile, timestamp, session }
const twilioPollers = {}; // suite_number → intervalId

// ── Helpers ───────────────────────────────────────────────────────────────────
function setCallState(suite, update, session) {
    const prev = activeCalls[suite] ? activeCalls[suite].status : 'NONE';
    activeCalls[suite] = { ...(activeCalls[suite] || {}), ...update, timestamp: Date.now() };
    const next = activeCalls[suite].status;
    log('STATE', `Suite ${suite}: ${prev} → ${next}`, activeCalls[suite]);
    if (session) session.log(`Call state changed: ${prev} → ${next}`, `activeCalls['${suite}'].status = '${next}'`);
}

function stopPoller(suite) {
    if (twilioPollers[suite]) {
        clearInterval(twilioPollers[suite]);
        delete twilioPollers[suite];
        log('POLLER', `Stopped Twilio status poller for suite ${suite}`);
    }
}

/**
 * Starts polling the Twilio REST API for live call status updates.
 * Twilio statuses: queued → initiated → ringing → in-progress → completed / no-answer / busy / failed / canceled
 */
function startTwilioPoller(suite, sid, client, session) {
    stopPoller(suite); // Clear any leftover

    log('POLLER', `Starting Twilio live status poller for suite ${suite}`, { sid });
    session.log('Twilio live status polling started', `client.calls('${sid}').fetch()`);

    twilioPollers[suite] = setInterval(async () => {
        try {
            const call = await client.calls(sid).fetch();
            const twilioStatus = call.status; // e.g. "ringing", "in-progress", "completed"

            log('POLLER', `Twilio live status for suite ${suite}`, { sid, twilioStatus });
            session.log(`Twilio API poll: call status = "${twilioStatus}"`, `client.calls('${sid}').fetch() → status:${twilioStatus}`);

            // Map Twilio status to our UI state
            let uiStatus = activeCalls[suite]?.status; // default: keep current

            if (twilioStatus === 'ringing')     uiStatus = 'Contacting Tenant';
            if (twilioStatus === 'in-progress') uiStatus = 'Speaking to Tenant';

            if (['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(twilioStatus)) {
                // Call ended on Twilio side – if we haven't already set a final state, mark it
                const currentUiStatus = activeCalls[suite]?.status || '';
                const isFinal = ['ENTRY APPROVED', 'ENTRY DENIED', 'SEE CONCIERGE', 'UNKNOWN RESPONSE'].includes(currentUiStatus);

                if (!isFinal) {
                    uiStatus = twilioStatus === 'no-answer' ? 'No Answer'
                             : twilioStatus === 'busy'      ? 'Line Busy'
                             : twilioStatus === 'failed'    ? 'Call Failed'
                             : twilioStatus === 'canceled'  ? 'Call Cancelled'
                             : 'Call Ended';

                    session.log(`Call ended without tenant response: Twilio status = "${twilioStatus}"`, `Twilio final status: ${twilioStatus}`);
                }

                setCallState(suite, { status: uiStatus, twilioStatus }, session);
                stopPoller(suite);
                session.log('Twilio live status polling stopped (call ended)', 'clearInterval(twilioPoller)');
                return;
            }

            setCallState(suite, { status: uiStatus, twilioStatus }, session);

        } catch (err) {
            log('POLLER-ERR', `Failed to fetch Twilio call status for SID ${sid}`, { err: err.message });
            session.log(`Twilio poll error: ${err.message}`, `client.calls('${sid}').fetch() → ERROR`);
        }
    }, 3000); // Poll every 3 seconds
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
    const health = { status: 'ok', db_connected: !!db, public_url: PUBLIC_URL, active_calls: Object.keys(activeCalls).length };
    log('HEALTH', 'Health check', health);
    res.json(health);
});

app.get('/api/tenant/:suite', (req, res) => {
    if (!db) { log('ERROR', 'DB not loaded'); return res.status(500).json({ error: 'DB not loaded' }); }
    const suite = req.params.suite;
    db.get('SELECT * FROM suites WHERE suite_number = ?', [suite], (err, row) => {
        if (err)  { log('ERROR', 'DB error', { err: err.message }); return res.status(500).json({ error: err.message }); }
        if (!row) { log('WARN', `Suite ${suite} NOT FOUND`); return res.status(404).json({ error: 'Suite not found' }); }
        log('DB', `Suite ${suite} → ${row.primary_surname}`);
        res.json(row);
    });
});

app.get('/api/tenant/search', (req, res) => {
    if (!db) return res.status(500).json({ error: 'DB not loaded' });
    const nameQuery = req.query.name || '';
    if (nameQuery.length < 2) return res.json([]);
    db.all(
        `SELECT suite_number, primary_name, primary_surname FROM suites WHERE primary_surname LIKE ? COLLATE NOCASE LIMIT 20`,
        [`${nameQuery}%`],
        (err, rows) => {
            if (err) { log('ERROR', 'Surname search failed', { err: err.message }); return res.status(500).json({ error: err.message }); }
            log('DB', `Surname search "${nameQuery}" → ${rows ? rows.length : 0} results`);
            res.json(rows || []);
        }
    );
});

app.post('/api/call', (req, res) => {
    const { suite_number, company, visitorName, flowType } = req.body;
    log('CALL-REQ', 'Call request received', { suite_number, company, visitorName, flowType });

    if (!db) { log('ERROR', 'DB not loaded on /api/call'); return res.status(500).json({ error: 'DB not loaded' }); }

    db.get('SELECT primary_mobile, primary_surname FROM suites WHERE suite_number = ?', [suite_number], (err, row) => {
        if (err)  { log('ERROR', 'DB error on call', { err: err.message }); return res.status(500).json({ error: err.message }); }
        if (!row) { log('WARN', `Call requested for unknown suite: ${suite_number}`); return res.status(404).json({ error: 'Suite not found' }); }

        log('CALL-REQ', `Tenant: ${row.primary_surname} at ${row.primary_mobile}`);

        // 5-second dedup guard (prevents React StrictMode double-fire)
        const elapsed = activeCalls[suite_number] ? Date.now() - (activeCalls[suite_number].timestamp || 0) : 99999;
        log('CALL-GUARD', `Time since last call for suite ${suite_number}: ${elapsed}ms`);

        if (activeCalls[suite_number] && elapsed < 5000) {
            log('CALL-GUARD', `BLOCKED: duplicate within 5s window for suite ${suite_number}`);
            return res.json({ success: true, message: 'Call already active (dedup)' });
        }

        // ── Start a new audit session for this transaction ──────────────────
        const sessionLabel = `${flowType || 'delivery'}-suite${suite_number}`;
        const session = audit.newSession(sessionLabel);

        session.log('App session started – user initiated a call', `POST /api/call { suite_number:${suite_number}, flowType:${flowType}, company:${company}, visitorName:${visitorName} }`);
        session.log(`Tenant lookup successful: ${row.primary_surname} at ${row.primary_mobile}`, `SELECT primary_mobile FROM suites WHERE suite_number='${suite_number}'`);

        const sid  = process.env.TWILIO_ACCOUNT_SID  || '';
        const tok  = process.env.TWILIO_AUTH_TOKEN   || '';
        const from = process.env.TWILIO_PHONE_NUMBER || '';

        if (!sid.startsWith('AC') || !tok || !from) {
            log('ERROR', 'Twilio credentials missing or invalid', { sid: sid.slice(0,5), tok: !!tok, from });
            session.log('ERROR: Twilio credentials not configured correctly in Railway Variables', `SID starts with: '${sid.slice(0,4)}', TOKEN set: ${!!tok}, FROM: '${from}'`);
            return res.status(500).json({ error: 'Twilio credentials not configured. Check Railway Variables.' });
        }

        let client;
        try {
            client = require('twilio')(sid, tok);
        } catch (credErr) {
            log('ERROR', 'Twilio client creation failed', { err: credErr.message });
            return res.status(500).json({ error: 'Invalid Twilio credentials', detail: credErr.message });
        }

        // Build URL params (& must be &amp; inside TwiML XML)
        const companyParam  = company     ? encodeURIComponent(company)     : '';
        const visitorParam  = visitorName ? encodeURIComponent(visitorName) : '';
        const typeParam     = flowType    ? encodeURIComponent(flowType)    : 'delivery';
        const webhookUrl    = `${PUBLIC_URL}/api/twilio/gather?suite=${suite_number}&amp;company=${companyParam}&amp;visitorName=${visitorParam}&amp;flowType=${typeParam}`;

        session.log(`Webhook action URL constructed`, `webhookUrl = "${webhookUrl}"`);

        let sayText = '';
        if (flowType === 'visitor') {
            const safeName = visitorName || 'a guest';
            sayText = `You have a visitor named ${safeName} at the 44 Charles lobby desk requesting access to your suite. `;
            session.log(`Visitor script selected. Visitor name: "${safeName}"`);
        } else {
            const companyText = company ? `from ${company} ` : '';
            sayText = `There is a delivery person ${companyText}at the 44 Charles lobby desk and they would like permission to deliver the parcel to your suite. `;
            session.log(`Delivery script selected. Company: "${company}"`);
        }
        sayText += `Press 1 to grant permission, press 2 to deny permission, press 3 to repeat this message, or press 0 to advise them to see the 44 Charles street concierge.`;

        const twimlPayload = `<Response><Gather numDigits="1" action="${webhookUrl}"><Say>${sayText}</Say></Gather></Response>`;
        session.log('TwiML payload built', `twimlPayload = ${twimlPayload}`);
        log('CALL-TML', 'TwiML payload', { twimlPayload });

        setCallState(suite_number, { status: 'Dialing...', mobile: row.primary_mobile, session }, session);

        session.log(`Calling Twilio API to initiate outbound call to ${row.primary_mobile}`, `client.calls.create({ to:'${row.primary_mobile}', from:${from}, twiml:... })`);

        client.calls.create({
            twiml: twimlPayload,
            to:    row.primary_mobile,
            from,
            record: false
        })
        .then(call => {
            log('TWILIO', 'Call dispatched', { sid: call.sid, to: row.primary_mobile, status: call.status });
            session.log(`Twilio call dispatched successfully. SID: ${call.sid}, initial status: ${call.status}`, `call.sid = '${call.sid}', call.status = '${call.status}'`);

            setCallState(suite_number, { status: 'Contacting Tenant', sid: call.sid, mobile: row.primary_mobile, session }, session);

            // ── Start live Twilio status polling ────────────────────────────
            startTwilioPoller(suite_number, call.sid, client, session);

            res.json({ success: true, message: 'Call initiated', sid: call.sid });
        })
        .catch(err => {
            log('ERROR', 'Twilio call.create() FAILED', { message: err.message, code: err.code });
            session.log(`ERROR: Twilio call creation failed: ${err.message} (code ${err.code})`, `client.calls.create() → EXCEPTION: ${err.message}`);
            setCallState(suite_number, { status: 'Error Connecting', lastError: err.message }, session);
            res.status(500).json({ error: 'Failed to initiate Twilio call', detail: err.message });
        });
    });
});

// ── Twilio Gather Webhook ─────────────────────────────────────────────────────
app.post('/api/twilio/gather', (req, res) => {
    const digits      = req.body.Digits;
    const callSid     = req.body.CallSid;
    const callStatus  = req.body.CallStatus;
    const suite       = req.query.suite;
    const company     = req.query.company     || '';
    const visitorName = req.query.visitorName || '';
    const flowType    = req.query.flowType    || 'delivery';

    log('WEBHOOK', 'Twilio GATHER received', { digits, callSid, callStatus, suite, flowType, visitorName, company });

    // Retrieve the existing session from memory
    const session = activeCalls[suite]?.session;

    if (session) {
        session.log(`Twilio GATHER webhook received: tenant pressed "${digits}"`, `POST /api/twilio/gather?suite=${suite} { Digits:'${digits}', CallSid:'${callSid}', CallStatus:'${callStatus}' }`);
    } else {
        log('WEBHOOK-WARN', `No active session for suite ${suite} – webhook arrived without matching call`);
    }

    if (!activeCalls[suite]) {
        log('WEBHOOK-WARN', `No activeCalls entry for suite ${suite}`);
        if (session) session.log('WARNING: Gather webhook received but no activeCalls entry found – call may have expired', '');
        res.type('text/xml');
        return res.send('<Response><Say>Sorry, this session has expired.</Say><Hangup/></Response>');
    }

    // Stop the Twilio poller since we've got a real response now
    stopPoller(suite);
    if (session) session.log('Twilio live status poller stopped (webhook received)', 'clearInterval(twilioPoller)');

    let nextTwiml = '';

    if (digits === '1') {
        setCallState(suite, { status: 'ENTRY APPROVED' }, session);
        nextTwiml = '<Response><Say>Access granted. Have a great day.</Say><Hangup/></Response>';
        if (session) session.log('Tenant pressed 1 → ENTRY APPROVED. Access granted message played.', `nextTwiml = '<Response><Say>Access granted...</Say><Hangup/></Response>'`);

    } else if (digits === '2') {
        setCallState(suite, { status: 'ENTRY DENIED' }, session);
        nextTwiml = '<Response><Say>Access denied. Thank you.</Say><Hangup/></Response>';
        if (session) session.log('Tenant pressed 2 → ENTRY DENIED. Access denied message played.', `nextTwiml = '<Response><Say>Access denied...</Say><Hangup/></Response>'`);

    } else if (digits === '3') {
        setCallState(suite, { status: 'REPEAT MESSAGE' }, session);
        let sayText = '';
        if (flowType === 'visitor') {
            sayText = `I repeat: You have a visitor named ${visitorName || 'a guest'} at the 44 Charles lobby desk requesting access to your suite. `;
        } else {
            const companyText = company ? `from ${company} ` : '';
            sayText = `I repeat: There is a delivery person ${companyText}at the 44 Charles lobby desk and they would like permission to deliver the parcel to your suite. `;
        }
        sayText += `Press 1 to grant permission, press 2 to deny permission, press 3 to repeat this message, or press 0 to advise them to see the concierge.`;
        const webhookUrl = `${PUBLIC_URL}/api/twilio/gather?suite=${suite}&amp;company=${encodeURIComponent(company)}&amp;visitorName=${encodeURIComponent(visitorName)}&amp;flowType=${encodeURIComponent(flowType)}`;
        nextTwiml = `<Response><Gather numDigits="1" action="${webhookUrl}"><Say>${sayText}</Say></Gather></Response>`;
        if (session) session.log('Tenant pressed 3 → REPEAT MESSAGE. Re-reading full message.', `nextTwiml contains repeated message`);
        // Restart poller since call is continuing
        const client = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
        startTwilioPoller(suite, callSid, client, session);

    } else if (digits === '0') {
        setCallState(suite, { status: 'SEE CONCIERGE' }, session);
        if (flowType === 'visitor') {
            nextTwiml = '<Response><Say>I have directed your guest in the lobby to see the 44 Charles street concierge for assistance.</Say><Hangup/></Response>';
            if (session) session.log('Tenant pressed 0 → SEE CONCIERGE (visitor). Guest directed to concierge.', '');
        } else {
            nextTwiml = '<Response><Say>I have directed the delivery persons in the lobby to see the concierge regarding their delivery for assistance.</Say><Hangup/></Response>';
            if (session) session.log('Tenant pressed 0 → SEE CONCIERGE (delivery). Delivery person directed to concierge.', '');
        }

    } else {
        setCallState(suite, { status: 'UNKNOWN RESPONSE' }, session);
        nextTwiml = '<Response><Say>Invalid option. Please try again.</Say><Hangup/></Response>';
        if (session) session.log(`Tenant pressed unknown digit: "${digits}" → UNKNOWN RESPONSE`, '');
    }

    log('WEBHOOK', 'Responding with TwiML', { nextTwiml });
    if (session) session.log(`TwiML response sent back to Twilio`, `res.send(TwiML): ${nextTwiml.substring(0, 100)}...`);
    res.type('text/xml');
    res.send(nextTwiml);
});

// ── Frontend Status Polling ───────────────────────────────────────────────────
app.get('/api/call/status/:suite', (req, res) => {
    const suite = req.params.suite;
    if (activeCalls[suite]) {
        // Don't log session ref (circular), strip it
        const { session: _s, ...safe } = activeCalls[suite];
        log('POLL', `Suite ${suite} status: ${safe.status}`);
        res.json(safe);
    } else {
        log('POLL', `Suite ${suite}: NO ACTIVE CALL`);
        res.status(404).json({ error: 'No active call found for this suite' });
    }
});

// ── Debug Endpoints ───────────────────────────────────────────────────────────
app.get('/api/debug/state', (req, res) => {
    const safe = {};
    for (const [k, v] of Object.entries(activeCalls)) {
        const { session: _s, ...rest } = v;
        safe[k] = rest;
    }
    log('DEBUG', 'State dump', { safe, PUBLIC_URL });
    res.json({ activeCalls: safe, PUBLIC_URL, uptime: process.uptime() });
});

app.get('/api/debug/audit', async (req, res) => {
    try {
        const rows = await audit.queryRecent(Number(req.query.limit) || 50);
        res.json(rows);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/debug/audit/tx/:txNumber', async (req, res) => {
    try {
        const rows = await audit.queryTx(Number(req.params.txNumber));
        res.json(rows);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Startup ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;

async function startServer() {
    try {
        db = await loadData();
        log('STARTUP', 'SQLite tenant DB loaded');

        app.listen(PORT, async () => {
            log('STARTUP', `Server listening on port ${PORT}`);

            // ── On Railway: use the Railway-provided public domain ──────────
            if (process.env.RAILWAY_PUBLIC_DOMAIN) {
                PUBLIC_URL = `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
                log('STARTUP', `Running in PRODUCTION mode. Public URL: ${PUBLIC_URL}`);
            } else {
                // ── Locally: use localtunnel for Twilio webhooks ────────────
                log('TUNNEL', 'Starting localtunnel (dev mode)...');
                const localtunnel = require('localtunnel');
                const tunnel = await localtunnel({ port: PORT });
                PUBLIC_URL = tunnel.url;
                log('TUNNEL', `Tunnel established → ${PUBLIC_URL}`);
                tunnel.on('close', () => log('TUNNEL', '⚠️  WARNING: Tunnel CLOSED – Twilio webhooks will fail!'));
                tunnel.on('error', (err) => log('TUNNEL', '❌ Tunnel ERROR', { err: err.message }));
            }
        });
    } catch (e) {
        log('FATAL', 'Server failed to start', { err: e.message });
        process.exit(1);
    }
}

startServer();
