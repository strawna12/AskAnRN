require('dotenv').config();

const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const { Pool }   = require('pg');
const Stripe     = require('stripe');
const nodemailer = require('nodemailer');
const { v4: uuid } = require('uuid');
const cors       = require('cors');
const path       = require('path');

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const PORT              = process.env.PORT || 3000;
const RATE_CPM          = parseInt(process.env.RATE_CENTS_PER_MINUTE || '150');  // cents/min
const MIN_CENTS         = parseInt(process.env.MIN_SESSION_CENTS     || '750');  // 5 min min
const MAX_SESSIONS      = parseInt(process.env.MAX_CONCURRENT_SESSIONS || '5');
const NURSE_PASSWORD    = process.env.NURSE_DASHBOARD_PASSWORD || 'changeme';
const CLIENT_ORIGIN     = process.env.CLIENT_ORIGIN || 'http://localhost:3000';

// ─── SERVICES ─────────────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: [CLIENT_ORIGIN, 'http://localhost:3000'], credentials: true }
});

const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || '587'),
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
});

// ─── IN-MEMORY SESSION STORE ──────────────────────────────────────────────────
// Tracks live sessions: { [sessionId]: { startedAt, clientSocket, nurseSocket, ... } }
const liveSessions = new Map();

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(cors({ origin: [CLIENT_ORIGIN, 'http://localhost:3000'], credentials: true }));

// Raw body needed for Stripe webhook — must come before express.json()
app.use('/webhook/stripe', express.raw({ type: 'application/json' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static frontend files from /public
app.use(express.static(path.join(__dirname, 'public')));

// ─── AUTH MIDDLEWARE (nurse dashboard) ────────────────────────────────────────
function nurseAuth(req, res, next) {
  const token = req.headers['x-nurse-token'] || req.query.token;
  if (token === NURSE_PASSWORD) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date() }));

// ─── NURSE DASHBOARD ──────────────────────────────────────────────────────────
app.get('/dashboard', nurseAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'rn-dashboard.html'));
});

// ─── REST: Create Stripe PaymentIntent before session starts ──────────────────
app.post('/api/session/prepare', async (req, res) => {
  try {
    const { name, email, topic } = req.body;
    if (!name || !email) return res.status(400).json({ error: 'Name and email required' });

    // Check capacity
    const activeCount = [...liveSessions.values()].filter(s => s.status === 'active').length;
    if (activeCount >= MAX_SESSIONS) {
      return res.status(503).json({ error: 'All sessions are currently full. Please try again in a few minutes.' });
    }

    // Create a SetupIntent so we can save the card and charge later
    const setupIntent = await stripe.setupIntents.create({
      payment_method_types: ['card'],
      metadata: { client_name: name, client_email: email }
    });

    // Create session record in DB
    const result = await db.query(
      `INSERT INTO sessions (client_name, client_email, topic, stripe_pi_id, status)
       VALUES ($1, $2, $3, $4, 'preparing') RETURNING id`,
      [name, email, topic || '', setupIntent.id]
    );
    const sessionId = result.rows[0].id;

    res.json({
      sessionId,
      clientSecret: setupIntent.client_secret,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY
    });
  } catch (err) {
    console.error('Prepare session error:', err);
    res.status(500).json({ error: 'Failed to prepare session' });
  }
});

// ─── REST: Start session (called after card confirmed) ────────────────────────
app.post('/api/session/start', async (req, res) => {
  try {
    const { sessionId, paymentMethodId } = req.body;
    if (!sessionId) return res.status(400).json({ error: 'sessionId required' });

    await db.query(
      `UPDATE sessions SET status = 'active', started_at = NOW() WHERE id = $1`,
      [sessionId]
    );

    liveSessions.set(sessionId, {
      sessionId,
      startedAt: Date.now(),
      status: 'active',
      paymentMethodId,
      clientSocket: null,
      nurseSocketId: null,
      durationSecs: 0
    });

    res.json({ ok: true, sessionId });
  } catch (err) {
    console.error('Start session error:', err);
    res.status(500).json({ error: 'Failed to start session' });
  }
});

