// server.js - Express server + all API endpoints
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

// Generate chesina images ee folder lo save avutayi
const IMAGES_DIR = path.join(__dirname, 'images');
fs.mkdirSync(IMAGES_DIR, { recursive: true });
app.use('/images', express.static(IMAGES_DIR));

// ---------- Gemini helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Gemini ni call chese common function. Busy (503) leda limit (429) aithe retry chestundi
async function callGemini(model, body, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(`${API_BASE}${model}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000),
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
  const data = await callGemini(GEMINI_MODEL, { contents });
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '(empty reply)';
}

// Text prompt nunchi image create chesi, file ga save chesi, file peru return chestundi
async function generateImage(prompt) {
  const data = await callGemini(GEMINI_IMAGE_MODEL, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  });

  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const imgPart = parts.find((p) => p.inlineData || p.inline_data);
  const inline = imgPart && (imgPart.inlineData || imgPart.inline_data);
  if (!inline) {
    throw new Error('Image raaledu (model ee prompt ni reject chesi undochu)');
  }

  const mime = inline.mimeType || inline.mime_type || 'image/png';
  const ext = mime.includes('jpeg') ? 'jpg' : 'png';
  const filename = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(IMAGES_DIR, filename), Buffer.from(inline.data, 'base64'));
  return filename;
}

// Messages delete ayinappudu vaati image files kuda delete cheyadaniki
function removeImageFiles(rows) {
  rows.forEach((r) => {
    if (r.image) fs.unlink(path.join(IMAGES_DIR, path.basename(r.image)), () => {});
  });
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

// ---------- Users ----------
app.post('/users', (req, res) => {
  const { name, email } = req.body;
  if (!name || !email) {
    return res.status(400).json({ error: 'name and email are required' });
  }
  try {
    const result = db
      .prepare('INSERT INTO users (name, email) VALUES (?, ?)')
      .run(name, email);
    res.status(201).json({ id: result.lastInsertRowid, name, email });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'email already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

// ---------- Conversations ----------
app.post('/conversations', (req, res) => {
  const { user_id, title } = req.body;
  if (!user_id) {
    return res.status(400).json({ error: 'user_id is required' });
  }
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(user_id);
  if (!user) {
    return res.status(404).json({ error: 'user not found' });
  }
  const result = db
    .prepare('INSERT INTO conversations (user_id, title) VALUES (?, ?)')
    .run(user_id, title || null);
  res.status(201).json({ id: result.lastInsertRowid, user_id, title: title || null });
});

app.get('/users/:id/conversations', (req, res) => {
  const rows = db
    .prepare('SELECT * FROM conversations WHERE user_id = ? ORDER BY created_at DESC, id DESC')
    .all(req.params.id);
  res.json(rows);
});

// RENAME: chat peru marchadam
app.patch('/conversations/:id', (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 100);
  if (!title) {
    return res.status(400).json({ error: 'title is required' });
  }
  const result = db
    .prepare('UPDATE conversations SET title = ? WHERE id = ?')
    .run(title, req.params.id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  res.json({ id: Number(req.params.id), title });
});

// DELETE CHAT
app.delete('/conversations/:id', (req, res) => {
  const id = req.params.id;
  const conv = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const images = db
    .prepare('SELECT image FROM messages WHERE conversation_id = ? AND image IS NOT NULL')
    .all(id);

  const deleteAll = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  });
  deleteAll();
  removeImageFiles(images);
  res.json({ message: 'conversation deleted' });
});

// SHARE: public read-only link create cheyadam
app.post('/conversations/:id/share', (req, res) => {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const token = conv.share_token || crypto.randomBytes(12).toString('hex');
  db.prepare('UPDATE conversations SET share_token = ? WHERE id = ?').run(token, conv.id);
  res.json({ token, url: `${req.protocol}://${req.get('host')}/share/${token}` });
});

