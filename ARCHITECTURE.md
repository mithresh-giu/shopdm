# ShopDM — Phase 2 Architecture & Assessment

## 1. Existing Phase 1 Architecture Assessment

- **Frontend (`index.html`)**: Single-file vanilla HTML/CSS/JS application (*The Parcel Desk* visual identity) using `localStorage` (`shopdm_state_v1`), safe `textContent` DOM construction, GSAP 3.12.5 progressive animations (with CSS fallbacks and `prefers-reduced-motion` support), floating mobile pill navigation, and a desktop side rail.
- **Phase 1 Strengths Preserved**:
  - Zero-dependency `file://` compatibility.
  - Safe DOM building without raw HTML interpolation for user inputs.
  - Explicit UPI verification modal (`"Did you see the money in your bank or UPI app?"`) before marking `Paid`.
  - WhatsApp payment reminder (`wa.me`) builder with shop name and UPI ID.
  - 20-order monthly free-tier usage bar and gate.
- **Phase 1 Limitations Resolved in Phase 2**:
  - Data existed only in browser `localStorage` (no multi-device persistence, no auth, no multi-tenant isolation).
  - Chat extraction (`parseChatText`) relied on regex pattern matching only; screenshot upload was preview-only.
  - Subscription limit and demo Pro toggle lived purely on the client.

## 2. Phase 2 Implementation Plan

Phase 2 extends ShopDM without breaking Phase 1:
- **Dual-Mode Frontend (`index.html`)**: When opened directly via `file://` or before signing in, Phase 1 `localStorage` + pattern-matching fallback continues working. When served by the Express backend and authenticated, the frontend syncs with PostgreSQL via REST APIs and upgrades **Read chat** / **Extract from Screenshot (AI)** to the backend AI endpoints.
- **Modular Express Backend (`backend/`)**: Clean separation of config, middleware, Zod validators, services, controllers, and routes.
- **Safe LocalStorage Migration**: Authenticated sellers with existing `localStorage` orders see an in-page migration banner (`POST /api/orders/import`) using `clientOrderId` deduplication. Local orders are never deleted until the server confirms synchronization.

## 3. Database Architecture (PostgreSQL + Prisma)

Multi-tenant schema in `backend/prisma/schema.prisma`:
- **`users`**: `id` (UUID PK), `name`, `email` (unique), `password_hash` (bcrypt), `created_at`.
- **`shops`**: `id` (UUID PK), `user_id` (unique FK -> `users.id`), `shop_name`, `upi_id`, `created_at`.
- **`orders`**: `id` (UUID PK), `shop_id` (FK -> `shops.id`), `order_code`, `client_order_id` (nullable, unique per shop for migration idempotency), `customer_name`, `phone`, `product_name`, `size`, `quantity`, `total_price`, `address`, `pincode`, `payment_status` (`UNPAID` | `PAID`), `delivery_status` (`PENDING` | `PACKED` | `DELIVERED`), `source_job_id` (nullable FK -> `extraction_jobs.id`), `created_at`, `updated_at`.
- **`extraction_jobs`**: `id` (UUID PK), `shop_id` (FK -> `shops.id`), `source_type` (`TEXT` | `IMAGE`), `extraction_status` (`PENDING` | `COMPLETED` | `FAILED`), `extracted_data` (JSONB), `confidence_data` (JSONB), `error_message`, `created_at`.
- **`subscriptions`**: `id` (UUID PK), `user_id` (unique FK -> `users.id`), `plan` (`FREE` | `PRO`), `status` (`ACTIVE` | `CANCELLED` | `EXPIRED`), `started_at`, `expires_at`.

Every order, dashboard, shop, and AI job query filters by `req.auth.shopId` derived exclusively from the verified JWT session—never from client-supplied IDs.

## 4. AI Extraction Architecture

Implemented in `backend/src/services/aiService.js` with `GEMINI_API_KEY` (default `gemini-2.5-flash` vision + text) or `OPENAI_API_KEY` (`gpt-4o-mini` via `AI_PROVIDER=openai`):
- **Text Extraction (`POST /api/ai/extract-text`)**: Processes WhatsApp & Instagram DM text, including English, Tamil (`தமிழ்`), Tanglish, and informal spelling mistakes.
- **Vision Screenshot Extraction (`POST /api/ai/extract-image`)**: Accepts 1–5 PNG/JPEG/WEBP screenshots via `multer`, validates MIME + magic-byte file headers, converts to base64 for multimodal vision OCR + extraction, and **always deletes temporary files in `finally`** (plus a 15-minute orphan sweep job).
- **Guardrails**: Strict JSON schema normalization (`normalizeExtractionResult`), deterministic `missing_fields`, `ambiguous_fields`, `conflicts`, per-field `confidence` scores, `null` for missing details (never hallucinated), and original `source_text` preservation. Seller review & confirmation is always required before saving.
- **No Mock AI**: If no provider API key is configured, the backend honestly returns `503 AI_NOT_CONFIGURED`.

## 5. File-by-File Implementation Plan

- `index.html`: Preserved Phase 1 UI + added Auth modal, Migration banner, AI extraction progress/review UI, multi-screenshot upload, and cloud sync.
- `backend/package.json` & `backend/.env.example`: Runtime dependencies and documented env config.
- `backend/prisma/schema.prisma` & `backend/prisma/migrations/0001_init/migration.sql`: PostgreSQL schema and initial SQL migration.
- `backend/src/config/env.js` & `db.js`: Environment loader and Prisma client singleton.
- `backend/src/utils/errors.js` & `statusMapper.js`: AppError, async wrapper, status/phone/pincode helpers.
- `backend/src/validators/schemas.js`: Zod input validation schemas.
- `backend/src/middleware/auth.js`, `errorHandler.js`, `rateLimit.js`, `upload.js`: JWT cookie/Bearer auth, central error mapping, AI/auth rate limiting, magic-byte upload validation & retention cleanup.
- `backend/src/services/aiService.js` & `subscriptionService.js`: AI extraction pipeline & backend-enforced monthly free-tier limits.
- `backend/src/controllers/*` & `backend/src/routes/*`: Auth, Shop, Orders (+ localStorage import), Dashboard stats, and AI endpoints.
- `backend/src/app.js` & `backend/src/server.js`: Express app factory (serving APIs + root `index.html`) and server entrypoint.
- `backend/tests/*.test.js`: Automated unit and HTTP integration tests.
