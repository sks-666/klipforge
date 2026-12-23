# KlipForge

KlipForge turns long videos and live streams into short, captioned clips. You can find highlights, edit them on a multi-track timeline, and schedule them to social platforms from a web app that runs on your own computer.

It starts without Docker or a database server: data is kept in a local JSON file and media stays on disk.

## Features

### Clip long videos
- Paste a video link or upload a file, then follow progress live.
- Get ranked clips with scores, including detectors for football goals and gunfights.
- Reframe for vertical video, burn in animated captions and add a hook headline.
- Rename, filter, share and bulk-delete projects. Permanent deletion shows the disk space it will free first.

### Clip live streams
- Paste a public YouTube, Twitch or Kick live link, or a direct HLS (`.m3u8`) URL.
- Save the last 15, 30 or 60 seconds while you watch.
- Or auto-save matching moments: intense fights, funny reactions, or a word or phrase that is spoken or shown on screen.
- Sessions run for up to four hours. Private, encrypted and DRM-protected streams aren't supported.

### Edit on a timeline
- Split, trim, roll, slip and slide, with J-cuts, L-cuts, transitions, speed ramps and nested clips.
- Add B-roll, overlays, lower thirds, chroma key and animated masks.
- **Tap to track** follows a person or object using models that run on your computer.
- Sync multicam angles by audio, develop RAW stills or DNG sequences, and grade with `.cube` LUTs.
- Detect and repair on-screen banners locally.
- Export H.264, HEVC, DNxHR, ProRes or WAV, plus EDL, Final Cut XML, Premiere XML, OTIO and AAF for other editors.

See the [editor guide](EDITOR.md) for the full workflow and its limits.

### Make memes
- Choose a format such as POV, versus, expectation vs reality, ranking or freeze and replay, and write your own lines.
- With an OpenAI API key, **auto** looks at gameplay frames and suggests the format, timing and captions.

### Plan and publish
- Schedule posts with calendar, list, library and autolist views, previews for each platform, and automatic retries.
- With an OpenAI API key, generate a caption, title and hashtags from the finished video.
- Publish to real TikTok, YouTube, Facebook and Instagram accounts once you add your own developer app credentials.
- Use sandbox accounts to try the whole flow without posting anything.

### Automate
- Create and query projects through the API at `/open-api/v1`. The OpenAPI spec is at `/open-api/v1/openapi.json`.
- Send your key in the `YOURAPP_API_KEY` or `x-api-key` header. Project creation is limited to 3 requests a minute and 20 an hour per workspace.

## What isn't real yet

| Area | Current state |
| :--- | :--- |
| AI Studio (video, image and motion generation) | Simulated. It records a job but doesn't call a model or produce media. |
| LinkedIn and X publishing | Sandbox accounts only. |
| Best posting times | Sample data. |
| Stripe billing | Upgrades are simulated unless you set a real Stripe key. |
| PostgreSQL, Redis and MinIO | `docker-compose.yml` and a Prisma schema are included, but the app uses its local JSON store. |

## Quick start

You need:

- Node.js 20 or later, with npm
- FFmpeg and FFprobe
- Python 3

KlipForge is developed on an Intel Mac. Some features expect FFmpeg at `/usr/local/bin/ffmpeg` and Python at `/usr/bin/python3`, and on-screen text detection uses a macOS-only helper. Other systems may need path changes.

```bash
git clone https://github.com/sks-666/klipforge.git
cd klipforge
npm install
```

Start the API and the web app in two terminals:

```bash
npm run dev:api
```

```bash
npm run dev:web
```

Open <http://localhost:5173>. You're signed in to a demo workspace with every feature unlocked. The API's health check is at <http://localhost:4000/health>.

## Optional features

Run these from the repository root.

**Tracking, masks, RAW and editing packages**

```bash
/usr/bin/python3 -m pip install --target apps/api/raw-vendor -r apps/api/scripts/requirements-raw.txt
/usr/bin/python3 apps/api/scripts/install_tracker.py
```

Animated masks also need Pillow installed for the same Python.

**Banner repair** (needs the packages above, then downloads the LaMa model)

```bash
/usr/bin/python3 apps/api/scripts/install_inpaint.py
```

**AAF audio export**

```bash
python3 -m pip install --target apps/api/vendor -r apps/api/scripts/requirements-aaf.txt
```

**Automatic live moments** need the tracking packages above, plus files that have no installer yet. Put these in `apps/api/speech-vendor/`:

- the `vosk` Python package
- the `vosk-model-small-en-us-0.15` model folder
- a YAMNet ONNX model named `yamnet.onnx`

Saving the last 15, 30 or 60 seconds by hand works without them.

## Configuration

The defaults work for local use. To change them, create `apps/api/.env` with only the settings you need, one `NAME=value` per line. Don't put comments after a value, because they are read as part of it. [`.env.example`](.env.example) lists most of the available settings.

| Setting | Purpose |
| :--- | :--- |
| `JWT_SECRET`, `ENCRYPTION_KEY` | Sign sessions and encrypt social account tokens. Set your own before sharing access. |
| `UNLIMITED_ACCESS` | Set to `false` to use normal plans and credits. |
| `OPENAI_API_KEY` | Turns on automatic gameplay memes and AI post captions. |
| `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | TikTok publishing. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | YouTube publishing. |
| `META_APP_ID`, `META_APP_SECRET` | Facebook and Instagram publishing. |

**Settings → Social accounts** shows what each platform still needs and the exact callback URL to register.

## Privacy and security

- Projects, accounts and media are stored in `apps/api/prisma/local-db.json` and `apps/api/storage/`. Git ignores both.
- Automatic gameplay memes and AI post captions send sampled video frames to OpenAI. Publishing sends your video to the platform you choose. Tracking, banner repair and live moment detection run on your computer.
- The API listens only on `127.0.0.1`, and the web app forwards requests to it.
- **Don't put the default setup on the public internet.** Visitors are signed in to the demo workspace automatically. Use a private network such as Tailscale. Before wider access, set your own secrets, build the web app with `VITE_DEMO_AUTOLOGIN=false`, and change the demo account's password.

## Development

| Task | Command |
| :--- | :--- |
| Run the API tests | `npm test` |
| Check types | `npm run typecheck` |
| Build the web app | `npm --workspace=apps/web run build` |

```text
apps/api   Fastify API, clipping pipeline, renderer and publishing worker
apps/web   React and Vite web app
docs       TikTok app review material
```

`apps/web/src` keeps compiled `.js` files beside the `.tsx` sources. Run the web build after editing a `.tsx` file so the app picks up the change.

More detail: [editor guide](EDITOR.md) · [running locally](RUNNING_LOCALLY.md)