// Sharing aapadam (link work cheyadu)
app.delete('/conversations/:id/share', (req, res) => {
  const result = db
    .prepare('UPDATE conversations SET share_token = NULL WHERE id = ?')
    .run(req.params.id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  res.json({ message: 'sharing stopped' });
});

// Shared chat page (login avasaram ledu, read-only)
app.get('/share/:token', (req, res) => {
  const conv = db
    .prepare('SELECT id, title FROM conversations WHERE share_token = ?')
    .get(req.params.token);
  if (!conv) {
    return res.status(404).send('Shared chat dorakaledu, leda sharing aapesaru.');
  }
  const msgs = db
    .prepare('SELECT role, content, image FROM messages WHERE conversation_id = ? ORDER BY id ASC')
    .all(conv.id);

  const body = msgs
    .map((m) => {
      const img = m.image
        ? `<img src="/images/${encodeURIComponent(m.image)}" style="max-width:100%;border-radius:10px;margin-top:8px;display:block">`
        : '';
      return `<div class="msg ${m.role}">${escapeHtml(m.content)}${img}</div>`;
    })
    .join('');

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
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
app.get('/conversations/:id/messages', (req, res) => {
  const rows = db
    .prepare(
      'SELECT id, role, content, image, edited, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC'
    )
    .all(req.params.id);
  res.json(rows);
});

// MAIN endpoint: user message -> save -> history load -> Gemini -> save reply -> return
app.post('/conversations/:id/messages', async (req, res) => {
  const conversationId = req.params.id;
  const content = String(req.body.content || '').trim();

  if (!content) {
    return res.status(400).json({ error: 'content is required' });
  }

  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }

  const userMsg = db
    .prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
    .run(conversationId, 'user', content);

  if (!conv.title) {
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(
      content.slice(0, 40),
      conversationId
    );
  }

  try {
    const history = db
      .prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC')
      .all(conversationId);

    const reply = await askGemini(history);

    db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)').run(
      conversationId,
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

// EDIT MESSAGE: mee message marchi, daani tarvata unna messages delete chesi, kotha AI reply techukuntam
app.put('/messages/:id', async (req, res) => {
  const content = String(req.body.content || '').trim();
  if (!content) {
    return res.status(400).json({ error: 'content is required' });
  }

  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id);
  if (!msg) {
    return res.status(404).json({ error: 'message not found' });
  }
  if (msg.role !== 'user') {
    return res.status(400).json({ error: 'mee messages matrame edit cheyagalaru' });
  }

  // Image prompts edit cheyalemu (daani tarvata image undi)
  const next = db
    .prepare('SELECT image FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT 1')
    .get(msg.conversation_id, msg.id);
  if (next && next.image) {
    return res.status(400).json({ error: 'Image prompt ni edit cheyalemu, kotha image adagandi' });
  }

  // Ee message varaku unna history + kotha text (database lo inka marchaledu)
  const history = db
    .prepare('SELECT role, content FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id ASC')
    .all(msg.conversation_id, msg.id);
  history.push({ role: 'user', content });

  try {
    const reply = await askGemini(history);

    const laterImages = db
      .prepare('SELECT image FROM messages WHERE conversation_id = ? AND id > ? AND image IS NOT NULL')
      .all(msg.conversation_id, msg.id);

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
    removeImageFiles(laterImages);

    res.json({ role: 'assistant', content: reply });
  } catch (err) {
    console.error(err.message);
    res.status(502).json({ error: 'AI request failed', details: err.message });
  }
});

// IMAGE CREATION: text prompt nunchi image
app.post('/conversations/:id/images', async (req, res) => {
  const conversationId = req.params.id;
  const prompt = String(req.body.prompt || '').trim();

  if (!prompt) {
    return res.status(400).json({ error: 'prompt is required' });
  }

  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) {
    return res.status(404).json({ error: 'conversation not found' });
  }

  const userMsg = db
    .prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
    .run(conversationId, 'user', `🎨 ${prompt}`);

  if (!conv.title) {
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(
      prompt.slice(0, 40),
      conversationId
    );
  }

  try {
    const filename = await generateImage(prompt);
    const content = `Generated image for: ${prompt}`;

    db.prepare(
      'INSERT INTO messages (conversation_id, role, content, image) VALUES (?, ?, ?, ?)'
    ).run(conversationId, 'assistant', content, filename);

    res.json({ role: 'assistant', content, image: filename });
  } catch (err) {
    console.error(err.message);
    db.prepare('DELETE FROM messages WHERE id = ?').run(userMsg.lastInsertRowid);
    res.status(502).json({ error: 'Image generation failed', details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});