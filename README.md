# ReelForge — Browser Video Editor (Shell)

Stage 1 of the build: **application shell only**. No import, timeline
editing, playback, or export logic exists yet — those come in later
feature passes.

## What's included

- Full folder structure for the whole project (see below).
- Dark, modern UI: top toolbar, left sidebar (icon rail + panel),
  center preview, right properties panel, bottom timeline.
- Working **panel resizing** (drag the thin dividers between sidebar /
  preview / properties, and between preview and timeline).
- Working **sidebar tab switching** (Media / Text / Audio / Effects /
  Templates) — panels show empty states only.
- Responsive breakpoints (properties panel collapses on narrow
  screens, sidebar collapses to icon-only on mobile widths).
- Every other button (play, export, undo, import, etc.) is present
  but intentionally disabled — pure UI scaffolding.

## Running it

This project uses ES Modules (`<script type="module">`), which browsers
block from loading over the `file://` protocol due to CORS. Serve the
folder with any static server, for example:

```bash
# Python
python3 -m http.server 8080

# Node
npx serve .
```

Then open `http://localhost:8080`.

## Folder structure

```
/video-editor
    index.html
    /css
        main.css         # design tokens, reset, shared components
        layout.css        # shell grid/flex structure
        toolbar.css       # top toolbar + sidebar rail/panel
        timeline.css       # bottom timeline structural styling
        properties.css     # preview window + properties panel
        animations.css     # shell-level UI motion
    /js
        app.js              # entry point — wires up the shell only
        /core               # EventBus, StateStore, ProjectModel (empty)
        /timeline            # Timeline, Track, Clip (empty)
        /video                # VideoClip, VideoImporter (empty)
        /audio                 # AudioClip, AudioImporter (empty)
        /text                   # TextOverlay, TextAnimations (empty)
        /export                  # ExportManager, FFmpegEngine (empty)
        /effects                  # ImageAnimations, EasingFunctions (empty)
        /utils                      # dom.js, PanelResizer.js (implemented)
    /assets
        /icons     # icon assets will go here (currently inline SVG)
        /fonts     # self-hosted fonts for full offline support
```

## Design tokens

- **Background layers:** `--bg-void`, `--bg-app`, `--bg-surface`, `--bg-elevated`
- **Accent:** `--accent-primary` (violet, `#7c5cff`) for primary actions
- **Track colour language:** video = blue, image = green, text = amber,
  audio = pink — used consistently on track headers and lanes
- **Type:** Space Grotesk (display/brand), Inter (UI/body), JetBrains
  Mono (timecodes, ruler)

## Next steps (not yet built)

Timeline track/clip rendering, drag/resize/trim/split, media import,
real preview playback, text/image animation presets, audio editing,
ffmpeg.wasm export, and IndexedDB save/autosave — each will be built
as its own feature pass per the project plan.
