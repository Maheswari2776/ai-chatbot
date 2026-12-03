// server.js - Express server + login/signup + all API endpoints
require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const express = require('express');
const db = require('./db');

const scrypt = promisify(crypto.scrypt);

const app = express();
app.set('trust proxy', 1); // Render laanti hosting proxy venuka run avutundi (https detect kosam)
app.use(express.json({ limit: '100kb' }));

const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

// AI personality. Mee peru/details ikkada marchukovachu leda .env lo SYSTEM_PROMPT pettandi
const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  'You are a friendly AI chatbot built by a student as a learning project. ' +
    'Reply in the language the user writes in (Telugu, English or Hindi). ' +
    'If someone asks who created you, say a developer built this chatbot app and the AI model underneath is Google Gemini.';

const SESSION_DAYS = 7;
const COOKIE_NAME = 'sid';
const MAX_MESSAGE_LENGTH = 4000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Simple rate limit (memory lo) ----------
// Chala sarlu try chesthe 429 istundi. Idi mee Gemini quota ni kaapadadaniki kuda
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  return false;
}
setInterval(() => hits.clear(), 60 * 60 * 1000).unref();

// ---------- Password hashing (Node built-in scrypt, extra package avasaram ledu) ----------
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored || '').split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// ---------- Sessions + cookies ----------
function parseCookies(header = '') {
  const out = {};
  header.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function setSessionCookie(req, res, value, maxAgeSec) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${req.secure ? '; Secure' : ''}`
  );
}

function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    sha256(token),
    userId,
    Date.now() + SESSION_DAYS * 86400000
  );
  setSessionCookie(req, res, token, SESSION_DAYS * 86400);
}

// Login ayina user ki matrame routes ki access istundi
function requireAuth(req, res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: 'login required' });

  const row = db
    .prepare(
      `SELECT u.id, u.name, u.email, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(sha256(token));

  if (!row || row.expires_at < Date.now()) {
    return res.status(401).json({ error: 'login required' });
  }
  req.user = { id: row.id, name: row.name, email: row.email };
  next();
}

// Ee user ki chendina conversation ni matrame istundi (itharula chats dorakavu)
function ownConversation(id, userId) {
  return db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, userId);
}

// ---------- Gemini helpers ----------
async function callGemini(model, body, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(`${API_BASE}${model}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });

    if (res.ok) return res.json();

    if ((res.status === 503 || res.status === 429) && attempt < retries) {
      await sleep(attempt * 2000);
      continue;
    }
    throw new Error(`Gemini error ${res.status}: ${await res.text()}`);
  }
}

async function askGemini(history) {
  const contents = history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const data = await callGemini(GEMINI_MODEL, {
    contents,
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
  });
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '(empty reply)';
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------- Chat page ----------
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ---------- Auth ----------
app.post('/auth/signup', async (req, res) => {
  if (rateLimited(`signup:${req.ip}`, 5, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Chala sarlu try chesaru, konchem sepu aagandi' });
  }

  const name = String(req.body.name || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'name, email, password anni kavali' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'email sariga ledu' });
  }
  if (password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: 'password 8 nunchi 200 characters undali' });
  }

  try {
    const passwordHash = await hashPassword(password);
    const result = db
      .prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)')
      .run(name, email, passwordHash);
    createSession(req, res, result.lastInsertRowid);
    res.status(201).json({ id: Number(result.lastInsertRowid), name, email });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'ee email tho already account undi' });
    }
    console.error(err.message);
    res.status(500).json({ error: 'signup failed' });
  }
});

app.post('/auth/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!email || !password) {
    return res.status(400).json({ error: 'email and password kavali' });
  }
  if (rateLimited(`login:${req.ip}:${email}`, 10, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Chala sarlu try chesaru, 15 minutes aagandi' });
  }

  try {
    const user = db
      .prepare('SELECT id, name, email, password_hash FROM users WHERE email = ?')
      .get(email);
    const ok = user ? await verifyPassword(password, user.password_hash) : false;

    if (!ok) {
      // Email leda password edi thappo cheppamu (security kosam)
      return res.status(401).json({ error: 'email leda password thappu' });
    }

    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    createSession(req, res, user.id);
    res.json({ id: user.id, name: user.name, email: user.email });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'login failed' });
  }
});

app.post('/auth/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  setSessionCookie(req, res, '', 0);
  res.json({ message: 'logged out' });
});

app.get('/auth/me', requireAuth, (req, res) => {
  res.json(req.user);
});

// ---------- Conversations (anni login user ki matrame, vaari chats matrame) ----------
app.post('/conversations', requireAuth, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 100) || null;
  const result = db
    .prepare('INSERT INTO conversations (user_id, title) VALUES (?, ?)')
    .run(req.user.id, title);
  res.status(201).json({ id: Number(result.lastInsertRowid), title });
});

app.get('/conversations', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      'SELECT id, title, share_token, created_at FROM conversations WHERE user_id = ? ORDER BY created_at DESC, id DESC'
    )
    .all(req.user.id);
  res.json(rows);
});

// RENAME
app.patch('/conversations/:id', requireAuth, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 100);
  if (!title) {
    return res.status(400).json({ error: 'title is required' });
  }
  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, conv.id);
  res.json({ id: conv.id, title });
});

// DELETE CHAT
app.delete('/conversations/:id', requireAuth, (req, res) => {
  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const deleteAll = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conv.id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(conv.id);
  });
  deleteAll();
  res.json({ message: 'conversation deleted' });
});

// SHARE: read-only public link (link unna evaraina chudagalaru, login avasaram ledu)
app.post('/conversations/:id/share', requireAuth, (req, res) => {
  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const token = conv.share_token || crypto.randomBytes(12).toString('hex');
  db.prepare('UPDATE conversations SET share_token = ? WHERE id = ?').run(token, conv.id);
  res.json({ token, url: `${req.protocol}://${req.get('host')}/share/${token}` });
});

