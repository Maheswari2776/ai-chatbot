# AI Chatbot with History

A chatbot web app built to learn backend + database connection. Users can chat with an AI,
and every conversation is saved in a database.

## Features

- Chat with AI (Google Gemini) with full conversation history
- Multiple chats: create, rename, delete
- Edit a message and regenerate the reply
- Share a chat via a read-only link
- Markdown formatting and code blocks in replies

## Tech stack

- **Frontend:** HTML, CSS, JavaScript
- **Backend:** Node.js, Express
- **Database:** SQLite (better-sqlite3)
- **AI:** Google Gemini API

## How it works

Browser -> Express API -> SQLite (history) -> Gemini API -> SQLite (save reply) -> Browser

## Setup

1. Install dependencies:
   ```
   npm install
   ```
2. Copy `.env.example` to `.env` and add your Gemini API key:
   ```
   GEMINI_API_KEY=your_api_key_here
   PORT=3000
   ```
3. Start the server:
   ```
   npm start
   ```
4. Create a user once (the chat page uses user id 1), for example with Thunder Client or PowerShell:
   ```
   Invoke-RestMethod -Method Post -Uri http://localhost:3000/users -ContentType 'application/json' -Body '{"name":"Ravi","email":"ravi@test.com"}'
   ```
5. Open http://localhost:3000

## Known limitations

- No login yet (the page uses a fixed user id)
- SQLite is for local use; a server database like PostgreSQL would suit production
- Share links only work on the machine running the server unless deployed