// ─── REST: End session + charge card ─────────────────────────────────────────
app.post('/api/session/end', async (req, res) => {
  try {
    const { sessionId } = req.body;
    const session = liveSessions.get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const durationSecs = Math.floor((Date.now() - session.startedAt) / 1000);
    const rawCents     = Math.round((durationSecs / 60) * RATE_CPM);
    const totalCents   = Math.max(rawCents, MIN_CENTS);

    // Charge the saved payment method
    let chargeStatus = 'demo';
    if (session.paymentMethodId && process.env.STRIPE_SECRET_KEY?.startsWith('sk_')) {
      const dbRow = await db.query(`SELECT client_email, client_name FROM sessions WHERE id=$1`, [sessionId]);
      const { client_email, client_name } = dbRow.rows[0];

      // Create a customer (or look them up) and charge
      const customers = await stripe.customers.list({ email: client_email, limit: 1 });
      let customer = customers.data[0];
      if (!customer) {
        customer = await stripe.customers.create({ email: client_email, name: client_name });
      }
      await stripe.paymentMethods.attach(session.paymentMethodId, { customer: customer.id });

      const pi = await stripe.paymentIntents.create({
        amount: totalCents,
        currency: 'usd',
        customer: customer.id,
        payment_method: session.paymentMethodId,
        confirm: true,
        off_session: true,
        description: `Ask an RN — ${Math.ceil(durationSecs / 60)} min session`,
        metadata: { session_id: sessionId }
      });
      chargeStatus = pi.status;
    }

    // Update DB
    await db.query(
      `UPDATE sessions SET status='ended', ended_at=NOW(), duration_secs=$1, total_cents=$2, stripe_status=$3 WHERE id=$4`,
      [durationSecs, totalCents, chargeStatus, sessionId]
    );

    // Mark in-memory session as ended
    session.status = 'ended';
    session.durationSecs = durationSecs;
    liveSessions.delete(sessionId);

    // Notify nurse dashboard via socket
    io.to('nurse-room').emit('session:ended', { sessionId, durationSecs, totalCents });

    // Send receipt email
    const dbRow = await db.query(`SELECT client_email, client_name FROM sessions WHERE id=$1`, [sessionId]);
    if (dbRow.rows[0]) {
      await sendReceipt(dbRow.rows[0].client_email, dbRow.rows[0].client_name, durationSecs, totalCents, sessionId);
    }

    res.json({ ok: true, durationSecs, totalCents, chargeStatus });
  } catch (err) {
    console.error('End session error:', err);
    res.status(500).json({ error: 'Failed to end session' });
  }
});

// ─── REST: Get all active sessions (nurse dashboard) ─────────────────────────
app.get('/api/sessions/active', nurseAuth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, client_name, client_email, topic, started_at, status
       FROM sessions WHERE status = 'active' ORDER BY started_at ASC`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'DB error' });
  }
});

// ─── REST: Get messages for a session (nurse dashboard) ───────────────────────
app.get('/api/session/:id/messages', nurseAuth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT sender, content, sent_at FROM messages WHERE session_id=$1 ORDER BY sent_at ASC`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'DB error' });
  }
});

// ─── REST: Save nurse note ────────────────────────────────────────────────────
app.post('/api/session/:id/note', nurseAuth, async (req, res) => {
  try {
    const { content } = req.body;
    await db.query(
      `INSERT INTO nurse_notes (session_id, content) VALUES ($1, $2)
       ON CONFLICT (session_id) DO UPDATE SET content=$2, updated_at=NOW()`,
      [req.params.id, content]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'DB error' });
  }
});

