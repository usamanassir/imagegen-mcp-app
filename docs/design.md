# Design

imagegen-mcp is a single Cloudflare Worker with no runtime dependencies. It speaks MCP over
Streamable HTTP to Claude, calls OpenAI and Google image APIs, and stores results in R2.

```
Claude (web / phone / desktop / Code)
   │  JSON-RPC over HTTPS (POST /mcp/<token>)
   ▼
┌──────────────────────── Worker (src/index.js) ────────────────────────┐
│  auth → protocol checks → dispatch → tools                            │
│     generate_image / edit_image ──► OpenAI  /v1/images/{generations,edits}
│                                 ──► Gemini  models/<id>:generateContent
│     create_upload_link          ──► signed single-use /upload URL
│     list_images                 ──► R2 list + customMetadata
│     text_to_speech              ──► Gemini  /v1beta/interactions
│     transcribe_audio            ──► Gemini  Files API + /v1beta/interactions
│       / analyze_media           ──► OpenAI  /v1/audio/transcriptions (transcribe only)
│  GET /img/<id>.<ext>            ──► R2 object                          │
│  GET /audio/<id>.wav            ──► R2 object (byte ranges)            │
│  PUT /upload/<link>             ──► R2 object (img/ or media/)         │
│  cron (daily)                   ──► purge objects older than RETENTION_DAYS
└───────────────────────────────────────────────────────────────────────┘
   │
   ▼
 R2 bucket  img/<id>.<ext>  (customMetadata: tool, model, prompt | description, created)
            audio/<id>.wav  (customMetadata: tool, model, voice, text, created)
            media/<id>      uploaded audio/video, no extension, never served (customMetadata: tool, description, created)
            usage/<YYYY-MM-DD>  (daily counter)
```

`src/viewer.js` is an MCP App (HTML in a template literal) that hosts with MCP Apps support render
next to the tool result.

## Request flow

1. **Origin check.** Browser origins other than the Worker's own, claude.ai/claude.com/anthropic.com,
   localhost, or `ALLOWED_ORIGINS` get a 403. This is the DNS-rebinding protection the MCP spec asks for.
2. **Authentication.** The token comes from the path (`/mcp/<token>`) or an `Authorization: Bearer`
   header and is compared in constant time with `MCP_TOKEN`. Short or placeholder tokens make the server
   refuse to start (500 with an explanation) rather than run insecurely.
3. **Protocol.** Supported MCP revisions are 2024-11-05 through 2025-11-25 (initialize-based). Newer,
   stateless-era messages (`_meta["io.modelcontextprotocol/protocolVersion"]`) and unknown
   `mcp-protocol-version` headers get a plain 400 so dual-era clients fall back to the handshake.
4. **Dispatch.** Single messages and JSON-RPC batches are handled; notifications are acknowledged with 202.
   `tools/call` with `Accept: text/event-stream` is answered as an SSE stream with keep-alive comments and
   `notifications/progress` every `KEEPALIVE_MS` (default 10 s), because image generation can take a minute.

## Stateless sessions

The Worker keeps no session state. The id minted at `initialize` is `u1.<random>` when the client
advertised MCP Apps support (`capabilities.extensions["io.modelcontextprotocol/ui"]`) and `u0.<random>`
otherwise. `tools/list` reads that prefix to decide whether to attach `_meta.ui.resourceUri` to the tools.
Any other session id is treated as "supports UI".

## Tools

### generate_image / edit_image / remove_background / upscale_image

`normalizeArgs` validates the arguments and produces `opts`:

- `prompts`: either `[prompt]` or the `prompts` array (1–4). `prompts.length × count ≤ 4`.
- `count`: variations per prompt (1–4).
- model, aspect ratio, resolution, quality, format, background: validated against the enums at the top of
  `src/index.js`. `transparent` background forces `png` when `jpeg` was requested.
