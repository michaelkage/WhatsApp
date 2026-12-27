# WhatsApp AI Assistant

A private WhatsApp assistant built with Baileys, Fastify, Neon PostgreSQL and a separate React dashboard. New chats default to **DRAFT_ONLY**: AI suggestions are saved for your approval and are never sent automatically. **AUTO_REPLY** must be enabled per chat.

## Architecture

- `backend/`: Node.js 22+, TypeScript, Fastify, Baileys 7.3.1, Drizzle ORM 0.45.4 and Neon.
- `frontend/`: independent React/Vite static app. It does not run inside the API process.
- Vercel AI SDK 7 with Google, OpenAI and Anthropic provider adapters.
- WhatsApp credentials and Signal keys are stored in `baileys_auth` in Neon. No Baileys auth files are written to disk.
- Messages are deduplicated by WhatsApp message ID and retained for seven days.
- AI calls are concurrency-limited; prompt context is bounded and treated as untrusted data. The selected provider key is validated at startup.
- AI activity is recorded in `ai_activity`; model/provider metadata is stored with outputs.

## Local setup

1. Create a Neon project/database and copy its **pooled** connection string (hostname includes `-pooler`) into `backend/.env` as `DATABASE_URL`.
2. Copy the root `.env.example` to `backend/.env`. Set long random values for `APP_API_KEY` and `CRON_SECRET`; configure the API key for your selected AI provider.
3. Install dependencies and apply the versioned SQL migrations:

   ```bash
   cd backend
   npm install
   npm run db:setup
   npm run dev
   ```

   The migration runner records applied files in `schema_migrations` and safely skips them on later runs.

4. In another terminal:

   ```bash
   cd frontend
   npm install
   # optional: set VITE_BACKEND_URL=http://localhost:3000 in frontend/.env
   npm run dev
   ```

5. Open the Vite URL, enter the backend URL and `APP_API_KEY`, then link WhatsApp by scanning the QR code or requesting a pairing code once the QR state appears.

## Render deployment

Deploy two independent services from this repository:

### Backend Web Service

- Root directory: `backend`
- Runtime: Node 22
- Region: Ohio (near the selected Neon database region, AWS us-east-2)
- Compute plan: Free web service (512 MB RAM)
- Build command: `npm install && npm run build`
- Start command: `npm start` (V8 heap capped at 160 MB)
- Health check path: `/health`
- Auto-deploy: after GitHub checks pass

Set these environment variables in Render (never commit real values):

- `NODE_ENV=production`
- `DATABASE_URL`: Neon pooled connection string
- `APP_API_KEY`: long random secret (at least 24 characters)
- `CRON_SECRET`: a different long random secret
- `FRONTEND_ORIGIN`: exact deployed static-site origin
- `AI_PROVIDER=google`, `AI_MODEL=gemini-2.5-flash`
- `GOOGLE_GENERATIVE_AI_API_KEY`: provider key
- `WHATSAPP_ENABLED=true`
- `LOG_LEVEL=warn`

### Frontend Static Site

- Root directory: `frontend`
- Build command: `npm install && npm run build`
- Publish directory: `dist`
- Set `VITE_BACKEND_URL` to the backend service URL.
- Auto-deploy: after GitHub checks pass.

The frontend stores the backend URL and API key in browser localStorage. Treat the dashboard as private; do not publish the API key or share browser access. Use HTTPS for both services.

## Uptime and scheduled summaries

- Add the backend `/health` URL to UptimeRobot with a 10-minute interval. The response includes the WhatsApp connection state.
- Add a daily cron job (for example, cron-job.org) calling `POST https://YOUR-BACKEND/api/cron/daily-digest`.
- Add request header `x-cron-secret: YOUR_CRON_SECRET`.
- The daily endpoint summarizes groups with at least five unsummarized messages from the last 24 hours, then removes messages older than seven days.

**Hosting note:** periodic health checks can reduce idle spin-down, but free hosting does not guarantee an always-on WhatsApp WebSocket. Reconnect is automatic after ordinary disconnects; a Render restart still interrupts the session briefly. The V8 heap cap is not a guarantee of total process RSS.

## AI providers

Set `AI_PROVIDER` to `google`, `openai` or `anthropic`, set `AI_MODEL`, and provide the matching API key. Only the selected provider key is needed. The default is Gemini 2.5 Flash.

## API

All endpoints except `GET /health` and the cron endpoint require `Authorization: Bearer APP_API_KEY`.

- `GET /health`
- `GET /api/whatsapp/status`
- `POST /api/whatsapp/connect`
- `POST /api/whatsapp/pair-code` — `{ "phoneNumber": "234..." }`
- `POST /api/whatsapp/logout`
- `GET /api/chats`
- `PATCH /api/chats/:jid` — `replyMode`, `autoSummaryThreshold`, `customPrompt`
- `POST /api/chats/:jid/read`
- `GET /api/chats/:jid/messages`
- `POST /api/chats/:jid/summarize`
- `GET /api/outputs?type=DRAFT&status=PENDING`
- `POST /api/outputs/:id/send` — optional `editedContent`
- `POST /api/outputs/:id/regenerate`
- `POST /api/outputs/:id/dismiss`
- `GET /api/activity`
- `POST /api/cron/daily-digest` — `x-cron-secret` header

## Safety and operational notes

- The listener ignores status broadcasts, messages from the account owner, non-text messages and messages older than two minutes for reply generation.
- Group summaries can still include text messages from the owner.
- `IGNORE` stores eligible text messages for context/summary but never generates a reply.
- Automatic replies send only after an explicit per-chat `AUTO_REPLY` setting.
- Baileys is an unofficial WhatsApp Web client. Use it in accordance with WhatsApp's terms and understand that unofficial clients can be restricted. This project is intended for a personal account.
- Keep AI prompts and message content private. Never put Neon or AI provider keys in the frontend.