// ─── REST: Earnings summary (nurse dashboard) ────────────────────────────────
app.get('/api/earnings', nurseAuth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        COUNT(*)                                    AS total_sessions,
        COALESCE(SUM(total_cents), 0)               AS total_cents,
        COALESCE(SUM(duration_secs), 0)             AS total_secs,
        COALESCE(AVG(duration_secs), 0)             AS avg_secs,
        COUNT(*) FILTER (WHERE ended_at > NOW() - INTERVAL '1 day')  AS today_sessions,
        COALESCE(SUM(total_cents) FILTER (WHERE ended_at > NOW() - INTERVAL '1 day'), 0) AS today_cents
      FROM sessions WHERE status = 'ended'
    `);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'DB error' });
  }
});

// ─── STRIPE WEBHOOK ───────────────────────────────────────────────────────────
app.post('/webhook/stripe', (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send('Webhook Error');
  }

  if (event.type === 'payment_intent.payment_failed') {
    const pi = event.data.object;
    const sessionId = pi.metadata?.session_id;
    if (sessionId) {
      io.to('nurse-room').emit('payment:failed', { sessionId, error: pi.last_payment_error?.message });
      db.query(`UPDATE sessions SET stripe_status='failed' WHERE id=$1`, [sessionId]).catch(console.error);
    }
  }

  res.json({ received: true });
});

// ─── SOCKET.IO ────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // ── Nurse joins ──
  socket.on('nurse:join', ({ password }) => {
    if (password !== NURSE_PASSWORD) {
      socket.emit('auth:error', { message: 'Invalid password' });
      return;
    }
    socket.join('nurse-room');
    socket.data.role = 'nurse';
    console.log('Nurse connected');

    // Send current active session list
    const sessions = [...liveSessions.values()].map(s => ({
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      status: s.status
    }));
    socket.emit('nurse:sessions', sessions);
  });

  // ── Client joins a session ──
  socket.on('client:join', async ({ sessionId, name }) => {
    const session = liveSessions.get(sessionId);
    if (!session) {
      socket.emit('session:error', { message: 'Session not found or expired' });
      return;
    }
    socket.join(`session:${sessionId}`);
    socket.data.sessionId = sessionId;
    socket.data.role = 'client';
    socket.data.name = name;
    session.clientSocket = socket.id;

    // Load message history from DB and send to client
    try {
      const result = await db.query(
        `SELECT sender, content, sent_at FROM messages WHERE session_id=$1 ORDER BY sent_at ASC`,
        [sessionId]
      );
      socket.emit('messages:history', result.rows);
    } catch (e) { console.error(e); }

    // Notify nurse a client connected
    io.to('nurse-room').emit('client:connected', {
      sessionId,
      name,
      socketId: socket.id,
      startedAt: session.startedAt
    });

    console.log(`Client ${name} joined session ${sessionId}`);
  });

  // ── Nurse joins a session room ──
  socket.on('nurse:join-session', ({ sessionId }) => {
    if (socket.data.role !== 'nurse') return;
    socket.join(`session:${sessionId}`);
    const session = liveSessions.get(sessionId);
    if (session) session.nurseSocketId = socket.id;
  });

  // ── Message sent (either side) ────────────────────────────────────────────
  socket.on('message:send', async ({ sessionId, content, sender }) => {
    if (!sessionId || !content?.trim()) return;

    const session = liveSessions.get(sessionId);
    if (!session || session.status !== 'active') {
      socket.emit('session:error', { message: 'Session is not active' });
      return;
    }

    const msgId = uuid();
    const sentAt = new Date();

    // Broadcast to everyone in the session room
    io.to(`session:${sessionId}`).emit('message:new', {
      id: msgId, sessionId, sender, content, sentAt
    });

    // Also push to nurse room so unread badge works across all sessions
    if (sender === 'client') {
      io.to('nurse-room').emit('message:unread', { sessionId, content, sentAt });
    }

    // Persist to DB
    try {
      await db.query(
        `INSERT INTO messages (id, session_id, sender, content, sent_at) VALUES ($1,$2,$3,$4,$5)`,
        [msgId, sessionId, sender, content.trim(), sentAt]
      );
    } catch (e) { console.error('Message save error:', e); }
  });

  // ── Typing indicator ──────────────────────────────────────────────────────
  socket.on('typing:start', ({ sessionId, sender }) => {
    socket.to(`session:${sessionId}`).emit('typing:start', { sender });
  });
  socket.on('typing:stop', ({ sessionId, sender }) => {
    socket.to(`session:${sessionId}`).emit('typing:stop', { sender });
  });

  // ── Nurse sends session summary to client ──────────────────────────────────
  socket.on('nurse:send-summary', async ({ sessionId, summary }) => {
    if (socket.data.role !== 'nurse') return;
    io.to(`session:${sessionId}`).emit('message:new', {
      id: uuid(), sessionId, sender: 'nurse',
      content: summary, sentAt: new Date(), isSystemMsg: true
    });
    try {
      await db.query(
        `INSERT INTO messages (id, session_id, sender, content) VALUES ($1,$2,'nurse',$3)`,
        [uuid(), sessionId, summary]
      );
    } catch (e) { console.error(e); }
  });

  // ── Nurse online/away status ──────────────────────────────────────────────
  socket.on('nurse:status', ({ status }) => {
    if (socket.data.role !== 'nurse') return;
    io.emit('nurse:status-update', { status });
  });

  // ── Disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const { sessionId, role, name } = socket.data || {};
    if (role === 'client' && sessionId) {
      io.to('nurse-room').emit('client:disconnected', { sessionId, name });
    }
    if (role === 'nurse') {
      console.log('Nurse disconnected');
    }
  });
});

// ─── EMAIL HELPERS ────────────────────────────────────────────────────────────
async function sendReceipt(email, name, durationSecs, totalCents, sessionId) {
  if (!process.env.SMTP_USER) return;
  const mins = Math.ceil(durationSecs / 60);
  const dollars = (totalCents / 100).toFixed(2);
  try {
    await mailer.sendMail({
      from: process.env.EMAIL_FROM,
      to: email,
      subject: 'Your Ask an RN session receipt',
      html: `
        <div style="font-family:sans-serif;max-width:520px;margin:auto;padding:32px;background:#faf7f2;border-radius:12px">
          <h2 style="font-size:22px;margin-bottom:8px">Session complete, ${name}!</h2>
          <p style="color:#4a5250;margin-bottom:24px">Thank you for chatting with Ask an RN. Here's your receipt.</p>
          <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
            <tr><td style="padding:8px 0;color:#7a8480">Session duration</td><td style="text-align:right;font-weight:600">${mins} minute${mins!==1?'s':''}</td></tr>
            <tr><td style="padding:8px 0;color:#7a8480">Rate</td><td style="text-align:right;font-weight:600">$1.50 / min</td></tr>
            <tr style="border-top:1px solid #e2ddd6"><td style="padding:12px 0;font-weight:700">Total charged</td><td style="text-align:right;font-weight:700;font-size:18px">$${dollars}</td></tr>
          </table>
          <p style="font-size:12px;color:#7a8480;line-height:1.6">
            <strong>Reminder:</strong> Ask an RN provides health education and care organization only. This is not a substitute for medical advice from your healthcare provider.<br><br>
            Session ID: ${sessionId}
          </p>
          <p style="margin-top:24px"><a href="https://yourdomain.com" style="background:#7aaf8c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600">Book another session</a></p>
        </div>
      `
    });
  } catch (e) {
    console.error('Receipt email error:', e);
  }
}

// ─── FALLBACK: serve index for SPA ────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── START ────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`Ask an RN server running on port ${PORT}`);
});
