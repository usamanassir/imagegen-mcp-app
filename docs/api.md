# API reference

## HTTP endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/mcp/<MCP_TOKEN>` | token in path | MCP endpoint (JSON-RPC 2.0, Streamable HTTP) |
| `POST` | `/mcp` | `Authorization: Bearer <MCP_TOKEN>` | Same, for clients that can set headers |
| `GET`, `HEAD` | `/img/<id>.<png\|jpg\|webp\|gif>` | none | Serve a stored image. `?download=1` sets `Content-Disposition: attachment` |
| `GET`, `HEAD` | `/audio/<id>.wav` | none | Serve stored speech. Supports single byte ranges (`206`, `416`). `?download=1` sets `Content-Disposition: attachment` |
| `PUT`, `POST` | `/upload/<id>.<expires>.<sig>[?d=…]` | signed link | Store one image, recording or video for a link made by `create_upload_link`. Audio and video go to `media/<id>` and are never served |
| `GET` | `/` | none | Plain-text setup check (never prints secret values) |
| `OPTIONS` | any | none | CORS preflight (204) |

### MCP endpoint

Headers understood: `Accept` (`text/event-stream` turns `tools/call` into an SSE stream),
`MCP-Protocol-Version` (must be one of 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 if present),
`MCP-Session-Id` (returned by `initialize`; `u0.*` disables viewer metadata), `Origin` (checked).

Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`,
`resources/templates/list`, `prompts/list`. Notifications are acknowledged with `202` and an empty body.
Batches (arrays) are answered with arrays.

Error codes: `-32700` parse error, `-32600` invalid request (also used for a rejected Origin, 403),
`-32601` method not found, `-32602` unknown tool, `-32603` internal error, `-32001` unauthorized (401),
`-32002` resource not found.

Tool failures (bad arguments, provider errors, limits) are returned as a normal result with
`isError: true` and a single text block explaining the problem, so the model can recover.

### `/upload`

Responses are JSON.

| Status | Meaning |
|---|---|
| `201` | Stored. Image: `{ ok, id, url, mimeType, bytes, width, height, next }`. Audio/video: `{ ok, id, kind: "audio"\|"video", mimeType, bytes, next }` (no `url`) |
| `400` | Empty body, no file in the multipart form, or a body shorter than its `content-length` |
| `403` | Signature does not match (tampered id, expiry or description) |
| `404` | Malformed link or `d` parameter |
| `405` | Method other than PUT/POST |
| `409` | Link already used |
| `410` | Link expired (10 minutes) |
| `413` | Image over 20 MB, audio/video over 100 MB, or over 20 MB without a `content-length` header |
| `415` | Not PNG, JPEG, WebP, or one of the audio/video containers listed under `create_upload_link` |
| `500` | Server not configured (`MCP_TOKEN` or bucket missing) |

## Tools

`generate_image` and `edit_image` share these optional arguments:

| Argument | Values | Default | Notes |
|---|---|---|---|
| `model` | `gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`, `gemini-nano-banana-3` | `DEFAULT_MODEL` | Only models whose provider key is set are listed |
| `resolution` | `1K`, `2K`, `4K` | `1K` | |
| `quality` | `low`, `medium`, `high`, `xhigh`, `max`, `auto` | `DEFAULT_QUALITY` | OpenAI only |
| `format` | `jpeg`, `png`, `webp`, `svg` | `jpeg` | jpeg/png/webp: OpenAI only; `transparent` forces `png`. `svg`: models with `svg: true`, `count` must be 1 |
| `background` | `auto`, `transparent`, `opaque` | — | Sent to Gemini as `TRANSPARENT` etc. |
| `count` | 1–4 | 1 | Variations per prompt |
| `prompts` | 1–4 strings | — | Instead of `prompt`; `prompts × count ≤ 4` |

### `generate_image`

Arguments: `prompt` (or `prompts`), `aspect_ratio` (`1:1` default; `2:3 3:2 3:4 4:3 9:16 16:9 21:9`),
plus the shared ones.

### `edit_image`

Arguments: `images` (1–8 references: an id, `<id>.<ext>`, a link to this server, or a public `https`
image URL), `prompt` (or `prompts`), optional `aspect_ratio` (default: keep the first image's shape),
optional `mask` (models with `mask: true`: a PNG the same size as the first image, white = change), plus the
shared ones. SVG images are refused as input.

### `remove_background`

Listed when a model with `cutout: true` has its key set (Nano Banana 3). Arguments: `image` (id or URL),
optional `keep` (what to keep, ≤ 500 characters; default "the main subject"), optional `resolution` (default:
the size class closest to the input's longest edge). Sends a fixed cut-out prompt with
`imageConfig.background: "TRANSPARENT"`; the result is a PNG.

### `upscale_image`

Listed when a model with `upscale: true` has its key set. Arguments: `images` (1–4 ids or URLs),
`resolution` (`2K` default, or `4K`). One request with `imageConfig.task: "UPSCALE"`; returns one image per
input, in order. Each output counts towards `DAILY_LIMIT`.

### Result of the image tools

`content`: one text block (links, ids, model, notes) followed by `image` blocks (base64) for every image
that fits the `PREVIEW_MAX_BYTES` budget. For an SVG the block is the model's PNG preview when it sent one
(Nano Banana 3), otherwise there is none; the image's `mimeType` stays `image/svg+xml`.

`structuredContent`:

```jsonc
{
  // first image, kept for compatibility with older viewers
  "url": "https://…/img/<id>.png", "id": "<id>", "model": "gpt-image-2.6-flare",
  "modelLabel": "OpenAI GPT Image 2.6 Flare", "provider": "openai",
  "width": 1024, "height": 1024, "mimeType": "image/png", "bytes": 123456,

  "count": 3,
  "prompts": ["…"],                       // the prompt(s) used
  "images": [
    { "url", "id", "width", "height", "mimeType", "bytes",
      "preview": true,                     // false when not attached as a base64 block
      "prompt": "…" }                      // only present when prompts[] was used
  ],
  "sources": [ { "url": "…", "id": "<id>|null" } ]   // edit_image inputs; [] for generate_image
}
```

### `create_upload_link`

Arguments: `description` (optional, ≤ 200 bytes; stored with the file; searchable for images, and shown as the
source label by `transcribe_audio` / `analyze_media`).

One link takes any supported file; the type is sniffed from the bytes. Images: PNG, JPEG, WebP (≤ 20 MB). Audio
and video (≤ 100 MB): WAV, MP3, M4A, AAC (ADTS), FLAC, OGG/Opus, AIFF, MP4, MOV, 3GP, WebM/Matroska, AVI, MPEG,
FLV, WMV/ASF.

Result text: the link, a ready-made `curl -T` command, the future id and the next step.
`structuredContent`: `{ uploadUrl, id, expiresAt, description }`.

### `list_images`

Arguments: `query` (optional, case-insensitive substring over prompt, description, model and id),
`limit` (1–50, default 20).

`structuredContent`:

```jsonc
{
  "kind": "list", "now": "2026-11-05T12:00:00.000Z", "query": "logo" | null,
  "total": 12,            // matches before limit
  "count": 5,             // returned
  "images": [
    { "id", "url", "created", "tool": "generate_image|edit_image|upload|unknown",
      "model": "…|null", "prompt": "…|null", "description": "…|null", "bytes": 123 }
  ]
}
```

The text block lists one line per image: `YYYY-MM-DD HH:MM UTC · id … · <tool> with <model> · "<prompt>" · <url>`.

### `text_to_speech`

Only listed when `GEMINI_API_KEY` is set.

| Argument | Values | Default | Notes |
|---|---|---|---|
| `text` | string, 1–5,000 characters | required unless `dialogue` | Read verbatim. May contain inline tags such as `<short pause>` |
| `voice` | one of 30 prebuilt voices | `Kore` | Single speaker only |
| `style` | string, ≤ 500 characters | — | Delivery direction; not spoken. With `dialogue`, the default for turns without their own `style` |
| `dialogue` | 1–200 `{ speaker, text, style? }` | — | Instead of `text`. At most 2 distinct speakers; 5,000 characters over all turns |
| `speakers` | 1–2 `{ name, voice }` | `Kore`, then `Puck` | With `dialogue` only. Each `name` must appear in `dialogue`; unnamed speakers get the first default voice not already taken |
| `model` | `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts` | `gemini-3.8-flash-tts` | |

A dialogue is sent as one Interactions `text` item per turn with a `speech_metadata` annotation
`{ speaker, style? }`, and `generation_config.speech_config = [{ speaker, voice }, …]`.

`content`: one text block with the link, id, length and size. Audio is not attached as a content block.

`structuredContent`:

```jsonc
{
  "url": "https://…/audio/<id>.wav", "id": "<id>", "model": "gemini-3.8-flash-tts",
  "modelLabel": "Gemini 3.8 Flash TTS", "voice": "Kore", "mimeType": "audio/wav",
  "bytes": 48044, "seconds": 1,     // seconds is null if the WAV header has no byte rate
  "speakers": [ { "name": "Sam", "voice": "Kore" } ]   // dialogue only; voice is then "Sam: Kore, Alex: Puck"
}
```

### `transcribe_audio` and `analyze_media`

`transcribe_audio` is listed when either key is set; `analyze_media` only with `GEMINI_API_KEY`.

| Argument | Tools | Values | Default | Notes |
|---|---|---|---|---|
| `source` | both | uploaded id, YouTube link, or public `http(s)` link | required | Links to this server's `/audio/<id>.wav` (speech) work too; images are refused |
| `prompt` | `analyze_media` | string, ≤ 4,000 characters | required | The question or task |
| `start`, `end` | both | `"90"`, `"90s"`, `"1:30"`, `"1:02:03"` | — | Video: sent as `processing: { type: "static", start_offset, end_offset }`. Audio: added to the prompt |
| `speakers` | `transcribe_audio` | boolean | `true` | Gemini only |
| `timestamps` | `transcribe_audio` | boolean | `true` | Gemini only; `[MM:SS]` per paragraph |
| `language` | `transcribe_audio` | string, ≤ 50 characters | — | Gemini only; a hint |
| `instructions` | `transcribe_audio` | string, ≤ 4,000 characters | — | Gemini only; appended to the transcription prompt and given priority |
| `model` | both | `gemini-4-hydrogen`, `gemini-4-carbon`, `gpt-transcribe` (transcribe only) | first available | Only models whose key is set are listed |

Gemini: YouTube links go in as `{ type: "video", uri }`. Files are uploaded to the Files API (resumable, streamed
from R2 or the remote host), polled until `ACTIVE` (every `MEDIA_POLL_MS`, up to `MEDIA_PROCESS_TIMEOUT_MS`),
referenced as `{ type: "audio"|"video", uri, mime_type }`, and deleted after the call. The text comes from
`/v1beta/interactions` with `store: false`.

OpenAI: the file (≤ 25 MB) is posted to `/v1/audio/transcriptions` with a matching extension. AAC, AIFF, Opus,
AVI, FLV and WMV are refused, so use a Gemini model for those.

Each successful call counts 1 toward `DAILY_LIMIT`. `content`: one text block, a header line
(`Transcript for <source> · <model>:` or `Answer for …`) followed by the text. `structuredContent`:

```jsonc
{
  "tool": "transcribe_audio", "model": "gemini-4-hydrogen", "modelLabel": "Gemini 4 Hydrogen",
  "source": { "type": "r2|youtube|remote", "id": "<id>|null", "url": "…|null", "mimeType": "audio/mp3|null", "bytes": 123|null },
  "start": 90|null, "end": 120|null,       // seconds
  "incomplete": false,                      // true when Google stopped at its output limit
  "text": "…"
}
```

## Resources

| URI | MIME type | Content |
|---|---|---|
| `ui://imagegen/viewer.html` | `text/html;profile=mcp-app` | The viewer. `_meta.ui.csp` allows images and `fetch` to this origin; `prefersBorder: true` |

