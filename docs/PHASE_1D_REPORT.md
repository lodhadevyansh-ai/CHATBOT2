# CHATBOT2-MAIN – PHASE 1D REPORT
## MongoDB Models, Repositories, and Startup/Readiness Hardening

Date: 2026-12-01  
Baseline reference: `AUDIT.md §10.4`, `UPGRADE_ROADMAP.md`, `docs/PHASE_1A_REPORT.md`, `docs/PHASE_1B_REPORT.md`, `docs/PHASE_1C_REPORT.md`

---

## 1. Tasks Completed and Deferred

| Task | Status | Summary |
|---|---|---|
| **1D.1** (`DB-01`, `DB-05`) | Completed | Defined/extended all 8 Mongoose models per `AUDIT.md §10.4` (`User`, `Conversation`, `Message`, `Attachment`, `Memory`, `AnalyticsEvent`, `PasswordResetToken`, `RefreshToken`) with explicit schemas, constraints, ownership fields, unique/text/TTL indexes, and GridFS attachment byte storage. |
| **1D.2** (`DB-05`, `SEC-11`) | Completed | Created 8 user-scoped repository modules + shared `E11000` duplicate-key error translator (`DuplicateKeyError`), wired `MemoryRepo` into `memoryService.js` (keeping existing fallback behavior), and enabled `mongoose.set('sanitizeFilter', true)` centrally in `server/db/mongo.js`. |
| **1D.3** (`DB-06`, `SEC-22`) | Completed | Implemented explicit startup policy (`MONGO_STARTUP_POLICY`: `fail-fast` default in production, `degraded` default in dev/test), removed `getMongoStatus().uri` and all URI/credential logging, added `GET /api/ready` readiness endpoint distinct from `GET /api/health` liveness, and verified connect/fail/disconnect transitions. |

No Phase 1D tasks were deferred.

---

## 2. Model Schemas and Indexes (`AUDIT.md §10.4`)

| Model | File | Key Fields | Indexes |
|---|---|---|---|
| `User` | `server/models/User.js` | `username` (lowercase, trimmed, 3–50), `email` (lowercase, regex), `passwordHash`, `role` (`user`/`admin`), `tokenVersion`, `lastLoginAt`, `legacyId` (optional, for Phase 1E migration), `timestamps` | unique `{ email: 1 }`, unique `{ username: 1 }`, sparse unique `{ legacyId: 1 }` |
| `PasswordResetToken` | `server/models/PasswordResetToken.js` | `userId` (`ObjectId` ref `User`), `tokenHash`, `expiresAt`, `attempts`, `usedAt`, `timestamps` | TTL `{ expiresAt: 1 }` (`expireAfterSeconds: 0`), `{ userId: 1 }` |
| `Conversation` | `server/models/Conversation.js` | `userId` (`ObjectId` ref `User`), `title`, `messageCount`, `lastMessageAt`, `legacyId`, `timestamps` | `{ userId: 1, updatedAt: -1 }`, text `{ title: 'text' }`, sparse unique `{ legacyId: 1 }` |
| `Message` | `server/models/Message.js` | `conversationId` (`ObjectId` ref `Conversation`), `userId` (`ObjectId` ref `User`), `role` (`user`/`assistant`/`system`), `content`, `attachmentIds` (`[ObjectId]` ref `Attachment`), `provider`, `model`, `latencyMs`, `usage{prompt,completion}`, `timestamps` | `{ conversationId: 1, createdAt: 1 }`, `{ userId: 1, createdAt: -1 }`, text `{ content: 'text' }` |
| `Attachment` | `server/models/Attachment.js` | `userId` (`ObjectId` ref `User`), `name`, `mimeType`, `size`, `storageRef` (GridFS file ID), `storageBackend` (`gridfs`), `extractedText`, `timestamps` | `{ userId: 1, createdAt: -1 }` |
| `Memory` (extended) | `server/models/Memory.js` | Preserved `userId` (String, backward compatible with `memoryService.js` & legacy UUIDs), `key`, `value`, `category`, `rawText`; added `source` (`manual`/`extracted`/`migrated`), `confidence` (0–1), `lastUsedAt`, `timestamps` | `{ userId: 1 }`, unique `{ userId: 1, key: 1 }` |
| `AnalyticsEvent` | `server/models/AnalyticsEvent.js` | `userId` (nullable `ObjectId` ref `User`), `guestSessionId`, `type` (`message`/`signup`/`feature`/`error`), `provider`, `model`, `command`, `feature`, `language`, `latencyMs`, `status`, `timestamps` | `{ createdAt: -1 }`, `{ type: 1, createdAt: -1 }` |
| `RefreshToken` | `server/models/RefreshToken.js` | `userId` (`ObjectId` ref `User`), `tokenHash`, `expiresAt`, `revokedAt`, `userAgent`, `timestamps` | TTL `{ expiresAt: 1 }` (`expireAfterSeconds: 0`), `{ userId: 1 }`, unique `{ tokenHash: 1 }` |

**Attachment storage decision:** Binary bytes are stored in **MongoDB GridFS** (`mongoose.mongo.GridFSBucket`, bucket `attachments`), with only metadata + `storageRef` (GridFS ObjectId) stored in `Attachment` documents. This requires zero external infrastructure or dependencies and eliminates base64 document bloat.

**Compatibility note vs `AUDIT.md §10.4`:**
- `Memory.userId` remains `String` for backward compatibility with existing `memoryService.js` and JSON UUIDs until Phase 1E migration maps legacy IDs.
- `User` and `Conversation` include an optional sparse-unique `legacyId` field specifically to support Phase 1E.1 idempotent JSON-to-MongoDB migration.

