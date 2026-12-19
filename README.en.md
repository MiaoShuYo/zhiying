<p align="center">
  <img src="apps/web/public/brand/zhiying-logo.svg" alt="Zhiying Local Studio" width="292">
</p>

# Zhiying: Local AI Knowledge Video Studio

Language: [简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

Zhiying (Local Studio) is a Windows desktop-local workspace for turning PDFs, PPTX files, Markdown, public webpages, and plain text into narrated videos. Ollama helps analyze source material and create storyboards; F5-TTS generates narration from a user-provided voice reference; Remotion and FFmpeg render landscape or portrait 1080p H.264 MP4 files. The app can check subtitles and narration, validate rendered files, and package the MP4, subtitles, cover, and project backup into a delivery ZIP. Project files and generated media are stored locally by default. The app accesses the internet only when the user chooses public webpage extraction or Wikimedia Commons search/download.

## Features

### Import and storyboard creation

- Import PDF, PPTX, Markdown (`.md` / `.markdown`), pasted text, and public webpages that do not require sign-in. Review, preview, and edit extracted text before generating a storyboard.
- Markdown tables are passed to storyboard generation as structured table data. Fenced code (``` / ~~~) is preserved as structured code blocks with its language and verbatim source, so the chapter text keeps only the explanatory prose; code that matters for understanding can become a focused code scene, while incidental examples are still explained in text.
- Extract text from PDFs, with optional local Tesseract OCR for scanned pages. PPTX files can be rebuilt from extracted content or preserve original slide images; the latter requires PowerPoint or LibreOffice. Speaker notes can be prioritized for narration.
- Web extraction targets public articles, blocks localhost and private-network addresses, and reports errors. Pasting text is available as a fallback.
- Ollama runs locally to analyze sources and generate scripts and storyboards. Long documents are processed in batches with checkpoints and can resume when the input and settings have not changed.

### Storyboard and visuals

- Create title, text, two-level bullet, table, comparison, code, timeline, formula, and image scenes, plus one combined chart/diagram type. It renders numeric charts, node flows, or matrix data according to the visual data. Add, copy, delete, reorder, and edit narration, duration, and visual JSON; regenerate narration per scene.
- When creating an explainer video, choose the standard or HTML scene-rendering mode. Standard mode keeps the existing visual workflow. HTML mode draws scenes with HTML while preserving semantic types such as title, text, bullets, comparison, chart/diagram, code, timeline, formula, and table. HTML is a rendering method, not a scene type; comparison scenes must show meaningful content on both sides.
- HTML scenes use a full-frame canvas with the main content near the top. Their layouts organize structured content by semantic scene type instead of placing an entire script in one text card. Regenerate existing scenes to apply the updated structure and layout.
- Preview storyboards live. Choose Minimal Tech, Clean Light, Academic, Social Short, or Whiteboard styles. Insert built-in or custom scene templates and save scenes as reusable templates.
- Selecting a storyboard scene seeks the preview to that scene's start. Edit narration and visual JSON in a popup, and undo storyboard changes.
- Use automatic, vertical, side-by-side, or compact layouts. Select multiple scenes to adjust duration or style, and get navigable layout warnings for dense content and portrait scenes.

### Code scenes (V1.6.8)

- Markdown fenced code is preserved as structured code blocks with its language and verbatim source; the chapter text keeps only the explanatory prose. Markdown without code blocks is unchanged, and legacy "code example" text markers are still recognized.
- Storyboard generation may choose a `code` scene when the code matters to the explanation and emits narration beats (line ranges, short labels, and narration text used for alignment). Incidental code examples can still use text/bullets/chart.
- Source fidelity: `visual.code` must be a verbatim slice of the input code blocks. Rewritten, completed, or invented source is rejected and replaced by a safe fallback scene, and narration that repeats raw source is blocked.
- Code scenes render as an IDE-style window: filename/language in the header, source line numbers, the current beat fully highlighted, other lines dimmed (opacity 0.38), and no automatic line wrapping.
- Beat timing is derived from word-level narration timings or subtitle cues (with even distribution as a last resort) instead of hard-coded seconds, so changing speech speed or regenerating audio re-derives the timeline without regenerating the storyboard beats.
- Readable type protection and viewport scrolling: 50+ line files are not shrunk; the window shows 12–16 lines in landscape and 7–11 in portrait with smooth 8–15 frame transitions, keeps consecutive beats in the same viewport still, and clamps at the first/last lines.
- Aspect-ratio specific layout: landscape keeps at least 68% of the frame for code with the beat card in a right column; portrait stacks the code and card while keeping the card clear of the caption safe area; long filename/language/title text is ellipsized.
- Standard and HTML generation modes share the same structured code visual; HTML mode renders the same code window, line numbers, and beat highlighting.

### Narration, pacing, and subtitles

- Create a project voice profile with a reference recording and transcript. Local F5-TTS generates voice-matched narration; a general voice is available when no project voice is configured.
- Full-project narration is generated sequentially in batches of up to three scenes, with the current batch, completed count, overall progress, and current scene shown in the UI.
- Adjust project-wide or per-scene speed, sentence pauses, and gaps between scenes. Only affected scenes need to be regenerated. Preview a scene or a sentence/clip.
- Generate word-level subtitle timing with a local alignment model. Choose simple, background-panel, or emphasized styles; configure visibility, position, size, colors, and opacity. Export SRT, VTT, or ASS. If alignment data is unavailable, timing is estimated from scene duration.
- Define pronunciation corrections at scene, project, or global Chinese levels. A changed rule invalidates narration for affected scenes so it can be regenerated.

### Project assets

- Manage images, voice references, and background music in the project asset library. Preview, replace, and delete assets, and inspect source, license, and attribution information. Image scenes support contain/cover, zoom, and horizontal/vertical focal-point controls.
- Import local images or search Wikimedia Commons on demand. Review license and attribution details before using Commons images; source information is saved with the project and can appear in the rendered video.

### Preview, rendering, and export

- Preview with Remotion and export 16:9 (1920×1080) or 9:16 (1080×1920), 30 FPS H.264 MP4. A 540p draft option is available for faster review.
- Add local background music and adjust volume, fade-in, and fade-out. Render history reports queueing, resource preparation, rendering, encoding, and failure details. Running jobs can be canceled.
- Each export is stored as a separate video and can be downloaded from project history. Legacy V1.0 exports that shared and overwrote `final.mp4` cannot be restored; such records are marked unavailable and do not expose a misleading download.

### Project management, backup, and diagnostics

- Projects, storyboards, assets, audio, tasks, and export records are stored in local SQLite and project directories. Storyboards autosave and show save status, errors, and version conflicts; changes are saved before generation or export.
- Duplicate projects, create/download full `.m2v` project packages, create snapshots, lock important snapshots, and restore from a snapshot or package as a new project. Automatic snapshots are limited to one per project every five minutes and retain the latest ten unlocked snapshots; locked snapshots are not rotated.
- Project packages include source files, project assets, voice references, scene narration, and independent historical videos that still exist. Model weights are excluded. Overwritten videos that no longer exist cannot be restored.
- The home-page environment check diagnoses Python, Ollama and required models, FFmpeg/ffprobe, F5-TTS dependencies, OCR, and the render Worker. It provides guidance but does not automatically download models or install system dependencies.
- Long-form generation and render tasks retain status, progress, errors, and checkpoints. Suitable tasks can be resumed or retried from the project list or project page.

### Brand kits and project snapshots

- Brand Kits use local JSON storage and a settings API for create, update, rename, duplicate, default selection, and deletion, with a limit of 30 kits.
- Logo upload accepts PNG, JPG/JPEG, and WebP up to 5 MiB, and validates the decoded image format and dimensions (up to 40 megapixels).
- Storyboards can save a source `brandKitId` and an independent Brand Snapshot. Rendering reads the snapshot's base style, colors, fonts, and Logo, so later Brand Kit edits or deletion do not change saved projects.
- Managed Logos are copied into project assets and included in snapshots and `.m2v` backups. Restoring a project remaps the Logo to its project copy without changing the global Brand Kit.
- Settings → Brand Kits provides the full library UI: list/create/edit/duplicate/set-default/delete, Logo upload and replacement, six-color palette with color and hex inputs (invalid values are flagged and never submitted), heading/body fonts, Logo enabled/four corners/width/opacity/margin, and a deterministic static live preview. Brand library Logos must reference an uploaded PNG, JPG, JPEG, or WebP file, and a duplicated kit gets its own Logo copy even if the original referenced another kit's file. The page only manages brand identity (colors, fonts, Logo) and never includes voice, subtitle, BGM, or export settings.
- New projects can pick a Brand Kit independently from the visual style (the default kit is preselected, and “No brand” is allowed); the project editor can change, re-apply, or remove the brand. Applying a brand snapshots the current library values and only changes visuals — no Ollama/TTS calls, narration, audio, subtitle timings, scene durations, or production templates are touched.
- Export preflight now reports brand Logo problems: an enabled but missing Logo file, a Logo that conflicts with same-side caption safe area, and an oversized portrait Logo (over 30% of the design canvas). Findings are project-level and provide an “Open brand kits” fix; projects without a brand are unaffected.

### V1.2–V1.9.3 highlights

Visual beats follow complete narration matches in order, including repeats and text split across caption cues. Animation timing uses the configured delays and reaches its endpoint on a rendered frame. The caption editor uses the project font size, and export preset and production plan previews show the effective duration of configurable transitions. Cancelling a render also interrupts visual QA screenshots.

- **V1.2 — Recovery and control:** edit subtitle text/timing on a shared timeline; review extraction page by page; locate storyboard scenes by source page; retry tasks with actionable failure states; run export preflight and navigate to affected scenes; inspect unused assets and validate snapshots.
- **V1.3 — Quality and delivery:** run subtitle and voice QC, validate rendered MP4 resolution/duration/tracks, create ZIP delivery packages containing MP4, SRT/VTT/ASS, cover, `.m2v` backup, and notes; save reusable export presets.
- **V1.4 — Reliability:** track QC status against project revisions; distinguish intentional silence from missing narration; identify stale, missing, or failed outputs and packages; report recovery and delivery failures with actionable reasons.
- **V1.5 — Production efficiency and final-cut refinement:** group preflight issues and navigate to affected scenes; resume from the first failed export step; refine subtitles against a real MP4; preview batch-edit impact before applying; identify referenced, unused, missing, duplicate, and archived assets; replace selected scene assets while retaining the original; save reusable production plans for voice, pacing, aspect ratio, subtitles, transitions, music volume, and export quality.
- **V1.6 — Long-render reliability and recovery:** estimate render time and disk usage before queueing; reuse unchanged scene segments; resume interrupted renders; inspect stage and per-segment task logs.
- **V1.6.1 — Storyboard and voice workflow:** parse Markdown tables into structured visuals; avoid placing raw code examples in scenes; add text scenes and two-level bullets; combine charts and diagrams into one visual type; seek the preview to a selected scene; edit narration and visual JSON in popups and undo storyboard changes; show batch-by-batch voice generation progress. Preflight findings can navigate to the affected scene and subtitle line.
- **V1.6.2 — HTML scene rendering:** choose standard or HTML rendering when creating an explainer video; keep semantic scene types in HTML mode; use structured, type-specific full-frame layouts with top-aligned content and meaningful two-sided comparisons.
- **V1.6.3 — Reliable storyboards and more efficient Ollama generation:** recover malformed or incomplete batch output chapter by chapter, preserving successful chapters and using a local fallback only when an individual retry fails; checkpoint after recovery completes. Scenes retain a stable reference to their source chapter and page so regeneration uses the matching material, with an explicit and consistent fallback context when the source has changed or cannot be located. JSON Schema constrains storyboard and scene-regeneration output; IDs, titles, and durations are filled locally. Markdown table data is injected locally while Ollama writes narration, which is checked against source values. Ollama telemetry reports first-token latency, prompt and cached tokens, generated tokens, load and decode time, throughput, retries, and fallback counts.
- **V1.6.4 — CPU inference controls, PPT preservation, and model comparison:** PPT Preserve generates narration only, prioritizes speaker notes, and keeps the matching slide image in both standard and HTML modes; invalid narration falls back per slide, and completed slides are reused on resume. Web and Python share validated Ollama settings (`OLLAMA_KEEP_ALIVE=30m`, `OLLAMA_NUM_CTX=4096`, `OLLAMA_STREAM=true`, `LLM_MAX_CONCURRENCY=1` by default) and a cross-process generation-slot limit. Polyphone prediction uses the measured 32-target batch and 384-token output cap, keeps dictionary and user corrections authoritative, and continues after a failed batch using dictionary readings for that batch. HTML scene text preserves manual line breaks. A CPU comparison found faster warm storyboard, HTML, regenerate, and PPT Preserve runs with `qwen3:4b-instruct-2507-q4_K_M`, but slower and slightly less accurate polyphone prediction; `qwen3:4b` therefore remains the default and Instruct is optional. See the [CPU benchmark report](docs/benchmarks/qwen3-4b-cpu.md).
- **V1.6.5 — Brand Kits and reproducible project snapshots:** add Brand Kit schemas, local JSON CRUD and Logo upload APIs, and independent storyboard brand snapshots. Rendering and project backups use project-owned Logo copies, so saved projects remain reproducible after a Brand Kit changes or is deleted. Brand Kit selection and application UI are not included yet.
- **V1.6.6 — Brand theme completion, global Logo, and project apply API:** `SceneView` now consumes brand colors/fonts end to end with serif/sans fallbacks, and HTML scenes adopt the brand background/foreground/body font while full-bleed slides keep their original image. A video-level `BrandLogoOverlay` supports four corners, width, opacity, margin, and a two-line caption safe area while staying outside scene transitions. New project APIs apply, re-apply, or remove a Brand Kit snapshot without touching `styleId`, scenes, narration, audio, or timings. A missing Logo file becomes a server-side preflight warning, and the render test includes a full-size 1080p pixel baseline.
- **V1.6.7 — Brand settings UI, project brand selection, and delivery checks:** add the settings-page Brand Kit manager (CRUD, Logo upload, six-color/font/Logo editing, deterministic static live preview), independent Brand Kit selection when creating a project with pending-snapshot injection on first storyboard creation, and project-editor change/re-apply/remove actions that only update the visual snapshot. Server preflight now flags missing Logo files, same-side caption safe-area conflicts, and oversized portrait Logos; shared brand geometry moved to `@m2v/schema` so the renderer and the check use the same pure functions.
- **V1.6.8 — Code scenes:** preserve Markdown fenced code as structured `codeBlocks` with verbatim source; let storyboard generation choose `code` scenes with focused narration beats while enforcing verbatim source fidelity and falling back on invented code or source-repeating narration; add pure beat-timeline and viewport/scroll planners; render IDE-style code windows in standard mode (line numbers, current-beat highlighting, dimmed context, five styles); use landscape 12–16 line and portrait 7–11 line layouts with caption-safe beat cards; share the same structured code visual between standard and HTML modes.
- **V1.6.9 — Dynamic HTML code scenes, controlled code styles, and themed syntax highlighting:** HTML mode now renders `code` scenes frame by frame instead of injecting static markup, sharing the same `CodeVisual`, beat timeline, viewport/scroll, layout, and caption-safe card placement as standard mode. `sanitizeSceneHtml` gains per-property validation for code layout styles (`overflow-x/y`, `transform`, `transform-origin`, `min-height`, `margin-left`, font/opacity/white-space/overflow enums) and rejects URLs, expressions, and escapes; long code is sanitized in complete chunks so the per-call 20,000-character cap never truncates source lines. A deterministic offline tokenizer (TS/JS/TSX/JSX, Python, JSON with unknown-language plain fallback and a 64-entry cache) and theme-aware token palettes give all five styles ≥3:1 contrast; standard and HTML renderers share the same token data, and disabling highlighting never changes line focus or the viewport.
- **V1.7.0 — Four code-scene modes:** `code` scenes now support `focus` (default), `build`, `diff`, and `trace`. The model picks an advanced mode only when the source material clearly supports it (step-by-step construction, two real before/after versions, or explicit execution steps and state changes) and otherwise falls back to `focus`; invalid or incomplete advanced data always degrades safely. Build reveals the final source in semantic steps aligned to the narration/subtitle timeline (no character-by-character typing) with the current step highlighted and earlier lines dimmed, and long code reuses the viewport scrolling. Diff computes a deterministic unified diff from the real `beforeCode`/`afterCode` (the model never authors `+`/`-` text), shows add/remove/context rows with both line numbers, focuses the narrated hunk and follows the theme palette (≥3:1 contrast, no hardcoded GitHub colors). Trace shows code-line focus together with verified variable/output state, with restrained `changed` emphasis (`←` marker, theme accent) and dedicated portrait/landscape layouts; standard and HTML renderers consume the same mode data, step order and state.
- **V1.8.0 — Windows desktop edition:** adds a distributable runtime directory with a `Zhiying.exe` desktop launcher (managed child processes, health checks, port-conflict and duplicate-start protection, clean shutdown that never kills a user's existing Ollama/Node/Python, localhost-only by default), a standard **Inno Setup 6** installer `Zhiying-Setup.exe` (localized graphical wizard, standard uninstaller and Apps & Features entry) wrapped by a GUI bootstrapper that prefers a per-user staging folder under `%LOCALAPPDATA%\Zhiying\InstallerStaging`, probes it for write access, and falls back to writable `TEMP/TMP` or the user profile temp folder if LocalAppData is restricted; only the Inno child process receives the selected `TEMP/TMP`, avoiding failures caused by ACL issues without changing system or user environment variables. The installer also provides one unified `<InstallRoot>\models` root for all managed models (Ollama/Qwen, F5-TTS, Vocos, subtitle-alignment models, Hugging Face cache and temporary downloads, injected only into managed child processes), a versioned model manifest and download manager (real byte progress, pause/resume/cancel/retry, integrity verification, crash-safe resume state, Ollama/HF sources, manager UI and a Settings → Models entry), plus first-run diagnostics, model repair, in-place upgrade and safe uninstall data-retention policies. Build scripts emit a versioned runtime directory plus installer with SHA-256 and runtime/license manifests. Earlier V1.8.0 validation is recorded in `doc/V1.8.0_test_report.md` and `doc/V1.8.0_acceptance_report.md`; the current bootstrapper build SHA-256 is `a2a42935a660557297f1c07fad47516a4ce590a7e85bee6345eceb38be768538` (24,923,136 bytes), and its install end-to-end suite has not yet been rerun. Install details: `doc/V1.8.0_install.md`.
- **V1.9.1 — Unified LLM access layer:** consolidates the Ollama calls previously embedded in storyboard generation behind a unified `LlmGateway` (Provider/Model/Capability/Task contracts plus an Ollama adapter). Storyboard generation, single-scene regeneration, and PPT-preserve narration all go through the Gateway now. Existing `OLLAMA_BASE_URL` / `OLLAMA_MODEL` settings map automatically to the built-in `ollama-local` provider, so no migration is needed. `LLM_PROVIDERS` requires HTTP(S) URLs without embedded credentials and unique model names within each provider. Configuration rejects plaintext API keys (only `credentialRef` is allowed), and capabilities must be declared explicitly rather than inferred from model names. Storyboard and PPT-preserve checkpoints are reusable only under the same effective Gateway generation settings; checkpoints in the old format are ignored. This release adds no online providers, no new outbound requests, and no UI changes; local Ollama behavior and error messages stay the same.
- **V1.9.2 — Voice memory, stage notifications, and automatic pronunciation correction:** scene voice synthesis now writes per-segment WAVs concatenated with ffmpeg and releases memory after each scene (5-scene peak RSS −19.5%, long text −20.9%, end-of-run RSS −20~31%, audio byte-identical apart from a 34-byte WAV header); idle caption-alignment models unload after `M2V_ALIGN_IDLE_SECONDS`. Completed stages (storyboard / voice / render) raise a desktop notification titled 知影 with body `{stage}已完成`, deduped per jobId across tabs via Web Locks with a claim-key fallback, and permission is requested only from an explicit task-center button. Chinese pronunciation is corrected automatically before synthesis: deterministic context rules (e.g. 数一数 shu3, verb 称 cheng1), F5 vocab token validation, homophone substitution for high-risk polyphones (synthesis text only — captions and exports keep the original characters via equal-length mapping), cache key v3, conservative F0 tone verification (uncertain cases report `unknown`, never a false success), and at most one automatic fallback re-synthesis per scene; a 12-sample blind listening panel confirmed 23/23 target characters. Known limitation: F0 cannot distinguish initials/finals.
- **V1.9.3 — MCP server, async task management, checkpoint recovery and headless mode:** new `apps/mcp` package (official MCP SDK, stdio) exposes 82 tools mapping all 76 page API routes as a thin adapter over the existing REST APIs, so an AI client can run the full create → storyboard → voice → render → delivery flow without touching the Web UI. Security: mandatory startup token with constant-time per-call checks; destructive operations require explicit `confirm:true` (refusals return an impact preview); binary artifacts (MP4/SRT/backup ZIP) are returned as downloadable URLs and never inlined. Task management adds a single-source-of-truth job state machine with cooperative pause/resume (render at segment boundaries, voice at batch/scene boundaries; illegal transitions return 409). Checkpoint recovery gains a unified retry policy (exponential backoff, `M2V_RETRY_MAX`), invalid-artifact detection (corrupted checkpoints re-do only the affected node; zero-byte outputs are never reused), a chapter-level retry API, and idempotent double-call semantics. `scripts/headless.mjs` starts/stops Python+Web+Worker without a browser (aggregated `GET /api/health`, pid/log lifecycle, port-conflict reporting, attach to a running instance, FFmpeg 4–8 autodetection); details in `HEADLESS.md` and `apps/mcp/TOOLS.md`.

Browser acceptance on 2026-10-23 covered subtitle seeking/playback and timing, native file-picker upload and missing-asset repair, caption text edits, scene-duration adjustment, a new render, QC, MP4 validation, and delivery-package consistency. On 2026-10-24, browser testing also applied a batch layout change to two scenes, verified the before/after impact preview and undo, then saved and copied a production plan. Applying it in another project previewed only the aspect-ratio change (16:9 → 9:16); the original 16:9 export preset restored that project afterward. The source project passed QC again (0 errors, 0 warnings) and its seven-file delivery package was regenerated. With user confirmation, the temporary production plan and its copy were deleted from the global plan library; existing export presets were retained. See [the V1.5 manual acceptance checklist](doc/V1.5_manual_acceptance.md) for detailed scenarios and scope.

The app is designed for local use and does not provide cloud generation or complex collaboration. Public webpage extraction and Wikimedia Commons search/download access the internet only after the user initiates those actions.

## Install Zhiying (Windows desktop edition, V1.8.0)

V1.8.0 ships a Windows desktop edition that end users can install directly: the installer bundles the runtime, so **Node.js / pnpm / Python / uv / Git are not required and no command line is needed**. Development mode (see "Windows setup" below) keeps working unchanged.

> **Validation-only build:** the frozen `dist/Zhiying-Setup.exe` in this repository is built with the **lite** profile. It starts fixture services and a placeholder Web page to verify install, launch, model download and uninstall; it is **not** the studio, and downloading models does not make it capable of the PDF-to-video workflow. A full-runtime installer must be built with `node scripts/build-installer.mjs --profile full` (which requires the Web standalone build, Python, FFmpeg and Ollama artifacts). Until such a build is published, use development mode to create videos.

![Zhiying installer: choose install directory](docs/screenshots/v1.8.0-setup-directory.png)
![Zhiying installer: model download choice](docs/screenshots/v1.8.0-setup-model-download.png)
- **System requirements:** Windows 10/11 x64; install into a user-writable directory (default `%LOCALAPPDATA%\Programs\Zhiying`), no administrator rights needed; ~0.1–1 GB for program/runtime plus ~5.3 GB for models (allow ≥ 10 GB); installing needs no network, downloading models does (pause/resume/retry), and the app runs offline once models are downloaded.
- **Install:** double-click `Zhiying-Setup.exe` to open the **graphical install wizard**: welcome page (product/version/publisher) → install directory (browse or type a writable path; Chinese characters, spaces and D: paths are supported; `Program Files`, `Windows`, `System32` and drive roots are rejected) → options (desktop shortcut, uninstall entry, download models now/later, default later) → progress and install log → finish page with **download AI models now**, **launch Zhiying**, or **done**. Silent install uses standard Inno Setup parameters: `.\Zhiying-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="D:\Zhiying" /TASKS="" /MODELDOWNLOAD=later /LOG="%TEMP%\zhiying-setup.log"` (exit codes follow Inno: 0 success, 1 init failed, 2 cancelled before install, 3 fatal while preparing, 4 fatal during install, 5 cancelled during install, 6 terminated; the Zhiying finalize log is `<InstallRoot>\logs\setup-<timestamp>.log`). Standard uninstall is the "知影 Zhiying" entry in Apps & Features or `<InstallRoot>\unins000.exe`; it keeps `models`, `data`, `logs` and `config` by default (explicit cleanup requires `/PURGEDATA` or the bundled maintenance CLI).
- **Layout:** all managed models live under `<InstallRoot>\models` (Ollama/Qwen in `models\ollama`, F5-TTS/Vocos in `models\f5-tts`, subtitle-alignment models in `models\huggingface`, temporary downloads in `models\.downloads`); projects/SQLite live in `<InstallRoot>\data`; config and logs in `config\` and `logs\`. Upgrades, reinstalls and default uninstall keep `models`, `data`, `logs` and `config`.
- **Start/stop:** double-click `Zhiying.exe`; managed components start in order (Python → managed Ollama → Web → Worker → model manager), the browser opens only after health checks pass, and launching again reuses the running instance. If a port is occupied by another program, the launcher reports the owning process and recovery path and **never kills external processes**. `Zhiying.exe --stop` stops only this instance's process tree; logs stay under `<InstallRoot>\logs`.
- **Models:** open **Settings → Models**, the completion page, or the model manager at `http://127.0.0.1:8790` (loopback only). Progress is byte-accurate (unknown totals are shown as indeterminate, never faked), downloads support Range/If-Range resume, Ollama layer reuse, pause/cancel/retry with bounded backoff, integrity verification before atomic commit, corrupted marking, crash-safe resume state, and a disk-space pre-check. Defaults: Qwen3 4B (Ollama `qwen3:4b`, Apache-2.0), F5-TTS v1 Base (1.35 GB, **CC BY-NC 4.0 non-commercial**), Vocos Mel 24kHz (54 MB, MIT), Chinese subtitle alignment Wav2Vec2 XLSR-53 (1.28 GB, Apache-2.0). F5-TTS licensing must be verified by the user before commercial use; Zhiying does not grant model licenses.
- **Maintenance:** first run writes a diagnostic log under `<InstallRoot>\logs`; `maintenance-cli.mjs --diagnostics` reports runtime/model/port/disk/download state; `--repair --yes` re-downloads only missing/corrupted models; running the new `Zhiying-Setup.exe` over the same directory upgrades in place, backs up `config\install.json` and `data\m2v.db`, preserves models/user data and rolls back on failure; uninstall removes the program only by default and deletes models/data only with explicit `--purge-models`/`--purge-data` plus `--yes` confirmation, refusing targets outside the install root or links.
- **Offline:** install never runs `pnpm install`/`uv sync`/`git clone` or downloads developer tools; model download is the only online step, and interrupted downloads can be resumed later.
- Details: `doc/V1.8.0_install.md`; test/acceptance records: `doc/V1.8.0_test_report.md`, `doc/V1.8.0_acceptance_report.md`.

## Typical workflow

1. Create a project, import source material or paste text, review the extracted content, and choose aspect ratio, visual style, an optional Brand Kit, and PPTX handling.
2. Edit the storyboard, scene content, layout, order, and duration. Markdown code blocks can become focused code scenes when needed. Use templates, batch edits, or local/Commons images as needed.
3. Configure a voice reference and transcript, generate and preview narration, then adjust speed, pauses, scene gaps, subtitles, and pronunciation rules.
4. Review visuals and layout in live preview; optionally add local background music or render a 540p draft. You can also change, re-apply, or remove the project brand in the editor — brand changes only update the visual snapshot and never regenerate narration.
5. Export MP4, monitor or cancel the render, and download the result from export history. Create snapshots or backups when needed.
6. Before delivery, run subtitle/narration QC, validate the MP4, and create a delivery ZIP. Save common aspect ratio, subtitle, intro, and outro settings as export presets.

## System requirements

These are recommendations for local development and video generation, not hard application gates. CPU inference works but narration generation is slower.

| Component | Recommended minimum |
| --- | --- |
| OS | 64-bit Windows 10 22H2 or Windows 11 |
| CPU | Modern 4-core processor; more cores help generation |
| Memory | 16 GB; 32 GB recommended when running Ollama and F5-TTS together |
| Disk | Reserve at least 25 GB for dependencies, models, and caches; exports need additional space |
| GPU | Optional. Intel Arc/XPU can accelerate F5-TTS; 8 GB or more dedicated/shared memory is recommended. CPU fallback is used when XPU is unavailable. |
| Video encoding | Intel Quick Sync is optional; FFmpeg uses libx264 when hardware encoding is unavailable. |

The Python dependencies use a PyTorch XPU build, and speech acceleration targets Intel XPU. On systems with only NVIDIA or AMD GPUs, speech runs on the CPU. The Ollama bundled with the full Windows installer currently uses CPU inference only. GPU support for a separately installed Ollama depends on its version and driver.

## Required software and models

> The table below is for **development mode** (running from source). Users of the V1.8.0 Windows desktop edition do not need these tools: the installer bundles the runtime.

| Software | Version / purpose |
| --- | --- |
| Git and Git LFS | Clone the repository and retrieve model weights |
| Node.js | 20.19+ for Next.js and the Remotion Worker |
| Corepack and pnpm | Repository pins pnpm 11.25.0 |
| Python | 3.13.x for document parsing and speech services |
| uv | Create the Python environment and install locked dependencies |
| Ollama for Windows | Local LLM service, default API `http://localhost:11434` |
| FFmpeg | 8.x full-shared, including `ffmpeg.exe`, `ffprobe.exe`, and shared DLLs |
| Chrome/Chromium | Remotion uses local Chrome or downloads a render browser if needed |
| PowerPoint or LibreOffice | Optional; required only to preserve original PPTX slide images |

FFmpeg must be discoverable on `PATH` by both Python and the Worker. FFmpeg 8 full-shared is recommended; FFmpeg 9 is not recommended for the locked TorchCodec version. Tesseract and language packs are optional for scanned-PDF OCR.

| Purpose | Model |
| --- | --- |
| Source analysis, scripts, and storyboards | Ollama `qwen3:4b` |
| Voice cloning | [SWivid/F5-TTS](https://huggingface.co/SWivid/F5-TTS) |
| F5-TTS vocoder | [charactr/vocos-mel-24khz](https://huggingface.co/charactr/vocos-mel-24khz) |

F5-TTS weights are about 1.35 GB and Vocos about 55 MB. The F5-TTS model is marked CC BY-NC 4.0; check the model card and license before use. Model weights are distributed via Git LFS and are not included in `.m2v` project backups.

## Windows setup

### 1. Clone and install JavaScript dependencies

```powershell
git clone https://github.com/MiaoShuYo/zhiying.git
cd zhiying
git lfs install
git lfs pull
corepack enable
corepack prepare pnpm@11.25.0 --activate
Copy-Item apps\web\.env.example apps\web\.env
pnpm install
pnpm db:generate
pnpm db:push
```

Install Node.js 20.19+, Git, and Git LFS first. Use Corepack for pnpm; do not install project dependencies with `npm install`.

### 2. Install Ollama and the local LLM

Install and launch Ollama for Windows, then run:

```powershell
ollama pull qwen3:4b
ollama list
```

Ollama listens on `http://localhost:11434` by default. Change `OLLAMA_MODEL` or `OLLAMA_BASE_URL` in `apps/web/.env` if needed.

### 3. Install the Python speech service

Install Python 3.13.x and [uv](https://docs.astral.sh/uv/), then from the repository root run:

```powershell
cd services\python
uv sync --python 3.13 --extra tts
```

The `tts` extra installs the locked F5-TTS, PyTorch XPU, TorchAudio, and TorchCodec dependencies. Omit `--extra tts` if only PDF parsing is needed. Word-level subtitle alignment downloads its Chinese or English wav2vec2 model from Hugging Face on first use. PPTX original-slide rendering requires PowerPoint or LibreOffice.

### 4. Start the application

Return to the repository root and run:

```powershell
cd ..\..
.\start.ps1
```

This starts the Python service, Next.js app, and render Worker, and writes logs to `logs`. Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The script does not start Ollama; keep Ollama running for storyboard generation. Stop the services with `.\stop.ps1`.

To start only the Web app and Worker, run `pnpm dev` from the repository root. To run the Python service separately, from `services\python` run:

```powershell
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app
```

Check service health at [http://localhost:8000/health](http://localhost:8000/health). Set `M2V_DATA_DIR` to move project media/models, `HF_HOME` to move Hugging Face cache, or `OLLAMA_MODELS` to move Ollama models. Restart the relevant terminal/services after changing environment variables.

If PowerShell blocks scripts, use `pwsh -ExecutionPolicy Bypass -File .\start.ps1`.

## Common commands

```powershell
pnpm dev
.\start.ps1
.\stop.ps1
pnpm build
pnpm typecheck
pnpm test
pnpm test:v15
pnpm test:v15:integration
pnpm test:v16
pnpm test:v16:integration
pnpm test:v16:render
pnpm test:v17
pnpm test:v17:integration
pnpm test:v18
pnpm test:v19
pnpm test:v20
```

The V1.5 validation record reports TypeScript checks and V1.1–V1.5 unit/integration suites passing on 2026-10-23. Integration tests use temporary data where documented; some V1.3/V1.4 media-package integration paths require FFmpeg.

V1.6.5 validation on 2026-11-06 passed `pnpm typecheck`, `pnpm test:v16`, `pnpm test:v16:integration`, and `pnpm test:v16:render`. The checks cover Brand Kit schemas and APIs, Logo validation and cleanup, project snapshot/backup path remapping, and an actual Remotion render using snapshot styling and Logo.

V1.6.6 validation on 2026-11-07 passed `pnpm typecheck`, `pnpm test:v16` (116 tests), `pnpm test:v16:integration`, and `pnpm test:v16:render` (22 actual Remotion frames, including a full-size 1080p pixel baseline). Coverage includes brand colors/fonts, HTML scene branding, full-bleed preservation, the video-level Logo with caption safe area, and the project apply/re-apply/remove Brand Kit API. See `doc/V1.6.6_test_report.md` and `doc/V1.6.6_acceptance_report.md`.

V1.6.7 validation on 2026-11-08 passed `pnpm typecheck`, `pnpm test:v16` (133 tests), `pnpm test:v16:integration`, `pnpm test:v15`, `pnpm test:v12`, `pnpm test:v17` (42 tests plus 2 static render checks), `pnpm test:v17:integration` (5/5), and `pnpm test:v16:render` (22 actual Remotion frames, including a full-size 1080p pixel baseline). Coverage includes the Brand Kit settings UI, project creation pending-snapshot injection, editor change/re-apply/remove with zero LLM/TTS jobs, and the brand Logo preflight checks. See `doc/V1.6.7_test_report.md` and `doc/V1.6.7_acceptance_report.md`.

V1.6.8 validation on 2026-11-08 passed `pnpm typecheck`, `pnpm test:v18` (61 tests covering 60 test requirements), the pipeline regression (`pipeline-p0` / `pipeline-p1` / `fallback-chapter`, 40 tests), `pnpm test:v12` (66 tests plus 2 static render scripts), `pnpm test:v16`, and `pnpm test:v17`; all 40 acceptance criteria passed. See `doc/V1.6.8_test_report.md` and `doc/V1.6.8_acceptance_report.md`.

V1.6.9 validation on 2026-11-11 passed `pnpm typecheck`, `pnpm test:v19` (68 tests covering 27 test requirements), `pnpm test:v18` (61), the pipeline regression (`pipeline-p0` / `pipeline-p1` / `fallback-chapter`, 41), `pnpm test:v12` (66 tests plus 2 static render scripts), `pnpm test:v16` (133 across batches), and `pnpm test:v17` (42 tests plus 2 static render scripts); all 17 acceptance criteria passed. See `doc/V1.6.9_test_report.md` and `doc/V1.6.9_acceptance_report.md`.

V1.7.0 validation on 2026-11-13 passed `pnpm typecheck`, `pnpm test:v20` (107 tests covering 40 test requirements), `pnpm test:v19` (68), `pnpm test:v18` (61), the pipeline regression (`pipeline-p0` / `pipeline-p1` / `fallback-chapter`, 41), `pnpm test:v12` (66 tests plus 2 static render scripts), `pnpm test:v16` (133 across batches), and `pnpm test:v17` (42 tests plus 2 static render scripts); all 31 acceptance criteria passed. See `doc/V1.7.0_test_report.md` and `doc/V1.7.0_acceptance_report.md`.

Follow-ups completed: the render test now asserts 1080p brand-background, full-bleed source, and Logo pixels; the panel test directly covers the `渲染前估算 / 成片 / 540p 草稿` header; a missing brand Logo becomes a server-side preflight warning; and integration-test cleanup is best-effort so a Windows EBUSY cannot mark a passing test as failed. See `doc/V1.6.6_followups_report.md`.

## Data and limitations

- The SQLite database and media are local. Backups can be large because they include project media and available historical exports.
- `.m2v` packages exclude model weights. An overwritten legacy `final.mp4` cannot be restored if the file no longer exists.
- CPU speech inference is supported but slower. Intel XPU acceleration is Intel-specific.
- Public webpage extraction does not access sign-in content. If extraction fails, paste the text instead.
- Commons images require the user to review license and attribution details. Model and source-media licenses remain applicable.
- Code scenes keep source verbatim; when generated code cannot be traced back to the imported source, the scene is replaced by a safe fallback instead of showing invented code.

For detailed version history and implementation notes, see the [Chinese README](README.md). For V1.5 browser acceptance scenarios, see [doc/V1.5_manual_acceptance.md](doc/V1.5_manual_acceptance.md).