- Capability flags on each `MODELS` entry (`svg`, `mask`, `cutout`, `upscale`) decide what a model may be asked
  for. The tool descriptions list them so Claude can choose, and `normalizeArgs` refuses a mismatch with an error
  naming a model that can do it. `remove_background` and `upscale_image` are only listed when a capable model
  has its key, and `normalizeToolArgs` turns them into the same `opts` with a fixed prompt.
- Gemini: `background` goes in `imageConfig.background` upper-cased (the API enum is `AUTO`, `TRANSPARENT`,
  `OPAQUE`); `svg` sets `imageConfig.task: "SVG_LAYERING"`, upscaling `"UPSCALE"`. A mask is sent as an extra
  image part with `imageMetadata.referenceType: "MASK"`, and the first image gets `"BASE_IMAGE"`. Masks must be
  PNGs of the first image's size. Masks are Gemini only: OpenAI's masks mark the area to change with
  transparency instead of white, and offering both rules would invite mistakes.
- SVG replies: Gemini may send the SVG as an `image/svg+xml` blob or as text, usually with a PNG preview that
  is attached for Claude (it can't view SVG). OpenAI returns the SVG base64 in `b64_json`; `n` is 1 and
  `output_compression` is left out, as the API requires.

`runImageTool` then:

1. Checks `DAILY_LIMIT` (reserving `total` images). The counter is a read-then-write on an R2 object, so two
   calls at the same instant can go slightly over. Accepted for a personal server.
2. For `edit_image`, resolves each input (see below) and uses the first image's dimensions as the OpenAI
   size hint when no `aspect_ratio` was given.
3. Runs one provider job per prompt in parallel (`Promise.allSettled`). OpenAI makes `count` images in one
   request (`n`); Gemini needs one request per image, also in parallel. A failed prompt is reported in a
   note; the call only fails if every prompt failed.
4. Stores each image in R2 as `img/<22-char base64url id>.<ext>` with `customMetadata`
   `{ tool, model, prompt (≤600 bytes), created }`.
5. Builds the result: a text block listing links and ids, base64 `image` blocks while they fit the
   `PREVIEW_MAX_BYTES` budget (total per call), and `structuredContent` (see [api.md](api.md)).

Input resolution for `edit_image`:

- bare id or `<id>.<ext>` → read from R2;
- any URL whose path is `/img/<id>.<ext>` and that either matches this origin or exists in the bucket →
  read from R2 (a Worker cannot reliably fetch its own URL);
- other `http(s)` URLs → fetched with a 30 s timeout and read as a stream that stops at 20 MB
  (`readBounded`), whatever `content-length` claims.

### create_upload_link / PUT /upload

Claude cannot pass a chat attachment to a tool, so it uploads the file from its code sandbox. The link is

```
/upload/<id>.<expires>.<sig>[?d=<base64url description>]
sig = base64url( HMAC-SHA256( MCP_TOKEN, "upload.<id>.<expires>.<d>" ) )
```

Properties: the server keeps no state for it; the signature proves the server issued it and covers the
description; `expires` (10 min) bounds it; the link is spent once `img/<id>.*` or `media/<id>` exists (409
afterwards); rotating `MCP_TOKEN` cancels all open links; the sandbox never sees `MCP_TOKEN`. The endpoint accepts a
raw `PUT` body or a multipart `POST` and sniffs the bytes.

- Up to 20 MB (or without a `content-length`): the body is read into memory with the limit enforced while reading.
  PNG/JPEG/WebP go to `img/<id>.<ext>`; audio/video recognised by `sniffMedia` go to `media/<id>`.
- Over 20 MB with a `content-length` (up to 100 MB, Cloudflare's request limit on Free/Pro): the body is piped
  through a `FixedLengthStream` straight into `media/<id>`, so the Worker never holds or touches the bytes. The
  first 64 bytes are then read back with a ranged get and sniffed. Anything that isn't audio/video is deleted again
  (413 for a large image, 415 otherwise). A body shorter than its `content-length` makes the put fail (400).

`media/` objects have no extension and no content type: the type is sniffed again (one 64-byte ranged read) when a
tool uses the file. They are deliberately not served, since nothing needs a public link to them.

### transcribe_audio / analyze_media

Claude can't take audio or video input, so these tools hand the file to a model that can and return text.
`runMediaTool` validates the arguments, resolves `source` and reserves one unit of `DAILY_LIMIT`:

- YouTube links (`youtubeUrl` normalises watch, `youtu.be`, shorts, live and embed links) go to Gemini as
  `{ type: "video", uri }`. Google fetches the video itself, so nothing is downloaded.
- Uploaded ids read `media/<id>` (or `audio/<id>.wav`, so speech made by `text_to_speech` can be checked).
- Other `http(s)` links are fetched. With a usable `content-type` (or file extension) and a `content-length` they
  are streamed on. Otherwise they are read into memory, up to 20 MB, and sniffed.

For Gemini the bytes go to the Files API by resumable upload (start, then `upload, finalize`) as a
`FixedLengthStream`, so Google gets a `content-length` and the Worker does no base64 work. Inline base64 would cost
CPU that the Free plan doesn't have for 100 MB files. Videos stay `PROCESSING` for a while, so the Worker polls the
file until it is `ACTIVE`. Meanwhile the SSE keep-alives hold the MCP connection open. The file is deleted from
Google in a `finally` (via `waitUntil`), and doesn't wait out its 48-hour expiry. The question goes to the
Interactions API with `store: false`, like speech.

Transcripts are prompt-driven: `transcribePrompt` asks for a verbatim transcript, with speaker paragraphs and
`[MM:SS]` stamps unless turned off, and appends the user's `instructions` with priority. Clips use the video
part's `processing` offsets. For audio, which has no such option, they are added to the prompt. An Interactions
`status: "incomplete"` (output limit reached) is surfaced so Claude can continue with `start`/`end`.

OpenAI's `gpt-transcribe` is offered for transcription only, so `transcribe_audio` works with just an OpenAI key.
It returns plain text, and takes ≤ 25 MB, which is buffered because the endpoint is multipart. The diarizing
OpenAI model was left out because it shuts down on February 26, 2027.

### list_images

R2 keys are random, so the bucket cannot be listed by date. `list_images` lists `img/` with
`include: ["customMetadata"]` (1000 per page, at most `MAX_LIST_SCAN` = 5000 objects), filters on
`query` against prompt, description, model and id, sorts by `created` descending and returns `limit`
entries plus the server's current time so the model can interpret "yesterday". `RETENTION_DAYS` keeps the
bucket small enough for this to stay cheap.

### text_to_speech

`runSpeechTool` validates the arguments, reserves one unit of the `DAILY_LIMIT` counter shared with images,
and calls Gemini's Interactions API. That API is separate from the `generateContent` call the image models
use. `text` is sent as a verbatim transcript and `style` as a `speech_metadata` annotation. The request sets
`store: false`, because Google otherwise keeps interactions (55 days on paid, 1 day on free) and a one-shot
call never refers back to them.

The response must be a RIFF/WAVE file, otherwise the call fails rather than storing something unplayable.
Audio is stored under `audio/`, separate from `img/`, so `list_images` and the viewer don't see it, and is
only returned as a link, because a base64 block would cost tokens and CPU.

Audio stays WAV because Gemini has no MP3 output and encoding in the Worker doesn't fit the Free plan: a LAME
WebAssembly build took about 4 ms of CPU per second of audio on a fast desktop, against a 10 ms limit per request.
MP3 at 64 kbps would be about 83% smaller, so it is worth revisiting on Workers Paid.

OpenAI's speech models were rejected because they all shut down on January 6, 2027, and the named replacement
only works through the Realtime API, which is built for live conversation and has no documented verbatim mode.

`/audio/` handles single byte ranges itself (`parseRange`) so players can seek and Safari can play the file.
Multi-range or malformed headers get the whole file, which RFC 9110 allows.

A `dialogue` becomes one `text` item per turn, each tagged with a `speech_metadata` annotation naming its speaker,
and `speech_config` keeps the array form single-voice requests use, with one `{ speaker, voice }` entry per speaker.
The API reference (where the field is typed as `structured_speech_config`) also allows `{ speakers: [...] }`, which
the speech guide shows. The array was chosen because it is the shape already proven in production. Gemini takes
at most two speakers per request. Speakers without a chosen voice get `Kore`/`Puck`, skipping a voice already
taken so the two never sound the same.

`MAX_TTS_CHARS` (5,000) is our own cap, not Google's: the guide publishes no input limit. It bounds the WAV to
about 15 MB, since decoding base64 is the main CPU cost.

### Retention

`wrangler.jsonc` declares a daily cron trigger. `scheduled()` lists `img/`, `audio/` and `media/` and deletes objects whose
`uploaded` time is older than `RETENTION_DAYS` (0 = keep forever), and `usage/` counters older than two
days. It uses R2's `uploaded` timestamp, not the metadata, so uploads, generated images and audio are treated
alike.

## Viewer (src/viewer.js)

An MCP App (spec 2026-01-26). It runs `ui/initialize`, applies the host theme and container size,
listens for `ui/notifications/tool-input` and `tool-result`, and renders:

- a single image, or a grid of `structuredContent.images` (variations, `prompts[]`, or a `list_images`
  result);
- a Before/After pair when `structuredContent.sources` has one entry on the same origin and there is one
  result; a source strip otherwise;
- Open / Download (`?download=1`) / Copy-link buttons per image, using `ui/open-link` with a
  `window.open` fallback;
- an Upload button when the host advertises `hostCapabilities.serverTools`: it calls
  `create_upload_link` through the host, `PUT`s the file straight to the Worker (hence
  `connectDomains: [origin]` in the resource CSP) and posts the resulting id into the chat with
  `ui/message`.

The HTML lives in a template literal, so it must not contain backticks or `${`.

## Performance notes (Workers Free plan: 10 ms CPU per request)

- Waiting on providers costs no CPU. CPU goes to base64 decode/encode of the images and JSON
  serialisation.
- `stringifyFast` splices large base64 `data` strings into the JSON after `JSON.stringify`, skipping the
  escaping scan (base64 never needs escaping). Only used for strings this Worker produced itself.
- `PREVIEW_MAX_BYTES` caps the base64 payload per call; big 2K/4K results are sent as links only.

## Security model

- One shared secret (`MCP_TOKEN`) in the URL or a Bearer header. Anyone holding it can generate images
  on the owner's bill; `DAILY_LIMIT` and the providers' own budgets bound the damage.
- Image and audio links are public but unguessable (128-bit random ids). Uploads reuse the same id space.
- `/img/` responses carry `Content-Security-Policy: default-src 'none'; …; sandbox`, so an SVG opened
  directly can't run scripts or load anything, whatever the model put in it. Inside an `<img>` tag SVGs never run
  scripts anyway.
- Provider API keys stay in Worker secrets; nothing in a tool result or the viewer reveals them.
- Remote image downloads are bounded in time (30 s) and size (20 MB), and only `http(s)` is allowed. Remote
  audio/video downloads: 60 s to start, 100 MB (25 MB for OpenAI, 20 MB without a `content-length`).
- Uploaded audio/video (`media/`) has no public route. It leaves the Worker only for the call that uses it, and
  Google's copy is deleted afterwards.
- CORS is open (`*`) because the token, not the origin, is the credential, and the viewer iframe must
  be able to `PUT` uploads. The Origin check on `/mcp` still rejects unknown browser origins.

## Testing

`npm test` runs Vitest with `@cloudflare/vitest-plugin`, which executes the tests inside workerd with an
in-memory R2 bucket. `vitest.config.js` sets `outboundService` to `test/mock-providers.js`, a second
Worker that plays OpenAI, Gemini and a public image host, so no request leaves the machine and no API key
is used. The tests call the Worker's `fetch`/`scheduled` handlers directly with env overrides per test.