---

## 3. Repository Modules (`server/repositories/`)

- `errors.js` — `DuplicateKeyError`, `RepositoryError`, `translateMongoError(err)` (translates MongoDB `E11000`/`E11001` into field-aware errors).
- `UserRepo.js` — `create`, `findById`, `findByEmail`, `findByUsername`, `findByLoginIdentifier`, `updateLastLogin`, `updatePassword`, `incrementTokenVersion`, `deleteById`, `countAll`, `listSummary`.
- `ConversationRepo.js` — user-scoped `create`, `findByIdForUser`, `listByUser`, `renameForUser`, `touchOnNewMessage`, `deleteForUser`, `deleteAllForUser`.
- `MessageRepo.js` — user-scoped `create`, `listByConversationForUser`, `deleteByConversationForUser`, `deleteAllForUser`.
- `AttachmentRepo.js` — user-scoped GridFS `uploadAndCreate`, `findByIdForUser`, `readBytesForUser`, `listByUser`, `deleteForUser`, `deleteAllForUser`.
- `MemoryRepo.js` — user-scoped `listByUser`, `upsertForUser`, `touchLastUsed`, `deleteByIdForUser`, `clearForUser` (wired into `server/services/memoryService.js`).
- `AnalyticsEventRepo.js` — `record`, `queryByRange`, `deleteAll`.
- `PasswordResetTokenRepo.js` — `create`, `findActiveByUserId`, `incrementAttempts`, `markUsed`, `deleteAllForUser`.
- `RefreshTokenRepo.js` — `create`, `findActiveByHash`, `revokeByHash`, `revokeAllForUser`, `deleteAllForUser`.
- `index.js` — barrel export.

Trusted server-side comparison operators (`$gt`, `$gte`, `$in`) are wrapped with `mongoose.trusted(...)` so global `mongoose.set('sanitizeFilter', true)` remains enforced against untrusted client operator objects while server-constructed range queries work cleanly.

---

## 4. MongoDB Startup & Readiness Policy

- **Startup policy (`MONGO_STARTUP_POLICY`):**
  - `production` defaults to **`fail-fast`**: if `connectDB()` fails, `server.js` logs a safe error (no URI/credentials) and exits non-zero rather than serving broken traffic.
  - `development` and `test` default to **`degraded`**: because Phase 1E has not yet migrated JSON routes to MongoDB, local development without a running `mongod` starts in explicit `mode: 'degraded'` with `/api/ready` returning `503 not_ready`.
- **Credential & URI redaction (`SEC-22`):** `getMongoStatus().uri` was removed; neither status endpoints nor logs include `MONGODB_URI`, hostnames, usernames, or passwords.
- **Liveness vs Readiness:**
  - `GET /api/health` → liveness (`200 { status: 'ok', time, realtime }`).
  - `GET /api/ready` → readiness (`200 { status: 'ready', database }` when connected; `503 { status: 'not_ready', database }` when degraded/disconnected).

---

## 5. Files Added or Changed

**Created (20 files):**
- `server/models/{User,PasswordResetToken,Conversation,Message,Attachment,AnalyticsEvent,RefreshToken}.js` (7 new models)
- `server/repositories/{errors,UserRepo,ConversationRepo,MessageRepo,AttachmentRepo,MemoryRepo,AnalyticsEventRepo,PasswordResetTokenRepo,RefreshTokenRepo,index}.js` (10 files)
- `tests/helpers/ephemeralMongo.js`
- `tests/mongoModelsAndRepos.test.js`
- `docs/PHASE_1D_REPORT.md`

**Modified (7 files):**
- `server/models/Memory.js`
- `server/db/mongo.js`
- `server/config/index.js`
- `server/services/memoryService.js`
- `server/server.js`
- `.env.example`
- `tests/helpers/testServer.js`
- `UPGRADE_ROADMAP.md`

---

## 6. Tests Executed and Actual Results

Integration tests ran against a **real ephemeral local MongoDB 8.3 instance** (`tests/helpers/ephemeralMongo.js` with an isolated temporary `--dbpath`, cleaned up on exit):

| Check | Exit Code | Result |
|---|---|---|
| `npm test` (`node tests/run-tests.js`) | `0` | **PASS** — 8 suites, 52/52 tests passed (6 new real-MongoDB integration tests; 0 failed, 0 skipped) |
| `npm run lint` (`eslint .`) | `0` | **PASS** — 0 errors, 0 warnings |
| `npm run build` (`vite build`) | `0` | **PASS** — 89 modules, built in 1.24s |
| `git diff -- server/data` | `0` | **PASS** — `db.json` and `analytics.json` untouched |

---

## 7. Known Limitations and Unresolved Risks

- Routes (`/api/auth`, `/api/chat/conversations`, `/api/analytics`) still persist to `server/data/*.json` until Phase 1E migration and cut-over.
- `tests/mongoModelsAndRepos.test.js` requires a local `mongod` binary (present on this machine at MongoDB Server 8.3; CI in Phase 7 should provide a MongoDB service container or `MONGOD_PATH`).
- `server/data/` remains tracked in Git until Phase 1E.4.

---

## 8. Scope Confirmation

**Confirmed:** JSON data migration (`server/data/*.json`), route cut-over to MongoDB, shadow period, deletion service, and Git history cleanup were **not** performed in Phase 1D. Those remain in Phase 1E.
