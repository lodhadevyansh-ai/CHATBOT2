# CHATBOT2-MAIN – PHASE 1E REPORT
## JSON to MongoDB Migration, Cut-Over, Cascading Account Deletion & Git Security

Date: 2026-12-01  
Baseline reference: `AUDIT.md`, `UPGRADE_ROADMAP.md`, `docs/PHASE_1D_REPORT.md`

---

## 1. Files Created, Modified, and Removed

### Created
- `server/scripts/migrate-json-to-mongo.js` — Idempotent JSON-to-MongoDB migration CLI & module supporting `--dry-run`, `--execute`, and `--verify`.
- `server/db/jsonFallback.js` — Strictly read-only JSON fallback reader (only active when `JSON_READ_FALLBACK=true`; never writes JSON).
- `server/services/accountDeletionService.js` — Central cascading account deletion service (MongoDB transaction with standalone fallback + GridFS blob cleanup).
- `tests/migrationAndDeletion.test.js` — 4 end-to-end integration tests against real ephemeral MongoDB 8.3 covering dry-run, idempotent migration, GridFS attachments, memory deduplication, verification, read-only fallback, and cascading account deletion.
- `docs/PHASE_1E_REPORT.md` — This report.

### Modified
- `server/models/{Message,Attachment,AnalyticsEvent}.js` — Added optional sparse-unique `legacyId` for deterministic migration idempotency.
- `server/repositories/UserRepo.js` — Added `findByLegacyId` and legacy UUID fallback in `findById`.
- `server/repositories/AnalyticsEventRepo.js` — Added `deleteAllForUser` for cascading account deletion.
- `server/config/index.js` — Added `jsonReadFallback` (`JSON_READ_FALLBACK`, default `false`).
- `server/middleware/requireAuth.js` & `optionalAuth.js` — Async MongoDB `UserRepo` lookup with optional read-only JSON fallback.
- `server/socket/index.js` — Awaited async `resolveAuthenticatedUser` in `io.use` and `user:authenticate`.
- `server/routes/auth.js` — Cut over completely to MongoDB (`UserRepo`, `PasswordResetTokenRepo`, `AccountDeletionService`, `DuplicateKeyError`).
- `server/routes/chat.js` — Cut over conversations, messages, GridFS attachments, and search to MongoDB with optional read-only JSON fallback on reads.
- `server/services/memoryService.js` — Cut over to MongoDB-only writes (`MemoryRepo`); removed uncontrolled JSON dual-write; optional read-only fallback on reads.
- `server/services/analyticsService.js` & `server/routes/analytics.js` — Cut over analytics tracking, dashboard aggregation, and reset to MongoDB (`AnalyticsEventRepo` + `UserRepo`); eliminated `analytics.json` writes.
- `.env.example` — Documented `JSON_READ_FALLBACK=false`.
- `.gitignore` — Added `server/data/` ignore rule.
- `tests/run-tests.js`, `tests/helpers/testServer.js`, `tests/{auth,conversations,memory,mongoModelsAndRepos,security,socket}.test.js` — Upgraded test runner to start a shared ephemeral MongoDB 8.3 instance so all 9 test suites run against real MongoDB.
- `UPGRADE_ROADMAP.md` — Updated Phase 1E task status accurately.

### Removed
- `server/db.js` — Removed obsolete synchronous JSON read/write database module after verifying zero remaining references across `server/`, `src/`, and `tests/`.

---

## 2. Migration Architecture (`server/scripts/migrate-json-to-mongo.js`)

- **`--dry-run`:** Reads `db.json` and `analytics.json` without modifying MongoDB; reports `sourceCounts`, `targetCounts`, `invalid`, `duplicates`, `missingReferences`, and `unmigratable`.
- **`--execute --backup-dir=<path>`:** Refuses to run without a verified SHA-256 backup match; performs idempotent upserts keyed by `legacyId` / `email` / `{ userId, key }`, decodes base64 attachments into MongoDB GridFS (`attachments` bucket), deduplicates memories by retaining the newest valid `updatedAt`, and preserves original `createdAt`/`updatedAt` and message ordering.
- **`--verify`:** Cross-checks all valid source users, conversations, messages, GridFS blob existence (`attachments.files`), memories, and analytics events against MongoDB and exits non-zero if any diff is found.

---

## 3. Source Record Counts (Actual `server/data/` Dry-Run)

Executed read-only `--dry-run` against the repository's actual `server/data/`:

| Entity | Source Count | Invalid | Duplicates | Notes |
|---|---:|---:|---:|---|
| Users (`db.json`) | 3 | 0 | 0 | All 3 valid and migratable |
| Conversations (`db.json`) | 0 | 0 | 0 | None present |
| Messages (`db.json`) | 0 | 0 | 0 | None present |
| Attachments (`db.json`) | 0 | 0 | 0 | None present |
| Memories (`db.json`) | 9 | 0 | 0 | 7 reference non-user legacy test IDs (`test_user`, `test_user2`, `devyansh_user`, `user_123`) flagged in `missingReferences.memories` |
| Analytics (`analytics.json`) | 9 days / 61 events | 0 | 0 | Migratable into idempotent `AnalyticsEvent` records |