Tools `generate_image`, `edit_image` and `list_images` carry `_meta.ui.resourceUri` pointing at it when
the client advertised MCP Apps support.

## Configuration

Secrets (`npx wrangler secret put NAME`): `MCP_TOKEN` (≥ 16 chars, not a placeholder), `OPENAI_API_KEY`,
`GEMINI_API_KEY` (either key may be omitted; its models disappear).

Vars (`wrangler.jsonc` → `vars`):

| Var | Default | Range |
|---|---|---|
| `DEFAULT_MODEL` | `gpt-image-2.6-flare` | any available model id |
| `DEFAULT_QUALITY` | `auto` | quality enum; invalid → `medium` |
| `DAILY_LIMIT` | `100` | 0 (off) – 1,000,000 images, audio clips, transcriptions and analyses per UTC day |
| `RETENTION_DAYS` | `14` | 0 (keep) – 3650 |
| `PREVIEW_MAX_BYTES` | `1500000` | 0 – 4,500,000 total preview bytes per call |
| `PREVIEW_TO_CLAUDE` | `true` | `false` sends links only |
| `KEEPALIVE_MS` | `10000` | 1,000 – 60,000 ms between SSE keep-alives |
| `PROVIDER_TIMEOUT_MS` | `300000` | 10,000 – 600,000 ms |
| `MEDIA_POLL_MS` | `2000` | 0 – 60,000 ms between checks while Google processes an uploaded video |
| `MEDIA_PROCESS_TIMEOUT_MS` | `300000` | 1,000 – 900,000 ms to wait for that processing |
| `ALLOWED_ORIGINS` | — | comma-separated origins, or `*` |
| `OPENAI_SVG_MODEL` | `gpt-6-luna` | sent as `svg.model` (`svg[model]` for edits) with OpenAI SVG requests; needed only by projects with SVG model selection enabled, which reject requests without it, while other projects must leave it out |
| `OPENAI_BASE_URL`, `GEMINI_BASE_URL` | provider defaults | for proxies and tests |

Binding: `IMAGES` (R2 bucket). Cron: `triggers.crons` (default `23 3 * * *`).