app.delete('/conversations/:id/share', requireAuth, (req, res) => {
  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  db.prepare('UPDATE conversations SET share_token = NULL WHERE id = ?').run(conv.id);
  res.json({ message: 'sharing stopped' });
});

app.get('/share/:token', (req, res) => {
  const conv = db
    .prepare('SELECT id, title FROM conversations WHERE share_token = ?')
    .get(req.params.token);
  if (!conv) {
    return res.status(404).send('Shared chat dorakaledu, leda sharing aapesaru.');
  }
  const msgs = db
    .prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC')
    .all(conv.id);

  const body = msgs
    .map((m) => `<div class="msg ${m.role}">${escapeHtml(m.content)}</div>`)
    .join('');

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(conv.title || 'Shared chat')}</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #f3f4f6; color: #111827; }
    .wrap { max-width: 720px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .note { color: #6b7280; font-size: 13px; }
    .msg { max-width: 80%; padding: 10px 14px; border-radius: 14px; line-height: 1.5; white-space: pre-wrap; word-wrap: break-word; }
    .msg.user { align-self: flex-end; background: #2563eb; color: #fff; }
    .msg.assistant { align-self: flex-start; background: #fff; border: 1px solid #e5e7eb; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>${escapeHtml(conv.title || 'Shared chat')}</h1>
    <div class="note">Shared chat (read-only)</div>
    ${body}
  </div>
</body>
</html>`);
});

// ---------- Messages ----------
app.get('/conversations/:id/messages', requireAuth, (req, res) => {
  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const rows = db
    .prepare(
      'SELECT id, role, content, edited, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC'
    )
    .all(conv.id);
  res.json(rows);
});

// MAIN endpoint: user message -> save -> history load -> Gemini -> save reply -> return
app.post('/conversations/:id/messages', requireAuth, async (req, res) => {
  const content = String(req.body.content || '').trim();
  if (!content) {
    return res.status(400).json({ error: 'content is required' });
  }
  if (content.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `message ${MAX_MESSAGE_LENGTH} characters lopala undali` });
  }

  const conv = ownConversation(req.params.id, req.user.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  if (rateLimited(`chat:${req.user.id}`, 20, 60 * 1000)) {
    return res.status(429).json({ error: 'Chala vegam ga pamputunnaru, konchem aagandi' });
  }

  const userMsg = db
    .prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
    .run(conv.id, 'user', content);

  if (!conv.title) {
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(content.slice(0, 40), conv.id);
  }

  try {
    const history = db
      .prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC')
      .all(conv.id);

    const reply = await askGemini(history);

    db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)').run(
      conv.id,
      'assistant',
      reply
    );
    res.json({ role: 'assistant', content: reply });
  } catch (err) {
    console.error(err.message);
    db.prepare('DELETE FROM messages WHERE id = ?').run(userMsg.lastInsertRowid);
    res.status(502).json({ error: 'AI request failed', details: err.message });
  }
});

// EDIT MESSAGE: mee message marchi, daani tarvata unna messages delete chesi, kotha AI reply
app.put('/messages/:id', requireAuth, async (req, res) => {
  const content = String(req.body.content || '').trim();
  if (!content) {
    return res.status(400).json({ error: 'content is required' });
  }
  if (content.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `message ${MAX_MESSAGE_LENGTH} characters lopala undali` });
  }

  // Ee message ee user di aithe matrame dorukutundi
  const msg = db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND c.user_id = ?`
    )
    .get(req.params.id, req.user.id);
  if (!msg) {
    return res.status(404).json({ error: 'message not found' });
  }
  if (msg.role !== 'user') {
    return res.status(400).json({ error: 'mee messages matrame edit cheyagalaru' });
  }
  if (rateLimited(`chat:${req.user.id}`, 20, 60 * 1000)) {
    return res.status(429).json({ error: 'Chala vegam ga pamputunnaru, konchem aagandi' });
  }

  const history = db
    .prepare('SELECT role, content FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id ASC')
    .all(msg.conversation_id, msg.id);
  history.push({ role: 'user', content });

  try {
    const reply = await askGemini(history);

    // AI reply success aithe matrame database marchutam, appudu data kolpovadu
    const save = db.transaction(() => {
      db.prepare('UPDATE messages SET content = ?, edited = 1 WHERE id = ?').run(content, msg.id);
      db.prepare('DELETE FROM messages WHERE conversation_id = ? AND id > ?').run(
        msg.conversation_id,
        msg.id
      );
      db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)').run(
        msg.conversation_id,
        'assistant',
        reply
      );
    });
    save();

    res.json({ role: 'assistant', content: reply });
  } catch (err) {
    console.error(err.message);
    res.status(502).json({ error: 'AI request failed', details: err.message });
  }
});

// Anni errors ki JSON answer (HTML stack trace kaadu)
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});