*Note: Live execution against your local MongoDB (`mongodb://127.0.0.1:27017/chatbot`) was NOT performed automatically because `mongod` is not running as a service on port 27017. Run the verified CLI command below once your MongoDB service is started.*

---

## 4. Verified Backup Location (Outside Git Repository)

- **Backup path:** `C:\Users\lodha\.gemini\antigravity\brain\e631bf62-a712-4578-8042-5aea2db3e4e1\scratch\backups\chatbot2-data-20261130-225744`
- **SHA-256 verified:** `db.json` (4,344 B) and `analytics.json` (3,197 B) match originals byte-for-byte.

---

## 5. Cut-Over Procedure (For Your Local / Production MongoDB)

1. Start MongoDB (`mongod` or Atlas URI in `.env`).
2. Run dry-run and review output:
   ```powershell
   node server/scripts/migrate-json-to-mongo.js --dry-run
   ```
3. Execute migration against the verified backup:
   ```powershell
   node server/scripts/migrate-json-to-mongo.js --execute --backup-dir="C:\Users\lodha\.gemini\antigravity\brain\e631bf62-a712-4578-8042-5aea2db3e4e1\scratch\backups\chatbot2-data-20261130-225744"
   ```
4. Verify zero diffs:
   ```powershell
   node server/scripts/migrate-json-to-mongo.js --verify
   ```
5. Keep `JSON_READ_FALLBACK=false` (default) so MongoDB is the single source of truth.

---

## 6. Account Deletion Cascade (`server/services/accountDeletionService.js`)

`DELETE /api/auth/delete-account` now calls `AccountDeletionService.deleteAccount(user._id)`, which removes:
- `User`
- `Conversation`
- `Message`
- `Attachment` metadata **and** corresponding GridFS blobs in `attachments.files` / `attachments.chunks`
- `Memory` (both `ObjectId` string and `legacyId` if present)
- `PasswordResetToken`
- `RefreshToken`
- User-linked `AnalyticsEvent`

Uses a MongoDB session transaction on replica sets and falls back safely to ordered, retry-safe deletion on standalone MongoDB instances without leaving orphaned GridFS files or affecting unrelated users.

---

## 7. Git Hygiene & History Purge Procedure (Task 1E.4 — Awaiting Your Approval)

- `server/data/` has been added to `.gitignore`.
- Because sandbox restrictions prevent writing `.git/index.lock`, run this command locally before committing to untrack `server/data/*.json` while keeping your local files on disk:
  ```powershell
  git rm --cached server/data/db.json server/data/analytics.json
  ```
- **Destructive Git History Purge (DO NOT RUN until you create a full separate repo backup and confirm you want to rewrite history):**
  1. Create a mirror backup outside the repo:
     ```powershell
     git clone --mirror https://github.com/lodhadevyansh-ai/CHATBOT2.git ..\CHATBOT2-mirror-backup.git
     ```
  2. Install `git-filter-repo` (`pip install git-filter-repo`) and purge `server/data/`:
     ```powershell
     git filter-repo --invert-paths --path server/data/
     ```
  3. **Consequences:** Rewrites all commit SHAs touching `server/data/`; requires force-pushing (`git push --force --all` and `git push --force --tags`); any collaborator/clone must re-clone.
  4. **Stopped here — awaiting your explicit approval before any history rewrite or force-push.**

---

## 8. Secret Rotation & Account Recovery Procedure (Task 1E.4C)

1. Generate a new 32-byte random `JWT_SECRET` (never print or commit it):
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. Update `JWT_SECRET` in your local `.env` and production environment variables, then restart the backend.
   - Rotating `JWT_SECRET` immediately invalidates all previously issued JWTs.
3. For the 3 existing accounts whose password hashes were previously committed in `server/data/db.json`:
   - Have each user initiate a password reset via `POST /api/auth/forgot-password` → `POST /api/auth/reset-password` (which stores a new bcrypt hash and increments `tokenVersion`).
   - Do **not** auto-reset passwords without user-controlled recovery.

---

## 9. Test, Lint, and Build Results

| Check | Exit Code | Result |
|---|---|---|
| `npm test` (`node tests/run-tests.js`) | `0` | **PASS** — 9 suites, 56/56 tests passed against real ephemeral MongoDB 8.3 (0 failed, 0 skipped) |
| `npm run lint` (`eslint .`) | `0` | **PASS** — 0 errors, 0 warnings |
| `npm run build` (`vite build`) | `0` | **PASS** — 89 modules, built in 1.34s |

---

## 10. Remaining Risks & Incomplete Tasks

- **Pending your manual execution / approval:**
  1. Run `git rm --cached server/data/db.json server/data/analytics.json` before committing.
  2. Start your local/production MongoDB and run `--execute` + `--verify` to populate your live database.
  3. Approve and execute `git filter-repo` history purge + secret rotation (`JWT_SECRET`) + password resets for the 3 legacy accounts.
- **Optional Task 1E.5** (scheduled `mongodump` script) remains deferred.
- **Phase 2+** has not been started.
