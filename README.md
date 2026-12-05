# AI Chatbot with Conversation History

A full-stack AI chatbot where users sign up, log in and chat with Google Gemini. Every conversation is stored in a database, so the AI keeps context across messages and chats are still there when you come back. Each user can only see their own chats.

I built this project to learn how a frontend, a backend, a database and an external AI API work together.

**Live demo:** https://ai-chatbot-k9gi.onrender.com
> Hosted on a free plan: the first load can take about a minute, and data may reset when the server restarts.

## Screenshots

| Login | Chat |
|---|---|
| ![Login](docs/login.png) | ![Chat](docs/chat.png) |

## Features

**Accounts**
- Sign up and log in with email and password
- Passwords are stored as salted scrypt hashes, never as plain text
- Cookie-based sessions (HttpOnly, SameSite=Lax, Secure on HTTPS), 7 days
- Every chat belongs to one user; other users cannot read or change it

**Chat**
- Conversations with Google Gemini, with the full history sent on every request
- Create, rename and delete chats
- Edit a previous message and regenerate the reply (later messages are replaced)
- Read-only share links for a chat, which can be switched off again
- Markdown rendering in AI replies: lists, tables, bold text and code blocks with a Copy button

**Reliability and safety**
- Automatic retry (up to 3 attempts) when Gemini returns 503 (busy) or 429 (rate limit)
- If the AI request fails, the user message is removed so no orphan messages are left
- Rate limiting on signup, login and chat messages
- Input validation and a 4000-character message limit
- All SQL uses parameterized queries (no SQL injection)
- AI replies are sanitized with DOMPurify before being shown

## Tech stack

| Layer | Technology | Why |
|---|---|---|
| Frontend | HTML, CSS, vanilla JavaScript | No build step; shows how a browser talks to an API with `fetch` |
| Backend | Node.js, Express | Simple routing and middleware, same language as the frontend |
| Database | SQLite (`better-sqlite3`) | Zero setup, one file, still real SQL with foreign keys and transactions |
| AI | Google Gemini API | Free tier available for text models |
| Passwords | Node `crypto` (scrypt) | Built in, no extra package needed |
| Markdown | `marked` + `DOMPurify` (CDN) | Render Markdown safely |
| Hosting | Render | Runs a long-lived Node server |

## How it works

```
Browser (HTML/CSS/JS)
   │  fetch() with session cookie
   ▼
Express server (server.js)
   │  1. check the user's session
   │  2. save the user message           ┌──────────────┐
   │  3. load this chat's history  ────▶ │ SQLite       │
   │                                     │ (chatbot.db) │
   │  4. send history to Gemini          └──────────────┘
   ▼
Gemini API (Google)  ──▶  reply
   │
   ▼
Express saves the reply and returns it to the browser
```

The AI model has no memory of its own. The backend loads the whole conversation from the database and sends it with every request, which is why the database is needed.

## Project structure

```
ai-chatbot/
├── server.js        # Express app: auth, API routes, Gemini calls, rate limiting
├── db.js            # SQLite connection, table creation and small migrations
├── index.html       # Frontend: login screen, chat UI, styles and scripts
├── package.json
├── .env.example     # Template for environment variables
└── .gitignore       # Keeps .env, chatbot.db and node_modules out of Git
```

## Database schema

```
users           id, name, email (unique), password_hash, created_at
conversations   id, user_id → users.id, title, share_token (unique), created_at
messages        id, conversation_id → conversations.id, role, content, edited, created_at
sessions        token_hash (primary key), user_id → users.id, expires_at
```

- One user has many conversations; one conversation has many messages (one-to-many).
- `role` is `user` or `assistant`.
- Only the SHA-256 hash of the session token is stored, so a leaked database does not leak live sessions.
- Deleting a chat removes its messages in a single transaction.

## API reference

Routes marked **auth** need a logged-in session cookie.

| Method | Route | Auth | Description |
|---|---|---|---|
| POST | `/auth/signup` | | Create an account and log in |
| POST | `/auth/login` | | Log in |
| POST | `/auth/logout` | | Log out |
| GET | `/auth/me` | yes | Current user |
| GET | `/conversations` | yes | List my chats |
| POST | `/conversations` | yes | Create a chat |
| PATCH | `/conversations/:id` | yes | Rename a chat |
| DELETE | `/conversations/:id` | yes | Delete a chat and its messages |
| GET | `/conversations/:id/messages` | yes | Messages of a chat |
| POST | `/conversations/:id/messages` | yes | Send a message, get the AI reply |
| PUT | `/messages/:id` | yes | Edit a message and regenerate the reply |
| POST | `/conversations/:id/share` | yes | Create a read-only share link |
| DELETE | `/conversations/:id/share` | yes | Stop sharing |
| GET | `/share/:token` | | Public read-only view of a shared chat |

Example:

```
POST /conversations/1/messages
{ "content": "Explain foreign keys in simple words" }

200 OK
{ "role": "assistant", "content": "A foreign key is ..." }
```

Common errors: `400` invalid input, `401` not logged in, `404` not found (or not yours), `429` too many requests, `502` the AI request failed.

## Security notes

- Passwords: random salt per user + scrypt, compared with a timing-safe check
- Login errors are generic ("email or password is wrong") so accounts cannot be guessed
- Every conversation and message query is filtered by the logged-in user's id
- Limits: signup 5/hour per IP, login 10 per 15 minutes per IP and email, chat 20 messages/minute per user
- The Gemini API key lives only in environment variables on the server, never in the browser or in Git

## Getting started

**Requirements:** Node.js 18 or newer, and a free Gemini API key from https://aistudio.google.com

```bash
git clone https://github.com/Maheswari2776/ai-chatbot.git
cd ai-chatbot
npm install
```

Create your `.env` file (Windows: `copy .env.example .env`, macOS/Linux: `cp .env.example .env`) and add your key:

```
GEMINI_API_KEY=your_api_key_here
PORT=3000
```

Start the server and open http://localhost:3000, then sign up:

```bash
npm start
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | yes | Your Gemini API key |
| `PORT` | no | Server port (default 3000; hosting platforms set it automatically) |
| `GEMINI_MODEL` | no | Gemini model name (default `gemini-3.5-flash-lite`). Google renames and retires models, so change it here if you get a 404 |
| `SYSTEM_PROMPT` | no | Instructions that set the chatbot's personality |

## Deploying on Render

1. Push the repo to GitHub.
2. On Render, create a **Web Service** from the repo (leave Root Directory empty).
3. Build command: `npm install`. Start command: `npm start`.
4. Add `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`) under Environment Variables.

Static hosts such as Netlify are not suitable, because this app needs a Node server running all the time.

## Known limitations

- On Render's free plan the disk is temporary, so users and chats can be lost when the server restarts
- The rate limiter keeps its counters in memory, so it resets on restart and works for a single server only
- No password reset or email verification
- Replies appear all at once (no streaming)
- No automated tests yet

## Roadmap

- [ ] Move from SQLite to PostgreSQL for permanent storage
- [ ] Password reset and email verification
- [ ] Stream AI replies word by word
- [ ] Automated tests for the API
- [ ] Docker setup

## What I learned

- How the frontend, backend and database connect, and why the API key stays on the server
- Designing relational tables with foreign keys, and per-user data isolation
- Password hashing and session handling
- Handling third-party API errors with retries and clean rollback
- Debugging real issues: expired model names, rate limits, JSON errors, and a hosting platform with temporary storage

## Author

**PALURI MAHESWARI** · [GitHub](https://github.com/Maheswari2776)