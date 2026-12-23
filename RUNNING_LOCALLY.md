# How to Run KlipForge Locally

KlipForge runs locally out of the box **without requiring Docker, PostgreSQL, Redis, or MinIO**. In local development, the API automatically persists data to `apps/api/prisma/local-db.json` and stores media files in `apps/api/storage/`.

---

## 1. Prerequisites

- **Node.js** 20 or later and **npm**
- **FFmpeg & FFprobe** (`ffmpeg`, `ffprobe` on `PATH` or `/usr/local/bin/`) — used for rendering 720p/1080p video clips and thumbnails
- **Python 3** (`python3`) — used by the bundled `apps/api/bin/yt-dlp` downloader and the highlight detectors

---

## 2. Install Dependencies

Download the project and install its packages (only needed once):

```bash
git clone https://github.com/sks-666/klipforge.git
cd klipforge
npm install
```

*(Optional)* The defaults work for local use. To change a setting, create `apps/api/.env` and add only what you need, one `NAME=value` per line. For example:

```text
UNLIMITED_ACCESS=false
```

- The API reads `apps/api/.env`, not a `.env` file in the project root. Restart the API after changing it.
- Don't put a comment after a value, because it is read as part of the value.
- [`.env.example`](.env.example) lists most of the available settings.

Live clipping, tracking, banner repair and automatic memes have their own setup. See [Optional features](README.md#optional-features) and [Configuration](README.md#configuration) in the README.

---

## 3. Start the Project (2 Terminals)

Run both commands from the project root.

### Terminal 1 — Start the Backend API (`http://localhost:4000`)

```bash
npm run dev:api
```

- Runs `tsx watch src/index.ts` inside `apps/api` with automatic hot-reload.
- Verify health check: http://localhost:4000/health
- OpenAPI 3.1 spec: http://localhost:4000/open-api/v1/openapi.json

### Terminal 2 — Start the Frontend Web App (`http://localhost:5173`)

```bash
npm run dev:web
```

- Runs Vite on port `5173` and proxies `/api`, `/open-api` and `/media` requests to `http://localhost:4000` (same-origin, so no CORS setup is needed).

---

## 4. Access the App & Demo Account

Open **http://localhost:5173** in your browser.

In local dev, the app automatically logs in with the seeded demo account:

- **Email**: `demo@klipforge.ai`
- **Password**: `password123`
- **Workspace**: `Alex's Workspace` (`ws_demo`) — configured with **∞ Unlimited credits**

### Unlimited access (on by default)

A fresh install from the GitHub repo has **unlimited access out of the box**, so you don't need to configure anything:

- Every workspace (the demo one and every account you register) is put on the **Business** plan with **∞ credits**: no watermark, 4K export, and every feature unlocked (scheduling, brand kit, sharing, API access, team invites).
- This is applied when the API starts, so existing local databases are upgraded too.
- To bring back normal plans and credits (for example on a public, paid server), start the API with `UNLIMITED_ACCESS=false`.

### Accounts: register, log in, log out

| Page | What it does |
| :--- | :--- |
| `/register` | Create an account (name, email, password ≥ 8 chars with a letter and a number). You get your own workspace with unlimited access (Business plan, ∞ credits). With `UNLIMITED_ACCESS=false` it starts on the **Free** plan with 47 credits instead. |
| `/login` | Log in with email + password, or click **Continue with demo account**. |
| Avatar menu → **Log out** | Signs out and returns to `/login`. Demo auto-login stays off until you log in again. |
| `/settings/profile` | Change your name and password. |

- Every app page requires a session; signed-out visitors are sent to `/login` and returned to the page they wanted after logging in.
- Sessions are JWTs valid for 7 days (`JWT_EXPIRES_IN` on the API). An expired session redirects to `/login`.
- Passwords are stored as salted scrypt hashes. Login, registration and password changes are rate-limited (10 failed attempts per 15 minutes).
- To turn off demo auto-login entirely (e.g. on a shared server), build the web app with `VITE_DEMO_AUTOLOGIN=false`.

### Social planner (Calendar tab)

**Workspace → Calendar** is a post scheduler modelled on Metricool's Planner, with five tabs: **Calendar, List, Posts library, Autolists and Deleted posts**.

- **Sandbox accounts:** link TikTok, YouTube Shorts, Instagram Reels, LinkedIn, X or Facebook to try the planner. Posts are scheduled, published and failed like real ones, without posting anywhere. Manage accounts with the button at the top right of the planner.
- **Tokens:** OAuth tokens are encrypted at rest (AES-256-GCM with `ENCRYPTION_KEY`) and never sent to the browser.
- **Scheduling:** press **Schedule** on any finished clip in a project, or **+ Create post** / click an empty calendar slot. Every platform gets its own tab for caption, title and first comment, with live limits and validation, plus a phone preview and an **AI caption** button. Drag a card to reschedule it.
- **Times:** stored in UTC and shown in your browser's timezone (change it under ⋮ → Change timezone).
- **Publishing worker:** runs inside the API and checks every minute (`PLANNER_TICK_MS`). It publishes due posts, retries failures 3 times (after 1, 5 and 15 minutes), can't post the same target twice, fills autolist slots, and permanently removes posts deleted more than 30 days ago. Put `#fail` in a sandbox caption to test failures and Retry.
- **Monthly post limit:** 20 posts per user (`POST_QUOTA_MONTHLY`), enforced by the API. In unlimited access mode there is no limit.
- **Best-time heatmap:** uses mock engagement data from `getBestTimes()` in `apps/api/src/services/social/planner.service.ts`, ready to be replaced with real analytics.

### Publish to real accounts

TikTok, YouTube, Facebook and Instagram can publish for real. LinkedIn and X are sandbox only.

1. Register your own account at `/register`. The demo account can't connect real channels.
2. Create a developer app on the platform and add its keys to `apps/api/.env`:

   | Platform | Settings |
   | :--- | :--- |
   | TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` |
   | YouTube | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` |
   | Facebook and Instagram | `META_APP_ID`, `META_APP_SECRET` |

3. Set your own `JWT_SECRET` (at least 32 characters) and `ENCRYPTION_KEY` (exactly 64 hexadecimal characters). Run this once for each and use a different value for both:

   ```bash
   openssl rand -hex 32
   ```

   Changing `JWT_SECRET` signs everyone out. Changing `ENCRYPTION_KEY` later means reconnecting your social accounts.
4. Set the callback address. YouTube works with the default, `http://localhost:5173/api/v1/planner/oauth/youtube/callback`. TikTok and Meta need an HTTPS address in `TIKTOK_REDIRECT_URI` or `META_REDIRECT_URI`, ending in `/api/v1/planner/oauth/tiktok/callback` or `/api/v1/planner/oauth/meta/callback`.
5. Restart the API, then open **Settings → Social accounts**. It shows what is still missing and the exact callback URL to register with the platform.

Platform limits:

- **TikTok** only allows private ("Only me") posts until it has audited your app.
- **Instagram** needs a professional account linked to a Facebook Page. Photo posts also need `META_PUBLIC_MEDIA_BASE`, a public HTTPS address that serves `/media/*`.
- **YouTube** doesn't post first comments.

---

## 5. Useful Commands

| Task | Command |
| :--- | :--- |
| Start API server (port `4000`) | `npm run dev:api` |
| Start Web app (port `5173`) | `npm run dev:web` |
| Run automated API test suite | `npm test` |
| Check types | `npm run typecheck` |
| Build Web app & sync compiled JS | `npm --workspace=apps/web run build` |

The repository also has a `docker-compose.yml` for Postgres, Redis and MinIO. The app doesn't use them yet.

---

## 6. Local Storage & Troubleshooting

- **Database file**: `apps/api/prisma/local-db.json`
  - To reset accounts, projects and settings, stop the API server, delete `apps/api/prisma/local-db.json`, and run `npm run dev:api` again. This can't be undone, so copy the file first if you might need it. Media files stay on disk.
- **Media files**:
  - Source downloads & captions: `apps/api/storage/uploads/`
  - Rendered MP4 clips & JPG posters: `apps/api/storage/clips/`
- **Port already in use (`EADDRINUSE`)**:
  ```bash
  # See what is using port 4000 (API) or 5173 (web)
  lsof -nP -iTCP:4000 -sTCP:LISTEN
  lsof -nP -iTCP:5173 -sTCP:LISTEN
  ```
  Another copy of KlipForge may already be running. If you don't need that program, stop it with `kill <PID>`.
- **Frontend UI changes not reflecting**:
  - `apps/web/src` contains `.js` outputs alongside `.tsx` sources; run `npm --workspace=apps/web run build` after editing `.tsx` files so Vite picks up the updated modules.

