# Step-by-Step Deployment Guide: MongoDB Atlas + Render (Native Node.js)

Deploy **CHATBOT2** as **ONE single native Node.js Render Web Service** connected to **ONE MongoDB Atlas database** — serving the compiled React + Vite frontend (`dist/`), Express 5 REST APIs, SSE streaming, and Socket.IO from a single public HTTPS URL (`https://your-chatbot-name.onrender.com`).

---

## Part 1 — MongoDB Atlas Setup (Steps 1–5)

### Step 1: Create a MongoDB Atlas Account
1. Visit [https://www.mongodb.com/atlas](https://www.mongodb.com/atlas) and sign up or log in.
2. Create an Organization and Project (e.g., `CHATBOT2`).

### Step 2: Create a MongoDB Cluster
1. Click **Build a Database** and choose a cluster tier (**M0 Free** for portfolio/testing, or **M10+** for dedicated production resources).
2. Select a cloud region geographically close to your Render region (e.g., `AWS / us-east-1 (N. Virginia)` to match Render's `Ohio` or `Virginia` region).
3. Name the cluster (e.g., `chatbot2-prod`) and click **Create Deployment**.

### Step 3: Create a Restricted Database User
1. In the left sidebar, open **Security → Database Access → Add New Database User**.
2. Choose **Password** authentication, enter a username (e.g., `chatbot2_app`), and generate a strong random password.
3. Under **Database User Privileges**, select **Grant Specific Privileges**:
   - Role: `readWrite`
   - Database: `chatbot`
   - *(Avoid `atlasAdmin` or cluster-wide roles.)*
4. Click **Add User** and keep the password in your password manager (never commit it to Git).

### Step 4: Configure Atlas Network Access Securely
1. Open **Security → Network Access → Add IP Address**.
2. **If using Render Paid tier with static outbound IPs:** Add only the static outbound IPs shown in Render's **Connect → Outbound** panel.
3. **If using Render Free/Starter tier (dynamic outbound IPs):** Click **Allow Access from Anywhere** (`0.0.0.0/0`) and rely on TLS (`mongodb+srv://`) + your restricted `readWrite` database user password.

### Step 5: Obtain the MongoDB Connection URI
1. Go to **Database → Connect → Drivers** (Node.js driver).
2. Copy the SRV connection string and insert your password and database name `/chatbot`:
   ```text
   mongodb+srv://chatbot2_app:<URL_ENCODED_PASSWORD>@<cluster>.mongodb.net/chatbot?retryWrites=true&w=majority
   ```
   *(If your password contains special characters like `@`, `#`, `%`, or `/`, URL-encode them first.)*

---

## Part 2 — Render Web Service Setup (Steps 6–14)

### Step 6: Open Render
Sign in at [https://dashboard.render.com](https://dashboard.render.com) with your GitHub account.

### Step 7: Connect Your GitHub Repository
Grant Render read access to your `CHATBOT2` GitHub repository.

### Step 8: Create ONE Web Service
Choose **either** Blueprint deploy (fastest) or Manual setup:
- **Blueprint (recommended):** Click **New + → Blueprint**, select `CHATBOT2` (Render reads [`render.yaml`](../render.yaml)), and proceed to Step 12.
- **Manual:** Click **New + → Web Service**, select `CHATBOT2`, and enter Steps 9–13 below.

### Step 9: Select the Native Node.js Runtime
- **Runtime / Language:** `Node` (Render automatically uses Node `22` from `.nvmrc` and `engines.node >= 20.0.0`).
- **Root Directory:** *(leave blank)*
- **Branch:** `main`

### Step 10: Enter the Build Command
```bash
npm ci && npm run build
```
This installs exact lockfile dependencies and compiles the React + Vite frontend into `dist/`.

### Step 11: Enter the Start Command
```bash
npm run server
```
This executes `node server/server.js`, binding Express 5 + Socket.IO to `0.0.0.0:$PORT` and serving `dist/` + `/api/*` + Socket.IO from one process.

### Step 12: Configure Environment Variables
Open **Environment** and add the variables from [`docs/RENDER_ENVIRONMENT_VARIABLES.md`](./RENDER_ENVIRONMENT_VARIABLES.md):
- `NODE_ENV` = `production`
- `MONGO_STARTUP_POLICY` = `fail-fast`
- `JSON_READ_FALLBACK` = `false`
- `LOG_LEVEL` = `info`
- `SHUTDOWN_TIMEOUT_MS` = `10000`
- `VECTOR_SEARCH_STRATEGY` = `auto`
- `MONGODB_URI` = *(your Atlas SRV URI from Step 5)*
- `JWT_SECRET` = *(generate a 64-char random hex string; never use a placeholder)*
- At least one AI provider key: `GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`
- Optional: `ADMIN_EMAILS`, `FRONTEND_URL`, `CORS_ORIGINS`, `METRICS_AUTH_TOKEN`, `SENTRY_DSN`

> Do **not** manually set `PORT` (Render injects it) and do **not** set `VITE_API_BASE_URL` or `VITE_SOCKET_URL`.

### Step 13: Configure the Health-Check Path
In **Settings → Health & Alerts → Health Check Path**, set:
```text
/health
```
- `GET /health` is lightweight (`200 OK`, no DB/AI calls) and keeps Render liveness checks fast.
- `GET /ready` (`200 OK` / `503`) verifies MongoDB Atlas connectivity and shutdown state.

### Step 14: Deploy the Application
Click **Create Web Service** (or **Apply** for Blueprint). Render runs `npm ci && npm run build`, starts `npm run server`, verifies `/health`, and publishes your public HTTPS URL (e.g. `https://your-chatbot-name.onrender.com`).

---

## Part 3 — Verification, Logs, Troubleshooting & Redeployment (Steps 15–18)

### Step 15: Test the Live Application
Replace `<URL>` with your Render URL:
```bash
curl -fsS <URL>/health
curl -fsS <URL>/ready
```
Then verify in your browser:
1. Open `<URL>` and refresh a nested route (e.g. `<URL>/chat/test`) — React loads cleanly (`200`).
2. Sign up, log in, and send a streaming chat message.
3. Confirm the green `1 Online` Socket.IO badge connects over `wss://`.
4. Upload a `.md`/`.txt`/`.pdf` document in **Docs** (persisted in **MongoDB Atlas GridFS**, surviving Render restarts) and ask a question to verify `[1]` citations.

### Step 16: View Render Logs
Open **Render Dashboard → Service → Logs** to inspect structured Pino JSON logs (including `requestId`, HTTP status/latency, MongoDB connection status, and startup checks — with secrets automatically redacted).

### Step 17: Troubleshoot Common Deployment Failures
- **`JWT_SECRET must be at least 32 characters`:** Generate a strong 32+ char secret in Render Environment.
- **`MongoDB connection failed under fail-fast policy`:** Verify Atlas Network Access, URL-encoded password, and `/chatbot` DB name in `MONGODB_URI`.
- **`503 Frontend build is unavailable`:** Confirm Build Command is `npm ci && npm run build`.
- **CORS or Socket.IO rejected:** Ensure `FRONTEND_URL` / `CORS_ORIGINS` match your exact `https://...` URL (or leave them unset to use Render's automatic `RENDER_EXTERNAL_URL`).
- **Free plan cold starts:** Render Free Web Services spin down after 15 minutes of inactivity (30–60s cold start on next request); upgrade to Starter/Standard for always-on availability.

### Step 18: Update and Redeploy
- **Automatic:** Push commits to `main` on GitHub — GitHub Actions CI (`ci.yml`) validates lint, Vitest + coverage, Vite build, Playwright E2E, and Gitleaks, and Render automatically builds and deploys the new commit with graceful `SIGTERM` shutdown.
- **Manual / Tag Release:** Trigger a manual deploy in the Render Dashboard or configure a Render Deploy Hook in GitHub `production` environment secret `DEPLOY_HOOK_URL` for `.github/workflows/deploy.yml`.
