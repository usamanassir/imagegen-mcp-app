/**
 * imagegen-mcp — a remote MCP server on Cloudflare Workers that lets Claude
 * (web, mobile, desktop, Claude Code) generate and edit images with
 * OpenAI GPT Image 2.6 and Google Nano Banana.
 *
 * Endpoints
 *   POST /mcp/<MCP_TOKEN>   MCP endpoint (token in the URL), or
 *   POST /mcp               MCP endpoint with "Authorization: Bearer <MCP_TOKEN>"
 *   GET  /img/<id>.<ext>    Generated images (public, unguessable ids, stored in R2)
 *   GET  /audio/<id>.wav    Speech from the text_to_speech tool (public, unguessable ids, stored in R2)
 *   PUT  /upload/<link>     Single-use upload link from the create_upload_link tool (raw body or multipart).
 *                           Images are served from /img/; audio and video uploads (for transcribe_audio and
 *                           analyze_media) are stored under media/ and never served.
 *
 * A daily cron (see "triggers" in wrangler.jsonc) deletes images, audio and media older than RETENTION_DAYS.
 *
 * Secrets (npx wrangler secret put NAME): MCP_TOKEN, OPENAI_API_KEY, GEMINI_API_KEY
 * Settings ("vars" in wrangler.jsonc): DEFAULT_MODEL, DEFAULT_QUALITY, DAILY_LIMIT, ...
 */
import { Buffer } from "node:buffer";
import { VIEWER_HTML } from "./viewer.js";

const SERVER_INFO = { name: "imagegen-mcp", title: "Image Generator", version: "1.0.0" };

// MCP protocol revisions this server speaks (initialize-based "legacy" era).
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// MCP Apps (inline viewer shown in the chat by hosts that support it).
const UI_URI = "ui://imagegen/viewer.html";
const UI_MIME = "text/html;profile=mcp-app";
const UI_EXTENSION = "io.modelcontextprotocol/ui";

// Models the tools offer. A model only shows up if its provider's API key is set.
// To add another model from the same providers, add a line here. Capability flags:
//   svg      can return an SVG (format: "svg")
//   mask     edit_image takes a mask (white = area to change)
//   cutout   remove_background uses it
//   upscale  upscale_image uses it
const MODELS = {
  "gpt-image-2.6-flare": {
    provider: "openai",
    label: "OpenAI GPT Image 2.6 Flare",
    note: "fast, high quality, excellent text rendering; good default; can make SVG",
    svg: true,
  },
  "gpt-image-2.6-sunburst": {
    provider: "openai",
    label: "OpenAI GPT Image 2.6 Sunburst",
    note: "slower; best fidelity and the most precise edits; can make SVG",
    svg: true,
  },
  "gemini-nano-banana-3": {
    provider: "google",
    label: "Google Nano Banana 3",
    note: "strong at editing and at combining several reference images; transparent backgrounds, layered SVG, mask edits",
    svg: true,
    mask: true,
    cutout: true,
    upscale: true,
  },
};

// Ratios accepted by both the OpenAI and the Gemini image APIs.
const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
const RESOLUTIONS = ["1K", "2K", "4K"];
const UPSCALE_RESOLUTIONS = ["2K", "4K"];
const QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"];
const FORMATS = ["jpeg", "png", "webp", "svg"];
const BACKGROUNDS = ["auto", "transparent", "opaque"];
const IMAGE_TOOLS = ["generate_image", "edit_image", "remove_background", "upscale_image"];

// Speech models and voices for text_to_speech (Gemini only; the tool is hidden without GEMINI_API_KEY).
const TTS_MODELS = {
  "gemini-3.8-flash-tts": {
    label: "Gemini 3.8 Flash TTS",
    note: "most expressive, 130+ languages; good default",
  },
  "gemini-3.8-flash-lite-tts": {
    label: "Gemini 3.8 Flash-Lite TTS",
    note: "faster and cheaper, 100+ languages",
  },
};
const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const TTS_VOICES = [
  "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe",
  "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
];
const DEFAULT_TTS_VOICE = "Kore";
const DEFAULT_DIALOGUE_VOICES = ["Kore", "Puck"];
const MAX_TTS_CHARS = 5000; // about 5 minutes of speech, or 15 MB of WAV; keeps decoding within reach of the Workers CPU limit
const MAX_TTS_STYLE_CHARS = 500;
const MAX_TTS_SPEAKERS = 2; // Gemini's multi-speaker limit per request
const MAX_TTS_TURNS = 200;
const MAX_SPEAKER_NAME_CHARS = 40;

// Models for transcribe_audio and analyze_media. Gemini models get the file through Google's Files API
// (or a YouTube link directly); OpenAI's transcription model takes the file in the request.
const MEDIA_MODELS = {
  "gemini-4-hydrogen": {
    provider: "google",
    label: "Gemini 4 Hydrogen",
    note: "fast and cheap; speaker labels, timestamps, translation, video; good default",
  },
  "gemini-4-carbon": {
    provider: "google",
    label: "Gemini 4 Carbon",
    note: "slower, about 2.7x the price, no free tier; better at long or difficult recordings and detailed video questions",
  },
  "gpt-transcribe": {
    provider: "openai",
    label: "OpenAI GPT Transcribe",
    note: "plain transcript only (no speaker labels or timestamps); files up to 25 MB; no YouTube",
    transcribeOnly: true,
  },
};
const MAX_MEDIA_BYTES = 100 * 1024 * 1024; // uploaded audio/video; Cloudflare's request body limit on the Free and Pro plans
const MAX_OPENAI_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_INSTRUCTIONS_CHARS = 4000;
const MEDIA_PROCESS_TIMEOUT_MS = 5 * 60 * 1000; // how long to wait for Google to process an uploaded video
const USAGE_UNIT = "images, audio clips and analyses"; // what DAILY_LIMIT counts

const MAX_PROMPT_CHARS = 32000;
const MAX_INPUT_IMAGES = 8;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_COUNT = 4; // variations per call
const MAX_LIST = 50; // images per list_images call
const MAX_LIST_SCAN = 5000; // most stored images list_images will look through
const DEFAULT_PREVIEW_MAX_BYTES = 1_500_000; // total preview bytes per call; larger results are linked only (keeps CPU low on the Workers Free plan)
const UPLOAD_LINK_TTL_MS = 10 * 60 * 1000;
const MAX_DESCRIPTION_BYTES = 200; // description of an uploaded image (stored as R2 metadata, searchable with list_images)

const INSTRUCTIONS = [
  "Image generation, speech and audio/video understanding tools.",
  "Use generate_image when the user wants a new picture (photo, illustration, logo, poster, icon, mockup art).",
  "Use edit_image to change or remix an image: pass the URL of an image returned earlier (or a public image URL).",
  "Use remove_background for a cut-out of the subject on a transparent background, and upscale_image to enlarge an image",
  "without changing it (when these tools are listed). Use format 'svg' for logos and icons that must scale or be edited as vectors.",
  "Set count (2-4) when the user wants several variations of one prompt; use prompts (up to 4) when they want different versions, e.g. three styles.",
  "If the user attached an image in the chat (e.g. to restore, fix or edit it), you can't pass the attachment directly:",
  "call create_upload_link, upload the file with the curl command it returns from your code execution environment,",
  "then call edit_image with the returned image id.",
  "Use list_images to find images from earlier conversations (e.g. 'the logo from yesterday') by date or prompt text.",
  "Use text_to_speech when the user wants text read aloud as an audio file; it is read word for word, so put delivery directions in style, not in text.",
  "For a conversation between two voices (e.g. a podcast), pass dialogue and speakers to text_to_speech instead of text.",
  "Use transcribe_audio for the words spoken in a recording (voice memo, meeting, interview, video), and analyze_media for any other",
  "question about a video or audio file (summaries, what happens when, what is shown or heard). Both take a YouTube link directly;",
  "for a file the user attached, upload it with create_upload_link first, as with images.",
  "Write rich prompts: subject, setting, style or medium, composition, lighting, colors, mood; put any text that must appear in the image in quotes.",
  "After each call, give the user the image link from the result so they can open or download it.",
].join(" ");

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

      if (url.pathname.startsWith("/img/")) return await serveImage(request, env, url);
      if (url.pathname.startsWith("/audio/")) return await serveAudio(request, env, url);
      if (url.pathname.startsWith("/upload/")) return await handleUpload(request, env, url);

      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        return await handleMcp(request, env, ctx, url);
      }

      if (url.pathname === "/" || url.pathname === "") return statusPage(env, url);
      return new Response("Not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (err) {
      console.error("Unhandled error", err?.stack || err);
      return new Response("Internal error\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  },

  // Cron trigger: delete images and audio older than RETENTION_DAYS (0 or unset keeps everything).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeOldImages(env));
  },
};

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP (stateless; protocol revisions 2024-11-05 .. 2025-11-25)
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version, www-authenticate",
  "access-control-max-age": "86400",
};

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

class ToolError extends Error {}

async function handleMcp(request, env, ctx, url) {
  // 1. Origin check (DNS-rebinding protection required by the MCP spec).
  const origin = request.headers.get("origin");
  if (origin && !originAllowed(origin, env, url)) {
    return jsonResponse(rpcErrorBody(null, -32600, `Origin not allowed: ${origin}`), 403);
  }

  // 2. Authentication: token in the path (/mcp/<token>) or as a Bearer token.
  const problem = tokenProblem(env);
  if (problem) {
    return textResponse(
      `Server not configured: ${problem}. Set it in the Cloudflare dashboard (Worker → Settings → Variables and Secrets) ` +
        "or with: npx wrangler secret put MCP_TOKEN",
      500,
    );
  }
  const pathToken = url.pathname.startsWith("/mcp/") ? safeDecode(url.pathname.slice(5)) : "";
  const auth = request.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const token = pathToken || bearer;
  if (!token || !safeEqual(token, env.MCP_TOKEN)) {
    return new Response(JSON.stringify(rpcErrorBody(null, -32001, "Unauthorized")), {
      status: 401,
      headers: { ...CORS_HEADERS, "content-type": "application/json", "www-authenticate": 'Bearer realm="imagegen-mcp"' },
    });
  }

  // 3. Only POST is used; no standalone SSE stream and no session termination.
  if (request.method !== "POST") {
    return new Response("Method not allowed\n", { status: 405, headers: { ...CORS_HEADERS, allow: "POST, OPTIONS" } });
  }

  // 4. Protocol version header. Unsupported (including newer, stateless) revisions get a plain
  //    400 so dual-era clients fall back to the initialize handshake.
  const headerVersion = request.headers.get("mcp-protocol-version");
  if (headerVersion && !SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion)) {
    return unsupportedVersion(headerVersion);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcErrorBody(null, -32700, "Parse error: body must be JSON"), 400);
  }

  const sessionId = request.headers.get("mcp-session-id") || "";
  const state = {
    env,
    ctx,
    origin: url.origin,
    // Sessions are stateless: the id minted at initialize records whether the client
    // advertised MCP Apps support ("u1.") or not ("u0.").
    ui: !sessionId.startsWith("u0."),
  };
  const wantsSse = (request.headers.get("accept") || "").includes("text/event-stream");

  // Batches (allowed by 2025-03-26 clients): answer as a JSON array.
  if (Array.isArray(body)) {
    if (body.some(isModernMessage)) return unsupportedVersion(modernVersionOf(body.find(isModernMessage)));
    const responses = [];
    for (const msg of body) {
      const out = await dispatch(msg, state);
      if (out?.response) responses.push(out.response);
    }
    if (!responses.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return jsonResponse(responses, 200);
  }

  if (!body || typeof body !== "object" || body.jsonrpc !== "2.0") {
    return jsonResponse(rpcErrorBody(null, -32600, "Invalid Request"), 400);
  }
  if (isModernMessage(body)) return unsupportedVersion(modernVersionOf(body));

  // Notifications and client responses: acknowledge.
  if (body.method === undefined || body.id === undefined || body.id === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  // tools/call can take a while (image generation): stream SSE with keep-alives.
  if (body.method === "tools/call" && wantsSse) {
    return streamToolCall(body, state);
  }

  const out = await dispatch(body, state);
  const headers = {};
  if (out?.sessionId) headers["mcp-session-id"] = out.sessionId;
  return jsonResponse(out.response, 200, headers);
}

function streamToolCall(msg, state) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const progressToken = msg.params?._meta?.progressToken;
  const interval = clampInt(state.env.KEEPALIVE_MS, 1000, 60000, 10000);
  const working =
    { text_to_speech: "Generating audio", transcribe_audio: "Transcribing", analyze_media: "Analyzing" }[msg.params?.name] ||
    "Generating image";

  const run = (async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      let chunk = ": keep-alive\n\n";
      if (progressToken !== undefined) {
        const note = {
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken, progress: ticks, message: `${working} (${Math.round((ticks * interval) / 1000)} s)…` },
        };
        chunk += `event: message\ndata: ${JSON.stringify(note)}\n\n`;
      }
      writer.write(encoder.encode(chunk)).catch(() => {});
    }, interval);
    try {
      const out = await dispatch(msg, state);
      await writer.write(encoder.encode(`event: message\ndata: ${stringifyFast(out.response)}\n\n`));
    } catch (err) {
      console.error("stream error", err?.stack || err);
    } finally {
      clearInterval(timer);
      await writer.close().catch(() => {});
    }
  })();
  state.ctx?.waitUntil?.(run);

  return new Response(readable, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

async function dispatch(msg, state) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return { response: rpcErrorBody(msg?.id ?? null, -32600, "Invalid Request") };
  }
  const isRequest = msg.method !== undefined && msg.id !== undefined && msg.id !== null;
  if (!isRequest) return null; // notification or client response: nothing to send back

  try {
    const { result, sessionId } = await handleRequest(msg.method, msg.params || {}, state);
    return { response: { jsonrpc: "2.0", id: msg.id, result }, sessionId };
  } catch (err) {
    if (err instanceof RpcError) return { response: rpcErrorBody(msg.id, err.code, err.message, err.data) };
    console.error("request failed", msg.method, err?.stack || err);
    return { response: rpcErrorBody(msg.id, -32603, "Internal error") };
  }
}

async function handleRequest(method, params, state) {
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      const uiCap = params.capabilities?.extensions?.[UI_EXTENSION];
      const ui = Array.isArray(uiCap?.mimeTypes) && uiCap.mimeTypes.includes(UI_MIME);
      return {
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
        sessionId: `${ui ? "u1" : "u0"}.${randomId()}`,
      };
    }
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: toolDefinitions(state.env, state.ui) } };
    case "tools/call": {
      const name = params.name;
      if (name === "create_upload_link") return { result: await createUploadLink(state, params.arguments || {}) };
      if (name === "list_images") return { result: await listImages(state, params.arguments || {}) };
      if (name === "text_to_speech") return { result: await runSpeechTool(params.arguments || {}, state) };
      if (name === "transcribe_audio" || name === "analyze_media") {
        return { result: await runMediaTool(name, params.arguments || {}, state) };
      }
      if (!IMAGE_TOOLS.includes(name)) {
        throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
      return { result: await runImageTool(name, params.arguments || {}, state) };
    }
    case "resources/list":
      return {
        result: {
          resources: [
            {
              uri: UI_URI,
              name: "image_viewer",
              title: "Image viewer",
              description: "Shows generated images inline in the conversation.",
              mimeType: UI_MIME,
            },
          ],
        },
      };
    case "resources/templates/list":
      return { result: { resourceTemplates: [] } };
    case "resources/read": {
      if (params.uri !== UI_URI) throw new RpcError(-32002, "Resource not found", { uri: params.uri });
      return {
        result: {
          contents: [
            {
              uri: UI_URI,
              mimeType: UI_MIME,
              text: VIEWER_HTML,
              _meta: {
                ui: {
                  // Images load from this origin; the viewer's upload button also PUTs to it.
                  csp: { resourceDomains: [state.origin], connectDomains: [state.origin] },
                  prefersBorder: true,
                },
              },
            },
          ],
        },
      };
    }
    case "prompts/list":
      return { result: { prompts: [] } };
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function availableModels(env) {
  const ids = Object.keys(MODELS).filter((id) => {
    const p = MODELS[id].provider;
    return (p === "openai" && env.OPENAI_API_KEY) || (p === "google" && env.GEMINI_API_KEY);
  });
  return ids.length ? ids : Object.keys(MODELS);
}

function defaultModel(env) {
  const models = availableModels(env);
  return models.includes(env.DEFAULT_MODEL) ? env.DEFAULT_MODEL : models[0];
}

function defaultQuality(env) {
  return QUALITIES.includes(env.DEFAULT_QUALITY) ? env.DEFAULT_QUALITY : "medium";
}

/** First model with a capability flag whose provider key is set, or undefined. */
function capableModel(env, flag) {
  const keyed = (id) => (MODELS[id].provider === "openai" ? env.OPENAI_API_KEY : env.GEMINI_API_KEY);
  return Object.keys(MODELS).find((id) => MODELS[id][flag] && keyed(id));
}

function svgModels(models) {
  return models.filter((id) => MODELS[id].svg).join(", ") || "none available";
}

/** Models to recommend for faithful edits, limited to the ones whose provider key is set. */
function bestEditModels(models) {
  const picks = ["gemini-nano-banana-3", "gpt-image-2.6-sunburst"].filter((m) => models.includes(m));
  return (picks.length ? picks : models.slice(0, 1)).join(" or ");
}

function toolDefinitions(env, ui) {
  const models = availableModels(env);
  const modelHelp = models.map((id) => `${id}: ${MODELS[id].label} (${MODELS[id].note})`).join("; ");
  const maskModels = models.filter((id) => MODELS[id].mask).join(", ");
  const cutout = capableModel(env, "cutout");
  const upscale = capableModel(env, "upscale");
  const common = {
    model: {
      type: "string",
      enum: models,
      default: defaultModel(env),
      description: `Image model. ${modelHelp}.`,
    },
    resolution: {
      type: "string",
      enum: RESOLUTIONS,
      default: "1K",
      description: "Output size class. 1K is fastest and cheapest; 2K and 4K are slower and cost more.",
    },
    quality: {
      type: "string",
      enum: QUALITIES,
      default: defaultQuality(env),
      description: "OpenAI models only. Higher quality is slower and costs more; use high/xhigh/max only when asked for the best quality.",
    },
    format: {
      type: "string",
      enum: FORMATS,
      default: "jpeg",
      description:
        "Output file format. jpeg, png and webp apply to OpenAI models (png or webp keep transparency; Google picks png or jpeg itself). " +
        `svg gives an editable vector file, best for logos, icons and flat illustrations; models: ${svgModels(models)}. ` +
        "With svg, count must be 1 (use prompts for several versions).",
    },
    background: {
      type: "string",
      enum: BACKGROUNDS,
      description: "'transparent' for a see-through background (logos, stickers); needs png or webp on OpenAI.",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: MAX_COUNT,
      default: 1,
      description: `Variations per prompt (1-${MAX_COUNT}). Each one is billed as a separate image. prompts × count may not exceed ${MAX_COUNT}.`,
    },
    prompts: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: MAX_COUNT,
      description:
        `Instead of 'prompt': up to ${MAX_COUNT} different prompts made in one call, e.g. the same logo in three styles. ` +
        "The result is one set of images labelled by prompt, so the user can compare them.",
    },
  };
  const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const meta = ui ? { _meta: { ui: { resourceUri: UI_URI } } } : {};

  return [
    {
      name: "generate_image",
      title: "Generate image",
      description:
        "Create a new image from a text description. Returns a public link to the full-size image (always share it with the user) " +
        "and the image itself so you can check the result. Set count to 2-4 for variations of one prompt, or pass prompts for " +
        "different versions (e.g. three styles) in one call. Takes roughly 10-60 seconds.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "Detailed description: subject, setting, style or medium, composition, lighting, colors, mood. Put exact text to render in quotes. " +
              "Required unless 'prompts' is given.",
          },
          aspect_ratio: { type: "string", enum: ASPECT_RATIOS, default: "1:1", description: "Width:height of the image." },
          ...common,
        },
        additionalProperties: false,
      },
      annotations: { title: "Generate image", ...annotations },
      ...meta,
    },
    {
      name: "edit_image",
      title: "Edit image",
      description:
        "Edit or remix existing images, or combine several reference images, following a text instruction. Pass image URLs returned " +
        "by earlier generate_image/edit_image calls (or their ids, or public https image URLs). For an image the user attached in " +
        "the chat, upload it first with create_upload_link and pass the returned id. For photo restoration or other faithful fixes, " +
        `prefer ${bestEditModels(models)} and ask to keep everything else unchanged. Returns a new image link.`,
      inputSchema: {
        type: "object",
        properties: {
          images: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_INPUT_IMAGES,
            description: "Images to edit or use as references (URLs from earlier results preferred).",
          },
          prompt: {
            type: "string",
            description:
              "What to change or create, e.g. 'make it night time, keep everything else identical'. Required unless 'prompts' is given.",
          },
          aspect_ratio: {
            type: "string",
            enum: ASPECT_RATIOS,
            description: "Optional. Leave out to keep the first image's shape.",
          },
          mask: {
            type: "string",
            description:
              `Optional, ${maskModels || "only some models"} only. Id or URL of a black-and-white PNG the same size as the first ` +
              "image: white marks the area to change, black is kept pixel for pixel. Make it with code (e.g. Python PIL) and upload " +
              "it with create_upload_link. Without a mask the model decides what to change from the prompt.",
          },
          ...common,
        },
        required: ["images"],
        additionalProperties: false,
      },
      annotations: { title: "Edit image", ...annotations },
      ...meta,
    },
    ...(cutout
      ? [
          {
            name: "remove_background",
            title: "Remove background",
            description:
              "Cut the subject out of an image onto a transparent background (PNG), e.g. a product photo, portrait or logo. " +
              "Pass an image id or URL (upload chat attachments with create_upload_link first). Set 'keep' to say what to keep " +
              `when there are several things in the picture. Uses ${MODELS[cutout].label}. Returns a new image link.`,
            inputSchema: {
              type: "object",
              properties: {
                image: { type: "string", description: "The image to cut out (id or URL)." },
                keep: {
                  type: "string",
                  maxLength: 500,
                  description: "Optional. What to keep, e.g. 'the dog', 'both people', 'the bottle and its shadow'. Default: the main subject.",
                },
                resolution: {
                  type: "string",
                  enum: RESOLUTIONS,
                  description: "Optional. Output size class; by default the one closest to the input image.",
                },
              },
              required: ["image"],
              additionalProperties: false,
            },
            annotations: { title: "Remove background", ...annotations },
            ...meta,
          },
        ]
      : []),
    ...(upscale
      ? [
          {
            name: "upscale_image",
            title: "Upscale image",
            description:
              "Enlarge images to 2K or 4K without changing what they show, e.g. a small or old photo before printing. Returns one " +
              `new image per input, in order. Uses ${MODELS[upscale].label}. For fixing scratches, faded colors or blur, use ` +
              "edit_image first, then upscale the result.",
            inputSchema: {
              type: "object",
              properties: {
                images: {
                  type: "array",
                  items: { type: "string" },
                  minItems: 1,
                  maxItems: MAX_COUNT,
                  description: "Images to enlarge (ids or URLs). Each one is billed as a separate image.",
                },
                resolution: { type: "string", enum: UPSCALE_RESOLUTIONS, default: "2K", description: "Target size class." },
              },
              required: ["images"],
              additionalProperties: false,
            },
            annotations: { title: "Upscale image", ...annotations },
            ...meta,
          },
        ]
      : []),
    {
      name: "create_upload_link",
      title: "Create upload link",
      description:
        "Get a single-use link (valid 10 minutes) for uploading a file to this server, such as an image, recording or video the user " +
        "attached in the chat. Upload it from your code execution environment with the curl command in the result (attachments are " +
        "usually under /mnt/user-data/uploads/), then pass the returned id to edit_image (images) or to transcribe_audio / " +
        `analyze_media (audio and video). Images: PNG, JPEG or WebP, up to ${MAX_INPUT_BYTES / 1048576} MB. Audio and video: ` +
        `MP3, WAV, M4A, AAC, FLAC, OGG, Opus, AIFF, MP4, MOV, WebM, AVI, MPEG, FLV, WMV or 3GP, up to ${MAX_MEDIA_BYTES / 1048576} MB. ` +
        "Give a short description of the file so list_images can find an uploaded image later. " +
        "Only if the upload itself fails (curl can't connect or is blocked), tell the user to add this server's domain to the " +
        "allowed domains for code execution in Claude's settings; otherwise don't mention it.",
      inputSchema: {
        type: "object",
        properties: {
          description: {
            type: "string",
            maxLength: MAX_DESCRIPTION_BYTES,
            description:
              "What the file shows or contains, in a few words (e.g. 'old family photo, wedding 1978'). Stored with the file; searchable for images.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Create upload link",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: "list_images",
      title: "List images",
      description:
        "List images stored on this server, newest first, with the prompt and model that made each one. Use it to find images " +
        "from earlier conversations (e.g. 'the café logo from yesterday'): filter with query, then pass the id or link to edit_image. " +
        "When several images match, show the user the candidates and ask which one they mean.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Optional. Case-insensitive text to look for in the prompt, model or image id.",
          },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIST, default: 20, description: "How many images to return." },
        },
        additionalProperties: false,
      },
      annotations: { title: "List images", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      ...meta,
    },
    ...(env.GEMINI_API_KEY ? [speechToolDefinition(annotations)] : []),
    ...mediaToolDefinitions(env),
  ];
}

/** Media models whose provider key is set, optionally only those that can answer free-form questions. */
function availableMediaModels(env, tool) {
  return Object.keys(MEDIA_MODELS).filter((id) => {
    const m = MEDIA_MODELS[id];
    if (tool === "analyze_media" && m.transcribeOnly) return false;
    return (m.provider === "openai" && env.OPENAI_API_KEY) || (m.provider === "google" && env.GEMINI_API_KEY);
  });
}

function mediaToolDefinitions(env) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const source = {
    type: "string",
    description:
      "The recording or video: an id returned by create_upload_link (for a file the user attached), a YouTube link " +
      "(public videos only; Gemini models), or a public https link to an audio or video file.",
  };
  const help = (ids) => ids.map((id) => `${id}: ${MEDIA_MODELS[id].label} (${MEDIA_MODELS[id].note})`).join("; ");
  const clip = {
    start: { type: "string", description: "Optional, video only. Where to start, e.g. '1:30' or '90' (seconds)." },
    end: { type: "string", description: "Optional, video only. Where to stop, e.g. '12:00'." },
  };
  const defs = [];

  const tModels = availableMediaModels(env, "transcribe_audio");
  if (tModels.length) {
    defs.push({
      name: "transcribe_audio",
      title: "Transcribe audio",
      description:
        "Write down what is said in a recording or video: voice memos, meetings, interviews, lectures, podcasts, YouTube videos. " +
        "With a Gemini model the transcript has speaker labels and [MM:SS] timestamps, and instructions can ask for a translation, " +
        "a cleaned-up version, a summary or action items instead. Returns the text; long recordings take a minute or more.",
      inputSchema: {
        type: "object",
        properties: {
          source,
          speakers: {
            type: "boolean",
            default: true,
            description: "Label who is speaking (Speaker 1, Speaker 2, or names when they are clear). Gemini models only.",
          },
          timestamps: { type: "boolean", default: true, description: "Start each turn or paragraph with a timestamp. Gemini models only." },
          language: {
            type: "string",
            maxLength: 50,
            description: "Optional. The spoken language if known (e.g. 'Urdu'); it is detected automatically otherwise. Gemini models only.",
          },
          instructions: {
            type: "string",
            maxLength: MAX_MEDIA_INSTRUCTIONS_CHARS,
            description:
              "Optional. Extra directions, e.g. 'translate into English', 'remove filler words', 'list the action items at the end', " +
              "or names and terms to spell correctly. Gemini models only.",
          },
          ...clip,
          model: { type: "string", enum: tModels, default: tModels[0], description: `Model. ${help(tModels)}.` },
        },
        required: ["source"],
        additionalProperties: false,
      },
      annotations: { title: "Transcribe audio", ...annotations },
    });
  }

  const aModels = availableMediaModels(env, "analyze_media");
  if (aModels.length) {
    defs.push({
      name: "analyze_media",
      title: "Analyze video or audio",
      description:
        "Watch a video or listen to a recording and answer a question about it: summarize it, describe what happens and when, " +
        "find a moment, read on-screen text, identify sounds, music or tone. Works with YouTube links and uploaded files. " +
        "For a plain transcript use transcribe_audio instead. Returns the answer as text; long videos take a minute or more.",
      inputSchema: {
        type: "object",
        properties: {
          source,
          prompt: {
            type: "string",
            maxLength: MAX_MEDIA_INSTRUCTIONS_CHARS,
            description: "The question or task, e.g. 'Summarize this in 5 bullet points with timestamps' or 'What does the chef add at 3:20?'.",
          },
          ...clip,
          model: { type: "string", enum: aModels, default: aModels[0], description: `Model. ${help(aModels)}.` },
        },
        required: ["source", "prompt"],
        additionalProperties: false,
      },
      annotations: { title: "Analyze video or audio", ...annotations },
    });
  }
  return defs;
}

function speechToolDefinition(annotations) {
  const modelHelp = Object.entries(TTS_MODELS)
    .map(([id, m]) => `${id}: ${m.label} (${m.note})`)
    .join("; ");
  return {
    name: "text_to_speech",
    title: "Text to speech",
    description:
      "Turn text into a spoken audio file (WAV). The text is read word for word, so leave out anything that shouldn't be spoken; " +
      "the language is detected automatically. For a conversation between two voices (podcast, interview, sketch), pass " +
      "dialogue and speakers instead of text. Returns a public link to the audio (always share it with the user).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          maxLength: MAX_TTS_CHARS,
          description:
            "The exact words to speak. May contain inline tags such as <short pause>, <long pause>, <laugh> or <sigh>, and capitalized words for emphasis. " +
            "Required unless 'dialogue' is given.",
        },
        voice: {
          type: "string",
          enum: TTS_VOICES,
          default: DEFAULT_TTS_VOICE,
          description: "The voice to speak with (single speaker; for dialogue use 'speakers').",
        },
        style: {
          type: "string",
          maxLength: MAX_TTS_STYLE_CHARS,
          description:
            "Optional. How to deliver the whole text, e.g. 'cheerful and friendly' or 'slow, calm whisper'. Not spoken. " +
            "With dialogue it applies to every turn that has no style of its own.",
        },
        dialogue: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TTS_TURNS,
          description:
            `Instead of 'text': the turns of a conversation between up to ${MAX_TTS_SPEAKERS} speakers, in order. ` +
            `All turns together may hold at most ${MAX_TTS_CHARS} characters.`,
          items: {
            type: "object",
            properties: {
              speaker: { type: "string", maxLength: MAX_SPEAKER_NAME_CHARS, description: "Who says it, e.g. 'Sam'. Not spoken." },
              text: { type: "string", description: "The exact words of this turn; inline tags such as <laugh> work here too." },
              style: { type: "string", maxLength: MAX_TTS_STYLE_CHARS, description: "Optional. How to deliver this turn. Not spoken." },
            },
            required: ["speaker", "text"],
            additionalProperties: false,
          },
        },
        speakers: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TTS_SPEAKERS,
          description:
            `Optional, with dialogue: the voice for each speaker name. Speakers left out get ${DEFAULT_DIALOGUE_VOICES.join(" and ")}, ` +
            "in order of their first turn.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", maxLength: MAX_SPEAKER_NAME_CHARS, description: "The speaker name used in dialogue." },
              voice: { type: "string", enum: TTS_VOICES },
            },
            required: ["name", "voice"],
            additionalProperties: false,
          },
        },
        model: {
          type: "string",
          enum: Object.keys(TTS_MODELS),
          default: DEFAULT_TTS_MODEL,
          description: `Speech model. ${modelHelp}.`,
        },
      },
      additionalProperties: false,
    },
    annotations: { title: "Text to speech", ...annotations },
  };
}

/** Arguments of remove_background and upscale_image, as options for the shared image pipeline. */
function normalizeToolArgs(tool, args, env) {
  const flag = tool === "remove_background" ? "cutout" : "upscale";
  const model = capableModel(env, flag);
  if (!model) throw new ToolError(`${tool} needs GEMINI_API_KEY on the server (it uses Nano Banana 3).`);
  const base = { model, provider: MODELS[model].provider, quality: defaultQuality(env), format: "png", count: 1 };
  const ref = (v, name) => {
    if (typeof v !== "string" || !v.trim()) throw new ToolError(`'${name}' must be an image id or URL.`);
    return v.trim();
  };

  if (tool === "remove_background") {
    let keep = "the main subject";
    if (args.keep !== undefined) {
      if (typeof args.keep !== "string" || !args.keep.trim()) throw new ToolError("'keep' must be a non-empty string.");
      if (args.keep.length > 500) throw new ToolError("'keep' is too long (max 500 characters).");
      keep = args.keep.trim();
    }
    if (args.resolution !== undefined && !RESOLUTIONS.includes(args.resolution)) {
      throw new ToolError(`Invalid resolution '${args.resolution}'. Allowed: ${RESOLUTIONS.join(", ")}.`);
    }
    const prompt =
      `Cut out ${keep} onto a fully transparent background. Keep it exactly as it is (same pixels, edges, colors and position) ` +
      "and remove everything else.";
    return { ...base, prompts: [prompt], images: [ref(args.image, "image")], background: "transparent", resolution: args.resolution, total: 1 };
  }

  if (!Array.isArray(args.images) || !args.images.length) throw new ToolError("'images' must list at least one image id or URL.");
  if (args.images.length > MAX_COUNT) throw new ToolError(`At most ${MAX_COUNT} images per call.`);
  const resolution = args.resolution ?? "2K";
  if (!UPSCALE_RESOLUTIONS.includes(resolution)) {
    throw new ToolError(`Invalid resolution '${resolution}'. Allowed: ${UPSCALE_RESOLUTIONS.join(", ")}.`);
  }
  return {
    ...base,
    prompts: ["Upscale these images without changing their content."],
    images: args.images.map((v, i) => ref(v, `images[${i}]`)),
    task: "UPSCALE",
    resolution,
    total: args.images.length,
  };
}

/** Pick 1K/2K/4K to match an input image's longest edge. */
function resolutionFor(dims) {
  const longest = dims ? Math.max(dims.width, dims.height) : 0;
  return longest > 2560 ? "4K" : longest > 1280 ? "2K" : "1K";
}

function normalizeArgs(tool, args, env) {
  if (!args || typeof args !== "object") throw new ToolError("Arguments must be an object.");
  if (tool === "remove_background" || tool === "upscale_image") return normalizeToolArgs(tool, args, env);
  const clean = (p, name) => {
    const s = typeof p === "string" ? p.trim() : "";
    if (!s) throw new ToolError(`'${name}' must be a non-empty string.`);
    if (s.length > MAX_PROMPT_CHARS) throw new ToolError(`'${name}' is too long (max ${MAX_PROMPT_CHARS} characters).`);
    return s;
  };
  let prompts;
  if (args.prompts !== undefined) {
    if (args.prompt !== undefined) throw new ToolError("Pass either 'prompt' or 'prompts', not both.");
    if (!Array.isArray(args.prompts) || !args.prompts.length) throw new ToolError("'prompts' must be a non-empty array of strings.");
    if (args.prompts.length > MAX_COUNT) throw new ToolError(`'prompts' can hold at most ${MAX_COUNT} entries.`);
    prompts = args.prompts.map((p, i) => clean(p, `prompts[${i}]`));
  } else {
    if (args.prompt === undefined) throw new ToolError("'prompt' (or 'prompts') is required.");
    prompts = [clean(args.prompt, "prompt")];
  }

  const models = availableModels(env);
  const model = args.model ?? defaultModel(env);
  if (!MODELS[model]) throw new ToolError(`Unknown model '${model}'. Available: ${models.join(", ")}.`);

  const pick = (name, allowed, fallback) => {
    const v = args[name] ?? fallback;
    if (v === undefined) return undefined;
    if (!allowed.includes(v)) throw new ToolError(`Invalid ${name} '${v}'. Allowed: ${allowed.join(", ")}.`);
    return v;
  };
  const opts = {
    prompts,
    model,
    provider: MODELS[model].provider,
    aspectRatio: pick("aspect_ratio", ASPECT_RATIOS, tool === "generate_image" ? "1:1" : undefined),
    resolution: pick("resolution", RESOLUTIONS, "1K"),
    quality: pick("quality", QUALITIES, defaultQuality(env)),
    format: pick("format", FORMATS, "jpeg"),
    background: pick("background", BACKGROUNDS, undefined),
    count: 1,
    total: prompts.length,
    images: [],
  };
  if (opts.background === "transparent" && opts.format === "jpeg") opts.format = "png";
  if (args.count !== undefined) {
    const n = Number(args.count);
    if (!Number.isInteger(n) || n < 1 || n > MAX_COUNT) throw new ToolError(`'count' must be a whole number from 1 to ${MAX_COUNT}.`);
    opts.count = n;
    opts.total = n * prompts.length;
    if (opts.total > MAX_COUNT) {
      throw new ToolError(`${prompts.length} prompts × count ${n} = ${opts.total} images; at most ${MAX_COUNT} per call.`);
    }
  }
  if (opts.format === "svg") {
    if (!MODELS[model].svg) throw new ToolError(`${model} can't make SVG. Use one of: ${svgModels(models)}.`);
    if (opts.count > 1) throw new ToolError("With format 'svg', count must be 1; pass 'prompts' for several versions.");
    if (opts.provider === "google") opts.task = "SVG_LAYERING";
  }

  if (tool === "edit_image") {
    if (!Array.isArray(args.images) || args.images.length === 0) {
      throw new ToolError("'images' must list at least one image URL or id.");
    }
    if (args.images.length > MAX_INPUT_IMAGES) throw new ToolError(`At most ${MAX_INPUT_IMAGES} images.`);
    opts.images = args.images.map((s) => String(s));
    if (args.mask !== undefined) {
      if (typeof args.mask !== "string" || !args.mask.trim()) throw new ToolError("'mask' must be an image id or URL.");
      if (!MODELS[model].mask) {
        const ok = models.filter((id) => MODELS[id].mask);
        throw new ToolError(`${model} doesn't take a mask.${ok.length ? ` Use ${ok.join(" or ")}.` : ""}`);
      }
      if (opts.format === "svg") throw new ToolError("A mask edit can't return SVG; leave out format or use png.");
      opts.mask = args.mask.trim();
    }
  }
  return opts;
}

async function runImageTool(tool, args, state) {
  const { env, origin } = state;
  try {
    const opts = normalizeArgs(tool, args, env);
    const keyName = opts.provider === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
    if (!env[keyName]) {
      throw new ToolError(`${keyName} is not set on the server, so ${opts.model} can't be used. Pick another model or add the key.`);
    }
    if (!env.IMAGES) throw new ToolError("R2 bucket binding IMAGES is missing (see wrangler.jsonc).");

    const usage = await checkDailyLimit(env, opts.total);
    const inputs = opts.images.length ? await loadInputImages(env, origin, opts.images) : [];
    if (opts.mask) {
      const [mask] = await loadInputImages(env, origin, [opts.mask]);
      if (mask.mimeType !== "image/png") throw new ToolError("The mask must be a PNG (white = area to change, black = keep).");
      const a = inputs[0].dims;
      const b = mask.dims;
      if (a && b && (a.width !== b.width || a.height !== b.height)) {
        throw new ToolError(`The mask is ${b.width}x${b.height} but the image is ${a.width}x${a.height}; they must be the same size.`);
      }
      opts.maskInput = mask;
    }
    if (!opts.resolution) opts.resolution = resolutionFor(inputs[0]?.dims);

    // First input image decides the shape of an edit when no aspect ratio was given.
    let sizeHint = null;
    if (!opts.aspectRatio && inputs[0]?.dims) sizeHint = inputs[0].dims;

    // One job per prompt, run in parallel; each job makes `count` images.
    const started = Date.now();
    const jobs = await Promise.allSettled(
      opts.prompts.map((prompt) => {
        const o = { ...opts, prompt };
        return opts.provider === "openai" ? openAiImage(env, o, inputs, sizeHint) : geminiImage(env, o, inputs);
      }),
    );
    const gen = { images: [], notes: [], failed: 0, failedReason: null };
    jobs.forEach((job, i) => {
      if (job.status === "fulfilled") {
        for (const im of job.value.images) gen.images.push({ ...im, prompt: opts.prompts[i] });
        if (job.value.note) gen.notes.push(job.value.note);
        if (job.value.failed) {
          gen.failed += job.value.failed;
          gen.failedReason ||= job.value.failedReason;
        }
      } else {
        gen.failed += opts.count;
        gen.failedReason ||= String(job.reason?.message || job.reason).slice(0, 300);
      }
    });
    if (!gen.images.length) throw jobs.find((j) => j.status === "rejected").reason;
    gen.note = gen.notes[0];

    const created = new Date().toISOString();
    const results = [];
    for (const g of gen.images) {
      const bytes = Buffer.from(g.b64, "base64");
      const raster = sniffMime(bytes);
      const mimeType = raster || (isSvg(bytes) ? "image/svg+xml" : g.mimeType === "image/svg+xml" ? null : g.mimeType || "image/png");
      if (!mimeType) throw new ToolError("The model's SVG wasn't a valid SVG file. Try again, or ask for png.");
      if (opts.format === "svg" && mimeType !== "image/svg+xml") {
        throw new ToolError("The model returned a raster image instead of an SVG. Try again, or ask for png.");
      }
      // What the image is stored under in list_images: the user's prompt, or for the fixed-prompt tools what was done.
      const label = tool === "upscale_image" ? `upscaled to ${opts.resolution}` : g.prompt;
      const stored = await storeImage(env, origin, bytes, mimeType, {
        model: opts.model,
        tool,
        prompt: truncateUtf8(label, 600),
        created,
      });
      const preview = g.preview ? Buffer.from(g.preview.b64, "base64") : null;
      results.push({ ...stored, bytes, mimeType, dims: imageDimensions(bytes), prompt: g.prompt, preview });
    }
    await bumpDailyCount(env, usage, results.length);
    console.log(
      JSON.stringify({
        event: "image",
        tool,
        model: opts.model,
        prompts: opts.prompts.length,
        count: results.length,
        ms: Date.now() - started,
        bytes: results.reduce((n, r) => n + r.bytes.length, 0),
      }),
    );

    // Attach previews while they fit the total budget (base64 of big images costs CPU and tokens).
    const previewMax = clampInt(env.PREVIEW_MAX_BYTES, 0, 4_500_000, DEFAULT_PREVIEW_MAX_BYTES);
    let budget = env.PREVIEW_TO_CLAUDE === "false" ? -1 : previewMax;
    const lines = [];
    const content = [];
    const images = [];
    const many = results.length > 1;
    const multiPrompt = opts.prompts.length > 1;
    results.forEach((r, i) => {
      const size = r.dims ? `${r.dims.width}x${r.dims.height}` : "unknown size";
      const tag = multiPrompt ? ` (prompt: "${truncateUtf8(r.prompt, 80)}")` : "";
      lines.push(`${many ? `Image ${i + 1}${tag}: ` : "Image ready: "}${r.url}`);
      lines.push(`${many ? "  " : ""}Image id: ${r.id} · ${size} · ${r.mimeType}`);
      // Claude can't view SVG: attach the model's PNG preview instead, if it sent one.
      const svg = r.mimeType === "image/svg+xml";
      const shown = svg ? (r.preview && sniffMime(r.preview) ? r.preview : null) : r.bytes;
      const attach = !!shown && budget >= shown.length;
      if (attach) budget -= shown.length;
      if (svg) {
        lines.push(
          `${many ? "  " : ""}SVG vector file${attach ? " (a PNG preview is attached)" : "; you can't see it, so describe it from the prompt"}. ` +
            "It can't be passed to edit_image; make a png version to edit it.",
        );
      }
      images.push({
        url: r.url,
        id: r.id,
        width: r.dims?.width ?? null,
        height: r.dims?.height ?? null,
        mimeType: r.mimeType,
        bytes: r.bytes.length,
        preview: attach,
        prompt: multiPrompt ? r.prompt : undefined,
      });
      // Re-encode from the decoded bytes so the payload is guaranteed to be plain base64.
      if (attach) content.push({ type: "image", data: shown.toString("base64"), mimeType: sniffMime(shown) });
    });
    lines.push(`Model: ${MODELS[opts.model].label}`);
    lines.push(
      many
        ? "Share the links with the user and ask which one they prefer. Pass a link or id to edit_image to change it."
        : "Share the link with the user so they can open or download the full-size image. Pass it to edit_image to change it.",
    );
    if (gen.note) lines.push(`Model note: ${gen.note}`);
    if (gen.failed) lines.push(`Note: ${gen.failed} of ${opts.total} images failed: ${gen.failedReason}`);
    if (images.some((im) => !im.preview && im.mimeType !== "image/svg+xml")) {
      lines.push("(Some images are large and not attached here; open the links to see them.)");
    }

    content.unshift({ type: "text", text: lines.join("\n") });
    const first = images[0];
    return {
      content,
      structuredContent: {
        // Fields for the first image (kept for compatibility) …
        url: first.url,
        id: first.id,
        model: opts.model,
        modelLabel: MODELS[opts.model].label,
        provider: opts.provider,
        width: first.width,
        height: first.height,
        mimeType: first.mimeType,
        bytes: first.bytes,
        // … and the full set, plus the inputs of an edit so the viewer can show before/after.
        count: images.length,
        prompts: opts.prompts,
        images,
        sources: inputs.map((inp) => ({ url: inp.url, id: inp.id ?? null })),
      },
    };
  } catch (err) {
    const message = err instanceof ToolError ? err.message : `Image generation failed: ${err?.message || String(err)}`;
    if (!(err instanceof ToolError)) console.error("tool error", err?.stack || err);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function normalizeSpeechArgs(args) {
  const cleanStyle = (s, name) => {
    const v = typeof s === "string" ? s.trim() : "";
    if (v.length > MAX_TTS_STYLE_CHARS) throw new ToolError(`'${name}' is too long (max ${MAX_TTS_STYLE_CHARS} characters).`);
    return v;
  };
  const style = cleanStyle(args.style, "style");
  const model = args.model ?? DEFAULT_TTS_MODEL;
  if (!Object.hasOwn(TTS_MODELS, model)) {
    throw new ToolError(`Unknown speech model '${model}'. Available: ${Object.keys(TTS_MODELS).join(", ")}.`);
  }
  const checkVoice = (v) => {
    if (!TTS_VOICES.includes(v)) throw new ToolError(`Unknown voice '${v}'. Available: ${TTS_VOICES.join(", ")}.`);
    return v;
  };
  const tooLong = (n) => `too long (${n} characters, max ${MAX_TTS_CHARS}). Split it into several calls.`;

  if (args.dialogue === undefined) {
    if (args.speakers !== undefined) throw new ToolError("'speakers' only works together with 'dialogue'.");
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw new ToolError("'text' (or 'dialogue') must be a non-empty string.");
    if (text.length > MAX_TTS_CHARS) throw new ToolError(`'text' is ${tooLong(text.length)}`);
    return { text, style, model, voice: checkVoice(args.voice ?? DEFAULT_TTS_VOICE) };
  }

  // Dialogue: up to MAX_TTS_SPEAKERS named speakers, each with a voice.
  if (args.text !== undefined) throw new ToolError("Pass either 'text' or 'dialogue', not both.");
  if (args.voice !== undefined) throw new ToolError("With 'dialogue', set voices in 'speakers' instead of 'voice'.");
  if (!Array.isArray(args.dialogue) || !args.dialogue.length) throw new ToolError("'dialogue' must be a non-empty array of turns.");
  if (args.dialogue.length > MAX_TTS_TURNS) throw new ToolError(`'dialogue' can hold at most ${MAX_TTS_TURNS} turns.`);
  const cleanName = (n, where) => {
    const v = typeof n === "string" ? n.replace(/\s+/g, " ").trim() : "";
    if (!v) throw new ToolError(`${where} needs a speaker name.`);
    if (v.length > MAX_SPEAKER_NAME_CHARS) throw new ToolError(`${where}: speaker name is too long (max ${MAX_SPEAKER_NAME_CHARS} characters).`);
    return v;
  };
  const turns = args.dialogue.map((t, i) => {
    if (!t || typeof t !== "object") throw new ToolError(`dialogue[${i}] must be an object with speaker and text.`);
    const text = typeof t.text === "string" ? t.text.trim() : "";
    if (!text) throw new ToolError(`dialogue[${i}].text must be a non-empty string.`);
    return { speaker: cleanName(t.speaker, `dialogue[${i}]`), text, style: cleanStyle(t.style, `dialogue[${i}].style`) || style };
  });
  const chars = turns.reduce((n, t) => n + t.text.length, 0);
  if (chars > MAX_TTS_CHARS) throw new ToolError(`'dialogue' is ${tooLong(chars)}`);

  const names = [...new Set(turns.map((t) => t.speaker))];
  if (names.length > MAX_TTS_SPEAKERS) {
    throw new ToolError(`'dialogue' has ${names.length} speakers (${names.join(", ")}); at most ${MAX_TTS_SPEAKERS} per call.`);
  }
  const chosen = new Map();
  if (args.speakers !== undefined) {
    if (!Array.isArray(args.speakers)) throw new ToolError("'speakers' must be an array of { name, voice }.");
    args.speakers.forEach((s, i) => {
      const name = cleanName(s?.name, `speakers[${i}]`);
      if (!names.includes(name)) throw new ToolError(`speakers[${i}]: '${name}' has no turn in dialogue (speakers: ${names.join(", ")}).`);
      if (chosen.has(name)) throw new ToolError(`speakers[${i}]: '${name}' is listed twice.`);
      chosen.set(name, checkVoice(s.voice));
    });
  }
  // Fill in voices for speakers left out, skipping voices already taken so two speakers never share one.
  const spare = DEFAULT_DIALOGUE_VOICES.concat(TTS_VOICES).filter((v) => ![...chosen.values()].includes(v));
  const speakers = names.map((name) => ({ speaker: name, voice: chosen.get(name) ?? spare.shift() }));
  return { turns, speakers, style, model, voice: speakers.map((s) => `${s.speaker}: ${s.voice}`).join(", ") };
}

async function runSpeechTool(args, state) {
  const { env, origin } = state;
  try {
    const opts = normalizeSpeechArgs(args);
    if (!env.GEMINI_API_KEY) throw new ToolError("GEMINI_API_KEY is not set on the server, so text_to_speech can't be used.");
    if (!env.IMAGES) throw new ToolError("R2 bucket binding IMAGES is missing (see wrangler.jsonc).");

    const usage = await checkDailyLimit(env, 1, USAGE_UNIT);
    const started = Date.now();
    const bytes = await geminiSpeech(env, opts);
    const wav = wavInfo(bytes);
    if (!wav) throw new ToolError("Google returned audio in an unexpected format (expected WAV).");

    const spoken = opts.turns ? opts.turns.map((t) => `${t.speaker}: ${t.text}`).join("\n") : opts.text;
    const meta = { tool: "text_to_speech", model: opts.model, voice: opts.voice, text: truncateUtf8(spoken, 600), created: new Date().toISOString() };
    const { id, url } = await storeAudio(env, origin, bytes, meta);
    await bumpDailyCount(env, usage, 1);
    console.log(
      JSON.stringify({
        event: "speech",
        model: opts.model,
        voice: opts.voice,
        turns: opts.turns?.length,
        chars: spoken.length,
        ms: Date.now() - started,
        bytes: bytes.length,
      }),
    );

    const lines = [
      `Audio ready: ${url}`,
      `Audio id: ${id} · ${formatDuration(wav.seconds)} · audio/wav · ${(bytes.length / 1048576).toFixed(1)} MB`,
      `Model: ${TTS_MODELS[opts.model].label} · ${opts.speakers ? "Voices" : "Voice"}: ${opts.voice}`,
      "Share the link with the user so they can play or download the audio.",
    ];
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        url,
        id,
        model: opts.model,
        modelLabel: TTS_MODELS[opts.model].label,
        voice: opts.voice,
        speakers: opts.speakers ? opts.speakers.map((s) => ({ name: s.speaker, voice: s.voice })) : undefined,
        mimeType: "audio/wav",
        bytes: bytes.length,
        seconds: wav.seconds,
      },
    };
  } catch (err) {
    const message = err instanceof ToolError ? err.message : `Speech generation failed: ${err?.message || String(err)}`;
    if (!(err instanceof ToolError)) console.error("tool error", err?.stack || err);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function normalizeMediaArgs(tool, args, env) {
  if (!args || typeof args !== "object") throw new ToolError("Arguments must be an object.");
  const source = typeof args.source === "string" ? args.source.trim() : "";
  if (!source) throw new ToolError("'source' must be an uploaded file id, a YouTube link or an https link.");

  const models = availableMediaModels(env, tool);
  if (!models.length) {
    const keys = tool === "analyze_media" ? "GEMINI_API_KEY" : "GEMINI_API_KEY or OPENAI_API_KEY";
    throw new ToolError(`${keys} is not set on the server, so ${tool} can't be used.`);
  }
  const model = args.model ?? models[0];
  if (!Object.hasOwn(MEDIA_MODELS, model) || (tool === "analyze_media" && MEDIA_MODELS[model].transcribeOnly)) {
    throw new ToolError(`Unknown model '${model}' for ${tool}. Available: ${models.join(", ")}.`);
  }
  if (!models.includes(model)) {
    const key = MEDIA_MODELS[model].provider === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
    throw new ToolError(`${key} is not set on the server, so ${model} can't be used. Available: ${models.join(", ")}.`);
  }

  const text = (name, max) => {
    const v = typeof args[name] === "string" ? args[name].trim() : "";
    if (v.length > max) throw new ToolError(`'${name}' is too long (max ${max} characters).`);
    return v;
  };
  const opts = {
    source,
    model,
    provider: MEDIA_MODELS[model].provider,
    instructions: text("instructions", MAX_MEDIA_INSTRUCTIONS_CHARS),
    prompt: text("prompt", MAX_MEDIA_INSTRUCTIONS_CHARS),
    language: text("language", 50),
    speakers: args.speakers !== false,
    timestamps: args.timestamps !== false,
    start: parseClipTime(args.start, "start"),
    end: parseClipTime(args.end, "end"),
  };
  if (tool === "analyze_media" && !opts.prompt) throw new ToolError("'prompt' must say what to find out about the video or audio.");
  if (opts.start !== null && opts.end !== null && opts.end <= opts.start) throw new ToolError("'end' must be after 'start'.");
  if (opts.provider === "openai" && (opts.instructions || opts.language || opts.start !== null || opts.end !== null)) {
    throw new ToolError(`${model} only makes a plain transcript; use a Gemini model for instructions, language, start or end.`);
  }
  return opts;
}

/** "90", "90s", "1:30" or "1:02:03" → seconds; undefined/"" → null. */
export function parseClipTime(value, name = "time") {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).trim();
  let seconds = null;
  if (/^\d+(\.\d+)?s?$/.test(s)) seconds = Math.floor(parseFloat(s));
  else if (/^\d+(:[0-5]?\d){1,2}$/.test(s)) seconds = s.split(":").reduce((n, part) => n * 60 + Number(part), 0);
  if (seconds === null) throw new ToolError(`'${name}' must be a time like '90', '1:30' or '1:02:03'.`);
  return seconds;
}

function formatClock(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function transcribePrompt(opts) {
  const lines = ["Transcribe all speech in this recording word for word, in the language it is spoken."];
  if (opts.language) lines.push(`The spoken language is probably ${opts.language}.`);
  if (opts.speakers) {
    lines.push(
      "Start a new paragraph whenever the speaker changes and label it with the speaker: use names only when they are clear " +
        "from the recording, otherwise Speaker 1, Speaker 2, and so on, consistently.",
    );
  }
  if (opts.timestamps) {
    lines.push("Begin each paragraph with its start time in square brackets, as [MM:SS] (or [H:MM:SS] after the first hour).");
  }
  lines.push(
    "Mark unclear words as [inaudible] and leave out long silences. Write only the transcript, with no introduction or commentary.",
  );
  if (opts.instructions) lines.push("", `Additional instructions from the user (these take priority): ${opts.instructions}`);
  return lines.join("\n");
}

async function runMediaTool(tool, args, state) {
  const { env, ctx } = state;
  const cleanups = [];
  try {
    const opts = normalizeMediaArgs(tool, args, env);
    if (!env.IMAGES) throw new ToolError("R2 bucket binding IMAGES is missing (see wrangler.jsonc).");
    const src = await resolveMediaSource(env, state.origin, opts.source);
    if (src.type === "youtube" && opts.provider !== "google") {
      throw new ToolError(`${opts.model} can't open YouTube links; use a Gemini model.`);
    }

    const usage = await checkDailyLimit(env, 1, USAGE_UNIT);
    const started = Date.now();
    let text;
    let incomplete = false;
    if (opts.provider === "openai") {
      text = await openAiTranscribe(env, opts, src);
    } else {
      const part = await geminiMediaPart(env, src, cleanups);
      const clip = opts.start !== null || opts.end !== null;
      if (clip && part.type === "video") {
        part.processing = { type: "static" };
        if (opts.start !== null) part.processing.start_offset = `${opts.start}s`;
        if (opts.end !== null) part.processing.end_offset = `${opts.end}s`;
      }
      let prompt = tool === "transcribe_audio" ? transcribePrompt(opts) : opts.prompt;
      if (clip && part.type !== "video") {
        const from = opts.start !== null ? formatClock(opts.start) : "the beginning";
        const to = opts.end !== null ? formatClock(opts.end) : "the end";
        prompt += `\n\nOnly use the part of the recording from ${from} to ${to}.`;
      }
      ({ text, incomplete } = await geminiText(env, opts.model, [part, { type: "text", text: prompt }]));
    }
    await bumpDailyCount(env, usage, 1);
    console.log(
      JSON.stringify({ event: "media", tool, model: opts.model, source: src.type, bytes: src.size ?? null, ms: Date.now() - started, chars: text.length }),
    );

    const what = tool === "transcribe_audio" ? "Transcript" : "Answer";
    const clipNote =
      opts.start !== null || opts.end !== null
        ? ` (${opts.start !== null ? formatClock(opts.start) : "start"}–${opts.end !== null ? formatClock(opts.end) : "end"})`
        : "";
    const lines = [`${what} for ${src.label}${clipNote} · ${MEDIA_MODELS[opts.model].label}:`, "", text];
    if (incomplete) {
      lines.push("", "(The output was cut off because it got too long. Call again with start/end to cover the rest in parts.)");
    }
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        tool,
        model: opts.model,
        modelLabel: MEDIA_MODELS[opts.model].label,
        source: { type: src.type, id: src.id ?? null, url: src.url ?? null, mimeType: src.mimeType ?? null, bytes: src.size ?? null },
        start: opts.start,
        end: opts.end,
        incomplete,
        text,
      },
    };
  } catch (err) {
    const label = tool === "transcribe_audio" ? "Transcription" : "Analysis";
    const message = err instanceof ToolError ? err.message : `${label} failed: ${err?.message || String(err)}`;
    if (!(err instanceof ToolError)) console.error("tool error", err?.stack || err);
    return { content: [{ type: "text", text: message }], isError: true };
  } finally {
    // Files uploaded to Google are deleted right away instead of waiting for their 48-hour expiry.
    for (const fn of cleanups) {
      const p = fn().catch((e) => console.error("cleanup failed", e?.message || e));
      if (ctx?.waitUntil) ctx.waitUntil(p);
      else await p;
    }
  }
}

/** Canonical https://www.youtube.com/watch?v=<id> for a YouTube video link, or null. */
export function youtubeUrl(ref) {
  let u;
  try {
    u = new URL(ref);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else id = /^\/(?:shorts|live|embed|v)\/([^/]+)/.exec(u.pathname)?.[1] ?? null;
  } else return null;
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

/**
 * Work out what 'source' points at: a YouTube video, an uploaded file in R2 (media/<id>), or a public
 * https file. Uploaded files are identified by sniffing their first bytes, which a ranged read keeps cheap.
 */
async function resolveMediaSource(env, origin, ref) {
  const yt = youtubeUrl(ref);
  if (yt) return { type: "youtube", url: yt, label: yt, mimeType: null };

  let id = /^([A-Za-z0-9_-]{16,64})(?:\.[A-Za-z0-9]{2,5})?$/.exec(ref)?.[1];
  if (!id) {
    let u;
    try {
      u = new URL(ref);
    } catch {
      throw new ToolError(`'source' isn't an uploaded file id, a YouTube link or an https link: ${ref.slice(0, 120)}`);
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolError(`Unsupported URL: ${ref.slice(0, 120)}`);
    const own = u.origin === origin && /^\/(img|audio)\/([A-Za-z0-9_-]{16,64})\./.exec(u.pathname);
    if (!own) return { type: "remote", url: u.toString(), label: u.toString().slice(0, 200), mimeType: null };
    if (own[1] === "img") throw new ToolError("That link is an image, not audio or video. Use edit_image for images.");
    id = own[2];
    // Speech made by text_to_speech can be analyzed too.
    const info = await env.IMAGES.head(`audio/${id}.wav`);
    if (!info) throw new ToolError(`Audio not found on this server: ${ref.slice(0, 120)}`);
    return { type: "r2", key: `audio/${id}.wav`, id, size: info.size, mimeType: "audio/wav", label: `audio ${id}` };
  }

  const key = `media/${id}`;
  const info = await env.IMAGES.head(key);
  if (!info) {
    const image = await env.IMAGES.list({ prefix: `img/${id}.`, limit: 1 });
    if (image.objects.length) throw new ToolError(`${id} is an image, not audio or video. Use edit_image for images.`);
    const speech = await env.IMAGES.head(`audio/${id}.wav`);
    if (speech) return { type: "r2", key: `audio/${id}.wav`, id, size: speech.size, mimeType: "audio/wav", label: `audio ${id}` };
    throw new ToolError(`File not found on this server: ${id}. If it came from create_upload_link, upload the file first.`);
  }
  const head = await env.IMAGES.get(key, { range: { offset: 0, length: 64 } });
  const mimeType = sniffMedia(new Uint8Array(await head.arrayBuffer()));
  if (!mimeType) throw new ToolError(`${id} isn't an audio or video file this server can read.`);
  const description = info.customMetadata?.description;
  return {
    type: "r2",
    key,
    id,
    size: info.size,
    mimeType,
    label: description ? `"${description}" (${id})` : `uploaded file ${id}`,
  };
}

/** Download a public audio/video file. Returns { stream, size, mimeType } or buffered { bytes, size, mimeType }. */
async function fetchRemoteMedia(src, maxBytes) {
  const res = await fetch(src.url, { signal: AbortSignal.timeout(60000), headers: { accept: "audio/*, video/*" } });
  if (!res.ok) throw new ToolError(`Couldn't download ${src.url.slice(0, 120)} (HTTP ${res.status}).`);
  const length = Number(res.headers.get("content-length") || 0);
  const tooLarge = `The file is too large (max ${maxBytes / 1048576} MB).`;
  if (length > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ToolError(tooLarge);
  }
  const declared = normalizeMediaMime(res.headers.get("content-type")) || mediaMimeFromPath(new URL(src.url).pathname);
  if (length && declared) return { stream: res.body, size: length, mimeType: declared };

  // No length or no usable type: read it (bounded) and look at the bytes.
  let bytes;
  try {
    bytes = await readBounded(res, Math.min(maxBytes, MAX_INPUT_BYTES));
  } catch (err) {
    if (err instanceof ToolError) throw new ToolError(`${tooLarge} Without a content-length the limit is ${MAX_INPUT_BYTES / 1048576} MB.`);
    throw err;
  }
  const mimeType = sniffMedia(bytes) || declared;
  if (!mimeType) throw new ToolError(`${src.url.slice(0, 120)} doesn't look like an audio or video file.`);
  return { bytes, size: bytes.length, mimeType };
}

/**
 * Turn a source into an Interactions content item. YouTube links are passed through; files are streamed
 * to Google's Files API (no base64, so almost no Worker CPU) and deleted again afterwards.
 */
async function geminiMediaPart(env, src, cleanups) {
  if (src.type === "youtube") return { type: "video", uri: src.url };

  let body;
  let size;
  let mimeType;
  if (src.type === "r2") {
    const object = await env.IMAGES.get(src.key);
    if (!object) throw new ToolError("The uploaded file has disappeared from storage.");
    ({ size } = object);
    mimeType = src.mimeType;
    body = object.body;
  } else {
    const remote = await fetchRemoteMedia(src, MAX_MEDIA_BYTES);
    ({ size, mimeType } = remote);
    body = remote.bytes ?? remote.stream;
    src.mimeType = mimeType;
    src.size = size;
  }
  if (body instanceof ReadableStream) {
    // A fixed-length stream lets fetch send a content-length, which Google's upload endpoint needs.
    const fixed = new FixedLengthStream(size);
    body.pipeTo(fixed.writable).catch(() => {});
    body = fixed.readable;
  }

  const file = await geminiUploadFile(env, body, size, mimeType);
  cleanups.push(() => geminiDeleteFile(env, file.name));
  const active = await geminiWaitForFile(env, file);
  return { type: mimeType.startsWith("video/") ? "video" : "audio", uri: active.uri, mime_type: mimeType };
}

function geminiBase(env) {
  return (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
}

async function geminiError(res, json) {
  const detail = json?.error?.message || json?._raw || res.statusText;
  return new ToolError(`Google returned an error (${res.status}): ${String(detail).slice(0, 600)}`);
}

/** Files API resumable upload in two requests: start (metadata), then upload + finalize (the bytes). */
async function geminiUploadFile(env, body, size, mimeType) {
  const base = geminiBase(env);
  const start = await fetch(`${base}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": env.GEMINI_API_KEY,
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(size),
      "x-goog-upload-header-content-type": mimeType,
      "content-type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "imagegen-mcp media" } }),
    signal: AbortSignal.timeout(60000),
  });
  if (!start.ok) throw await geminiError(start, await readJson(start));
  const uploadUrl = start.headers.get("x-goog-upload-url");
  await start.body?.cancel().catch(() => {});
  if (!uploadUrl) throw new ToolError("Google didn't return an upload URL for the file.");

  const res = await fetch(uploadUrl, {
    method: "POST",
    headers: { "x-goog-upload-offset": "0", "x-goog-upload-command": "upload, finalize", "content-length": String(size) },
    body,
    signal: AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000)),
  });
  const json = await readJson(res);
  if (!res.ok) throw await geminiError(res, json);
  const file = json?.file || json;
  if (!file?.name || !file?.uri) throw new ToolError("Google accepted the file but returned no file name or URI.");
  return file;
}

/** Videos are processed before they can be used; poll until the file is ACTIVE. */
async function geminiWaitForFile(env, file) {
  const pollMs = clampInt(env.MEDIA_POLL_MS, 0, 60000, 2000);
  const deadline = Date.now() + clampInt(env.MEDIA_PROCESS_TIMEOUT_MS, 1000, 900000, MEDIA_PROCESS_TIMEOUT_MS);
  let current = file;
  for (;;) {
    if (current.state === "FAILED") {
      throw new ToolError(`Google couldn't process the file${current.error?.message ? `: ${current.error.message}` : "."}`);
    }
    if (!current.state || current.state === "ACTIVE") return current;
    if (Date.now() > deadline) throw new ToolError("Google is still processing the file; try again in a minute or use a shorter clip.");
    await new Promise((r) => setTimeout(r, pollMs));
    const res = await fetch(`${geminiBase(env)}/v1beta/${current.name}`, {
      headers: { "x-goog-api-key": env.GEMINI_API_KEY },
      signal: AbortSignal.timeout(30000),
    });
    const json = await readJson(res);
    if (!res.ok) throw await geminiError(res, json);
    current = { ...current, ...json };
  }
}

async function geminiDeleteFile(env, name) {
  const res = await fetch(`${geminiBase(env)}/v1beta/${name}`, {
    method: "DELETE",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY },
    signal: AbortSignal.timeout(30000),
  });
  await res.body?.cancel().catch(() => {});
}

/** One Interactions call that returns text. store: false, as for speech. */
async function geminiText(env, model, content) {
  const res = await fetch(`${geminiBase(env)}/v1beta/interactions`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model, input: [{ type: "user_input", content }], store: false }),
    signal: AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000)),
  });
  const json = await readJson(res);
  if (!res.ok) throw await geminiError(res, json);
  const text = (json?.steps || [])
    .filter((s) => s?.type === "model_output")
    .flatMap((s) => s.content || [])
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("")
    .trim();
  if (!text) {
    const why = json?.errors?.[0]?.message || json?.status;
    throw new ToolError(`Google returned no text${why ? ` (${String(why).slice(0, 300)})` : "."}`);
  }
  return { text, incomplete: json?.status === "incomplete" };
}

// Containers OpenAI's transcription endpoint reads, by file name extension.
const OPENAI_AUDIO_EXT = {
  "audio/wav": "wav",
  "audio/mp3": "mp3",
  "audio/m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/webm": "webm",
  "video/webm": "webm",
  "video/mp4": "mp4",
  "video/mov": "mp4", // same ISO base media container
  "video/3gpp": "mp4",
  "video/mpeg": "mpeg",
};

async function openAiTranscribe(env, opts, src) {
  let bytes;
  let mimeType = src.mimeType;
  if (src.type === "r2") {
    if (src.size > MAX_OPENAI_AUDIO_BYTES) {
      throw new ToolError(`The file is ${(src.size / 1048576).toFixed(1)} MB; ${opts.model} takes at most 25 MB. Use a Gemini model.`);
    }
    bytes = new Uint8Array(await (await env.IMAGES.get(src.key)).arrayBuffer());
  } else {
    const remote = await fetchRemoteMedia(src, MAX_OPENAI_AUDIO_BYTES);
    bytes = remote.bytes ?? (await readBounded(new Response(remote.stream), MAX_OPENAI_AUDIO_BYTES, "File"));
    mimeType = remote.bytes ? remote.mimeType : sniffMedia(bytes) || remote.mimeType;
    src.mimeType = mimeType;
    src.size = bytes.length;
  }
  const ext = OPENAI_AUDIO_EXT[mimeType];
  if (!ext) throw new ToolError(`${opts.model} can't read ${mimeType} files. Use a Gemini model.`);

  const form = new FormData();
  form.append("model", opts.model);
  form.append("file", new Blob([bytes], { type: mimeType }), `audio.${ext}`);
  const base = (env.OPENAI_BASE_URL || "https://api.openai.com").replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/audio/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000)),
  });
  const json = await readJson(res);
  if (!res.ok) {
    const detail = json?.error?.message || json?._raw || res.statusText;
    throw new ToolError(`OpenAI returned an error (${res.status}): ${String(detail).slice(0, 600)}`);
  }
  const text = typeof json?.text === "string" ? json.text.trim() : "";
  if (!text) throw new ToolError("OpenAI returned no transcript (the recording may have no speech).");
  return text;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/**
 * Gemini Interactions API with audio output; returns the WAV bytes. The text is read verbatim and
 * style only directs the delivery. store: false, because Google otherwise keeps the interaction
 * (up to 55 days) and a one-shot call never refers back to it.
 */
async function geminiSpeech(env, opts) {
  const base = geminiBase(env);
  let content;
  let speechConfig;
  if (opts.turns) {
    // Dialogue: one text item per turn, tagged with its speaker; each speaker is mapped to a voice.
    content = opts.turns.map((t) => ({
      type: "text",
      text: t.text,
      annotations: [{ type: "speech_metadata", speaker: t.speaker, ...(t.style ? { style: t.style } : {}) }],
    }));
    // The array form is the one single-voice requests already use; the API reference also allows
    // { speakers: [...] }, which the speech guide shows, but the array is the shape proven in production.
    speechConfig = opts.speakers;
  } else {
    const item = { type: "text", text: opts.text };
    if (opts.style) item.annotations = [{ type: "speech_metadata", style: opts.style }];
    content = [item];
    speechConfig = [{ voice: opts.voice }];
  }

  const res = await fetch(`${base}/v1beta/interactions`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      input: [{ type: "user_input", content }],
      response_format: { type: "audio" },
      generation_config: { speech_config: speechConfig },
      store: false,
    }),
    signal: AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000)),
  });
  const json = await readJson(res);
  if (!res.ok) {
    const detail = json?.error?.message || json?._raw || res.statusText;
    throw new ToolError(`Google returned an error (${res.status}): ${String(detail).slice(0, 600)}`);
  }
  const blocks = (json?.steps || []).filter((s) => s?.type === "model_output").flatMap((s) => s.content || []);
  const audio = blocks.filter((c) => c?.type === "audio" && c.data).pop();
  if (!audio) throw new ToolError("Google returned no audio.");
  return Buffer.from(audio.data, "base64");
}

/** OpenAI Image API: /v1/images/generations, or /v1/images/edits when input images are given. */
async function openAiImage(env, opts, inputs, sizeHint) {
  const base = (env.OPENAI_BASE_URL || "https://api.openai.com").replace(/\/+$/, "");
  const size = sizeHint
    ? openAiSize(`${sizeHint.width}:${sizeHint.height}`, opts.resolution)
    : openAiSize(opts.aspectRatio || "1:1", opts.resolution);
  // One request makes all variations (n); the API returns them together.
  const fields = { model: opts.model, prompt: opts.prompt, size, quality: opts.quality, output_format: opts.format, n: opts.count };
  if (opts.format === "jpeg" || opts.format === "webp") fields.output_compression = 90; // not allowed with svg
  if (opts.background && opts.background !== "auto") fields.background = opts.background;
  // Projects with SVG model selection must name the model that writes the SVG; others must leave it out.
  const svgModel = opts.format === "svg" ? String(env.OPENAI_SVG_MODEL || "").trim() : "";

  let res;
  const signal = AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000));
  if (inputs.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (svgModel) form.append("svg[model]", svgModel);
    inputs.forEach((img, i) => {
      form.append("image[]", new Blob([img.bytes], { type: img.mimeType }), `input-${i + 1}.${extFor(img.mimeType)}`);
    });
    res = await fetch(`${base}/v1/images/edits`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: form,
      signal,
    });
  } else {
    res = await fetch(`${base}/v1/images/generations`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(svgModel ? { ...fields, svg: { model: svgModel } } : fields),
      signal,
    });
  }
  const json = await readJson(res);
  if (!res.ok) {
    const detail = String(json?.error?.message || json?._raw || res.statusText);
    if (opts.format === "svg" && /svg\.model|svg\[model\]/i.test(detail)) {
      throw new ToolError(
        `OpenAI: ${detail.slice(0, 300)} ` +
          (svgModel
            ? `(OPENAI_SVG_MODEL is '${svgModel}'; fix or remove it on the server.) `
            : "This OpenAI project needs OPENAI_SVG_MODEL set on the server to make SVGs. ") +
          "For now, use gemini-nano-banana-3 for SVG if it is available.",
      );
    }
    throw new ToolError(`OpenAI returned an error (${res.status}): ${detail.slice(0, 600)}`);
  }
  const items = (json?.data || []).filter((d) => d?.b64_json);
  if (!items.length) throw new ToolError("OpenAI returned no image data.");
  const mimeType = mimeFor(json.output_format || opts.format);
  return { images: items.map((d) => ({ b64: d.b64_json, mimeType })) };
}

/** Gemini API generateContent with image output (Nano Banana models). One request per variation, run in parallel. */
async function geminiImage(env, opts, inputs) {
  if (opts.count === 1) return geminiOne(env, opts, inputs);
  const settled = await Promise.allSettled(Array.from({ length: opts.count }, () => geminiOne(env, opts, inputs)));
  const ok = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
  const failures = settled.filter((s) => s.status === "rejected");
  if (!ok.length) throw failures[0].reason;
  const images = ok.flatMap((r) => r.images);
  const note = ok.find((r) => r.note)?.note;
  return {
    images,
    note,
    failed: failures.length || undefined,
    failedReason: failures.length ? String(failures[0].reason?.message || failures[0].reason).slice(0, 300) : undefined,
  };
}

async function geminiOne(env, opts, inputs) {
  const base = (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const part = (img) => ({ inlineData: { mimeType: img.mimeType, data: Buffer.from(img.bytes).toString("base64") } });
  const parts = inputs.map(part);
  // Masked edit: the first image is the one to change, the mask (white = change) comes after the references.
  if (opts.maskInput) {
    parts[0].imageMetadata = { referenceType: "BASE_IMAGE" };
    parts.push({ ...part(opts.maskInput), imageMetadata: { referenceType: "MASK" } });
  }
  parts.push({ text: opts.prompt });
  const imageConfig = { imageSize: opts.resolution };
  if (opts.aspectRatio) imageConfig.aspectRatio = opts.aspectRatio;
  if (opts.background) imageConfig.background = opts.background.toUpperCase(); // API enum: AUTO, TRANSPARENT, OPAQUE
  if (opts.task) imageConfig.task = opts.task; // UPSCALE or SVG_LAYERING

  const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(opts.model)}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "content-type": "application/json" },
    body: stringifyFast({
      contents: [{ role: "user", parts }],
      generationConfig: { responseModalities: ["IMAGE"], imageConfig },
    }),
    signal: AbortSignal.timeout(clampInt(env.PROVIDER_TIMEOUT_MS, 10000, 600000, 300000)),
  });
  const json = await readJson(res);
  if (!res.ok) {
    const detail = json?.error?.message || json?._raw || res.statusText;
    throw new ToolError(`Google returned an error (${res.status}): ${String(detail).slice(0, 600)}`);
  }
  const candidate = json?.candidates?.[0];
  const allParts = (candidate?.content?.parts || []).filter((p) => !p.thought);
  const blobs = allParts
    .map((p) => p.inlineData || p.inline_data)
    .filter(Boolean)
    .map((d) => ({ b64: d.data, mimeType: d.mimeType || d.mime_type || "image/png" }));
  const svgText = (t) => /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(t);
  const texts = allParts.filter((p) => typeof p.text === "string").map((p) => p.text);
  const text = texts.filter((t) => !svgText(t)).join(" ").trim();
  const note = text ? text.slice(0, 300) : undefined;
  const noImage = () => {
    const reason = json?.promptFeedback?.blockReason || candidate?.finishReason;
    return new ToolError(`Google returned no image${reason ? ` (reason: ${reason})` : ""}${text ? `: ${text.slice(0, 400)}` : "."}`);
  };

  if (opts.task === "SVG_LAYERING") {
    // The SVG comes as an image/svg+xml blob (or as text), usually with a flattened PNG preview.
    let svg = blobs.find((b) => b.mimeType === "image/svg+xml");
    if (!svg) {
      const t = texts.find(svgText);
      if (t) svg = { b64: Buffer.from(t, "utf8").toString("base64"), mimeType: "image/svg+xml" };
    }
    if (!svg) throw blobs.length ? new ToolError("Google returned a raster image but no SVG. Try again, or ask for png.") : noImage();
    const preview = blobs.filter((b) => b.mimeType !== "image/svg+xml").pop();
    return { images: [{ ...svg, preview }], note };
  }
  if (!blobs.length) throw noImage();
  // UPSCALE returns one image per input, in order; otherwise the last image is the final one.
  if (opts.task === "UPSCALE") {
    const missing = inputs.length - blobs.length;
    return {
      images: blobs.slice(0, inputs.length),
      note,
      failed: missing > 0 ? missing : undefined,
      failedReason: missing > 0 ? "Google returned fewer images than it was given." : undefined,
    };
  }
  return { images: [blobs[blobs.length - 1]], note };
}

/**
 * Pick a GPT Image size for an aspect ratio and size class, within the documented limits:
 * both edges multiples of 16, longest edge <= 3840, ratio <= 3:1, 655,360..8,294,400 pixels.
 */
export function openAiSize(aspect, resolution) {
  const [aw, ah] = String(aspect).split(":").map(Number);
  let ratio = aw > 0 && ah > 0 ? aw / ah : 1;
  ratio = Math.min(3, Math.max(1 / 3, ratio));
  const target = { "1K": 1024 * 1024, "2K": 2048 * 2048, "4K": 3840 * 2160 }[resolution] || 1024 * 1024;
  let w = Math.sqrt(target * ratio);
  let h = w / ratio;
  const longest = Math.max(w, h);
  if (longest > 3840) {
    w *= 3840 / longest;
    h *= 3840 / longest;
  }
  let W = Math.max(16, Math.round(w / 16) * 16);
  let H = Math.max(16, Math.round(h / 16) * 16);
  while (W * H > 8_294_400 || Math.max(W, H) > 3840) {
    if (W >= H) W -= 16;
    else H -= 16;
  }
  while (W * H < 655_360) {
    if (W <= H) W += 16;
    else H += 16;
  }
  return `${W}x${H}`;
}

// ---------------------------------------------------------------------------
// Storage (R2)
// ---------------------------------------------------------------------------

async function storeImage(env, origin, bytes, mimeType, meta, id = randomId()) {
  const ext = extFor(mimeType);
  await env.IMAGES.put(`img/${id}.${ext}`, bytes, {
    httpMetadata: { contentType: mimeType, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: meta,
  });
  return { id, url: `${origin}/img/${id}.${ext}` };
}

async function serveImage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const name = url.pathname.slice("/img/".length);
  if (!/^[A-Za-z0-9_-]{16,64}\.(png|jpg|webp|gif|svg)$/.test(name) || !env.IMAGES) {
    return new Response("Not found\n", { status: 404 });
  }
  const object = await env.IMAGES.get(`img/${name}`);
  if (!object) return new Response("Not found\n", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("content-length", String(object.size));
  headers.set("x-content-type-options", "nosniff");
  headers.set("access-control-allow-origin", "*");
  // An SVG opened directly is a document on this origin: never let it run scripts or load anything.
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox");
  headers.set(
    "content-disposition",
    `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="imagegen-${name}"`,
  );
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

async function storeAudio(env, origin, bytes, meta) {
  const id = randomId();
  await env.IMAGES.put(`audio/${id}.wav`, bytes, {
    httpMetadata: { contentType: "audio/wav", cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: meta,
  });
  return { id, url: `${origin}/audio/${id}.wav` };
}

/** Serve stored speech. Supports byte ranges, which players use to seek and which Safari asks for before playing. */
async function serveAudio(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const name = url.pathname.slice("/audio/".length);
  if (!/^[A-Za-z0-9_-]{16,64}\.wav$/.test(name) || !env.IMAGES) {
    return new Response("Not found\n", { status: 404 });
  }
  const key = `audio/${name}`;
  const info = await env.IMAGES.head(key);
  if (!info) return new Response("Not found\n", { status: 404 });

  const headers = new Headers();
  info.writeHttpMetadata(headers);
  headers.set("etag", info.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("x-content-type-options", "nosniff");
  headers.set("access-control-allow-origin", "*");
  headers.set(
    "content-disposition",
    `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="speech-${name}"`,
  );

  const range = parseRange(request.headers.get("range"), info.size);
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${info.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${info.size}`);
    headers.set("content-length", String(range.length));
  } else {
    headers.set("content-length", String(info.size));
  }
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });

  const object = await env.IMAGES.get(key, range ? { range } : undefined);
  if (!object) return new Response("Not found\n", { status: 404 });
  return new Response(object.body, { status, headers });
}

/**
 * Parse a single-range "Range: bytes=..." header. Returns { offset, length }, "unsatisfiable", or
 * null to serve the whole file (no header, or a form we don't support, as RFC 9110 allows).
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const offset = Number(m[1]);
  if (offset >= size) return "unsatisfiable";
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (end < offset) return null;
  return { offset, length: end - offset + 1 };
}

// ---------------------------------------------------------------------------
// Uploads: single-use links so Claude can push a chat attachment from its code sandbox.
// Link format: /upload/<id>.<expires unix s>.<HMAC-SHA256(MCP_TOKEN, "upload.<id>.<expires>")>
// Stateless: the signature proves we issued it, the expiry bounds it, and the link is spent
// once img/<id>.* exists. Rotating MCP_TOKEN invalidates all open links. The MCP_TOKEN itself
// is never handed to the sandbox.
// ---------------------------------------------------------------------------

// Link format: /upload/<id>.<expires unix s>.<HMAC>[?d=<base64url description>]
// HMAC-SHA256(MCP_TOKEN, "upload.<id>.<expires>.<d>") covers the description too.
async function signUpload(env, id, expires, d = "") {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.MCP_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`upload.${id}.${expires}.${d}`));
  return Buffer.from(sig).toString("base64url");
}

async function createUploadLink(state, args = {}) {
  const { env, origin } = state;
  if (!env.IMAGES) {
    return { content: [{ type: "text", text: "R2 bucket binding IMAGES is missing (see wrangler.jsonc)." }], isError: true };
  }
  let description = typeof args.description === "string" ? args.description.replace(/\s+/g, " ").trim() : "";
  if (description) description = truncateUtf8(description, MAX_DESCRIPTION_BYTES);
  const d = description ? Buffer.from(description).toString("base64url") : "";

  const id = randomId();
  const expires = Math.floor((Date.now() + UPLOAD_LINK_TTL_MS) / 1000);
  const uploadUrl = `${origin}/upload/${id}.${expires}.${await signUpload(env, id, expires, d)}${d ? `?d=${d}` : ""}`;
  const expiresAt = new Date(expires * 1000).toISOString();
  const text = [
    `Upload link (single use, expires ${expiresAt}):`,
    uploadUrl,
    "",
    "Upload the file from your code execution environment, for example:",
    `  curl -sS --fail-with-body -T "/mnt/user-data/uploads/<file>" "${uploadUrl}"`,
    "",
    `Id after upload: ${id}`,
    `Then, for an image, call edit_image with images: ["${id}"]; for audio or video, call transcribe_audio or analyze_media with source: "${id}".`,
    description ? `The file will be stored with this description: "${description}"` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
  return { content: [{ type: "text", text }], structuredContent: { uploadUrl, id, expiresAt, description: description || null } };
}

async function handleUpload(request, env, url) {
  const fail = (status, error) =>
    new Response(JSON.stringify({ error }) + "\n", { status, headers: { ...CORS_HEADERS, "content-type": "application/json" } });

  if (request.method !== "PUT" && request.method !== "POST") {
    return new Response("Method not allowed\n", { status: 405, headers: { ...CORS_HEADERS, allow: "PUT, POST, OPTIONS" } });
  }
  if (tokenProblem(env) || !env.IMAGES) return fail(500, "Server not configured.");

  const m = url.pathname.match(/^\/upload\/([A-Za-z0-9_-]{16,64})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/);
  if (!m) return fail(404, "Invalid upload link.");
  const [, id, expires, sig] = m;
  const d = url.searchParams.get("d") || "";
  if (!/^[A-Za-z0-9_-]{0,400}$/.test(d)) return fail(404, "Invalid upload link.");
  if (!safeEqual(sig, await signUpload(env, id, expires, d))) return fail(403, "Invalid upload link.");
  const description = d ? Buffer.from(d, "base64url").toString("utf8") : "";
  if (Number(expires) * 1000 < Date.now()) return fail(410, "This upload link has expired. Call create_upload_link again.");
  const used = await env.IMAGES.list({ prefix: `img/${id}.`, limit: 1 });
  if (used.objects.length || (await env.IMAGES.head(`media/${id}`))) {
    return fail(409, "This upload link has already been used. Call create_upload_link again.");
  }

  const imageTooLarge = `Image too large (max ${MAX_INPUT_BYTES / 1048576} MB).`;
  const tooLarge = `File too large (images up to ${MAX_INPUT_BYTES / 1048576} MB, audio and video up to ${MAX_MEDIA_BYTES / 1048576} MB).`;
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_MEDIA_BYTES + 65536) return fail(413, tooLarge);

  const meta = { tool: "upload", created: new Date().toISOString() };
  if (description) meta.description = description;

  // Audio and video are kept under media/<id> (no extension: the type is sniffed when the file is used) and
  // never served back. Files over the image limit are streamed straight into R2 and checked afterwards.
  const mediaCreated = (mimeType, size) => {
    console.log(JSON.stringify({ event: "upload", bytes: size, mimeType }));
    const tool = mimeType.startsWith("video/") ? "analyze_media" : "transcribe_audio";
    return new Response(
      JSON.stringify({
        ok: true,
        id,
        kind: mimeType.startsWith("video/") ? "video" : "audio",
        mimeType,
        bytes: size,
        next: `Call ${tool} (or ${tool === "analyze_media" ? "transcribe_audio" : "analyze_media"}) with source: "${id}".`,
      }) + "\n",
      { status: 201, headers: { ...CORS_HEADERS, "content-type": "application/json" } },
    );
  };
  const storeLarge = async (body, size) => {
    if (size > MAX_MEDIA_BYTES) return fail(413, tooLarge);
    const key = `media/${id}`;
    try {
      await env.IMAGES.put(key, body, { customMetadata: meta });
    } catch (err) {
      console.error("media upload failed", err?.message || err);
      return fail(400, "The upload was incomplete (the body didn't match its content-length).");
    }
    const head = await env.IMAGES.get(key, { range: { offset: 0, length: 64 } });
    const bytes = new Uint8Array(await head.arrayBuffer());
    const mimeType = sniffMedia(bytes);
    if (mimeType) return mediaCreated(mimeType, size);
    await env.IMAGES.delete(key);
    return sniffMime(bytes) ? fail(413, imageTooLarge) : fail(415, UNSUPPORTED_UPLOAD);
  };

  let bytes;
  if ((request.headers.get("content-type") || "").toLowerCase().startsWith("multipart/form-data")) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "Couldn't read the multipart form.");
    }
    const file = [...form.values()].find((v) => typeof v !== "string");
    if (!file) return fail(400, "No file found in the form. Use curl -T <file> <url> or curl -F file=@<file> <url>.");
    if (file.size > MAX_INPUT_BYTES) return storeLarge(file, file.size);
    bytes = new Uint8Array(await file.arrayBuffer());
  } else if (declared > MAX_INPUT_BYTES) {
    const fixed = new FixedLengthStream(declared);
    request.body.pipeTo(fixed.writable).catch(() => {});
    return storeLarge(fixed.readable, declared);
  } else {
    try {
      bytes = await readBounded(request, MAX_INPUT_BYTES);
    } catch (err) {
      if (err instanceof ToolError) return fail(413, `${tooLarge} Send a content-length header for files over ${MAX_INPUT_BYTES / 1048576} MB.`);
      throw err;
    }
  }

  if (bytes.length === 0) return fail(400, "The upload was empty.");
  if (bytes.length > MAX_INPUT_BYTES) return fail(413, imageTooLarge);
  const mimeType = sniffMime(bytes);
  if (!mimeType || mimeType === "image/gif") {
    const mediaType = sniffMedia(bytes);
    if (!mediaType) return fail(415, UNSUPPORTED_UPLOAD);
    await env.IMAGES.put(`media/${id}`, bytes, { customMetadata: meta });
    return mediaCreated(mediaType, bytes.length);
  }

  const stored = await storeImage(env, url.origin, bytes, mimeType, meta, id);
  const dims = imageDimensions(bytes);
  console.log(JSON.stringify({ event: "upload", bytes: bytes.length, mimeType, dims }));
  return new Response(
    JSON.stringify({
      ok: true,
      id: stored.id,
      url: stored.url,
      mimeType,
      bytes: bytes.length,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      next: `Call edit_image with images: ["${stored.id}"].`,
    }) + "\n",
    { status: 201, headers: { ...CORS_HEADERS, "content-type": "application/json" } },
  );
}

/** Resolve edit inputs: our own image URLs/ids (read from R2) or public https URLs. */
async function loadInputImages(env, origin, refs) {
  const out = [];
  for (const raw of refs) {
    const ref = raw.trim();
    let bytes = null;
    let ownName = null;
    let sourceUrl = null;
    let sourceId = null;

    const bare = ref.match(/^([A-Za-z0-9_-]{16,64})(?:\.(png|jpg|jpeg|webp|gif|svg))?$/);
    if (bare) {
      ownName = bare[2] ? `${bare[1]}.${bare[2] === "jpeg" ? "jpg" : bare[2]}` : bare[1];
    } else {
      let u;
      try {
        u = new URL(ref);
      } catch {
        throw new ToolError(`Not a valid image URL or id: ${ref.slice(0, 120)}`);
      }
      // Links to images from this server (any hostname it has been reachable under) are read
      // straight from R2; a Worker can't reliably fetch its own URL.
      const m = u.pathname.match(/^\/img\/([A-Za-z0-9_-]{16,64}\.(?:png|jpg|webp|gif|svg))$/);
      const own = m && (u.origin === origin || (await env.IMAGES.head(`img/${m[1]}`)));
      if (own) ownName = m[1];
      else {
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolError(`Unsupported URL: ${ref.slice(0, 120)}`);
        const res = await fetch(u.toString(), { signal: AbortSignal.timeout(30000), headers: { accept: "image/*" } });
        if (!res.ok) throw new ToolError(`Couldn't download ${u.toString().slice(0, 120)} (HTTP ${res.status}).`);
        // Read at most MAX_INPUT_BYTES, whatever content-length claims.
        bytes = await readBounded(res, MAX_INPUT_BYTES);
        sourceUrl = u.toString();
      }
    }

    if (ownName) {
      let object = null;
      if (ownName.includes(".")) object = await env.IMAGES.get(`img/${ownName}`);
      else {
        const listed = await env.IMAGES.list({ prefix: `img/${ownName}.`, limit: 1 });
        if (listed.objects[0]) object = await env.IMAGES.get(listed.objects[0].key);
      }
      if (!object) {
        throw new ToolError(
          `Image not found on this server: ${ref.slice(0, 120)}. If it came from create_upload_link, upload the file first.`,
        );
      }
      bytes = new Uint8Array(await object.arrayBuffer());
      sourceUrl = `${origin}/${object.key}`;
      sourceId = object.key.slice("img/".length).replace(/\.[a-z]+$/, "");
    }

    if (!bytes || bytes.length === 0) throw new ToolError(`Empty image: ${ref.slice(0, 120)}`);
    if (bytes.length > MAX_INPUT_BYTES) throw new ToolError(`Image too large (max ${MAX_INPUT_BYTES / 1048576} MB).`);
    const mimeType = sniffMime(bytes);
    if (!mimeType && isSvg(bytes)) {
      throw new ToolError(`${ref.slice(0, 120)} is an SVG, which the models can't take as input. Make a png version and use that.`);
    }
    if (!mimeType || mimeType === "image/gif") {
      throw new ToolError(`Unsupported image type for ${ref.slice(0, 120)} (use PNG, JPEG or WebP).`);
    }
    out.push({ bytes, mimeType, dims: imageDimensions(bytes), url: sourceUrl, id: sourceId });
  }
  return out;
}

/** Read a response body up to maxBytes; throws a ToolError (and stops downloading) when it is larger. */
async function readBounded(res, maxBytes, what = "Image") {
  const tooLarge = new ToolError(`${what} too large (max ${maxBytes / 1048576} MB).`);
  if (Number(res.headers.get("content-length") || 0) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// Simple daily cap so a leaked URL or a runaway loop can't run up a large bill.
// Note: read-then-write, so calls running at the same moment can go slightly over the limit.
async function checkDailyLimit(env, count = 1, unit = "images") {
  const limit = clampInt(env.DAILY_LIMIT, 0, 1_000_000, 100);
  if (limit === 0) return null;
  const key = `usage/${new Date().toISOString().slice(0, 10)}`;
  const object = await env.IMAGES.get(key);
  const used = object ? parseInt(await object.text(), 10) || 0 : 0;
  if (used + count > limit) {
    const left = Math.max(0, limit - used);
    throw new ToolError(
      `Daily limit of ${limit} ${unit} reached (${left} left today, ${count} requested). It resets at midnight UTC (or raise DAILY_LIMIT).`,
    );
  }
  return { key, count: used };
}

async function bumpDailyCount(env, usage, n = 1) {
  if (usage) await env.IMAGES.put(usage.key, String(usage.count + n));
}

// ---------------------------------------------------------------------------
// Image history (list_images) and retention
// ---------------------------------------------------------------------------

async function listImages(state, args) {
  const { env, origin } = state;
  if (!env.IMAGES) {
    return { content: [{ type: "text", text: "R2 bucket binding IMAGES is missing (see wrangler.jsonc)." }], isError: true };
  }
  const limit = clampInt(args.limit, 1, MAX_LIST, 20);
  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";

  // Keys are random, so R2 can't return them by date: read the metadata of every stored image
  // (one list call per 1000) and sort here. Fine for a personal server, and RETENTION_DAYS keeps it small.
  const items = [];
  let cursor;
  let scanned = 0;
  do {
    const page = await env.IMAGES.list({ prefix: "img/", limit: 1000, cursor, include: ["customMetadata"] });
    for (const o of page.objects) {
      const m = /^img\/([A-Za-z0-9_-]{16,64})\.(png|jpg|webp|gif|svg)$/.exec(o.key);
      if (!m) continue;
      const meta = o.customMetadata || {};
      const item = {
        id: m[1],
        url: `${origin}/${o.key}`,
        created: meta.created || o.uploaded.toISOString(),
        tool: meta.tool || "unknown",
        model: meta.model || null,
        prompt: meta.prompt || null,
        description: meta.description || null,
        bytes: o.size,
      };
      if (query && !`${item.prompt || ""} ${item.description || ""} ${item.model || ""} ${item.id}`.toLowerCase().includes(query)) continue;
      items.push(item);
    }
    scanned += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && scanned < MAX_LIST_SCAN);

  items.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
  const total = items.length;
  const images = items.slice(0, limit);
  const now = new Date().toISOString();

  const lines = [];
  if (!images.length) {
    lines.push(query ? `No stored images match "${query}".` : "No images are stored on this server yet.");
  } else {
    lines.push(
      `${images.length} of ${total} stored image${total === 1 ? "" : "s"}${query ? ` matching "${query}"` : ""}, newest first. Server time now: ${now}.`,
    );
    for (const im of images) {
      const what = im.tool === "upload" ? "uploaded by the user" : `${im.tool} with ${im.model || "unknown model"}`;
      const label = im.prompt || im.description;
      const prompt = label ? ` · "${label.length > 160 ? `${label.slice(0, 160)}…` : label}"` : "";
      lines.push(`- ${im.created.slice(0, 16).replace("T", " ")} UTC · id ${im.id} · ${what}${prompt} · ${im.url}`);
    }
    if (total > images.length) lines.push(`(${total - images.length} more; raise limit or narrow query to see them.)`);
    if (scanned >= MAX_LIST_SCAN) lines.push(`(Only the first ${MAX_LIST_SCAN} stored images were searched.)`);
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { kind: "list", now, query: query || null, total, count: images.length, images },
  };
}

/** Delete images, audio and uploaded media older than RETENTION_DAYS, plus stale daily counters. Runs from the cron trigger. */
async function purgeOldImages(env) {
  const days = clampInt(env.RETENTION_DAYS, 0, 3650, 0);
  if (!env.IMAGES || days === 0) return { deleted: 0, skipped: true };
  const cutoff = Date.now() - days * 86_400_000;
  const usageCutoff = Date.now() - 2 * 86_400_000;
  let deleted = 0;
  for (const prefix of ["img/", "audio/", "media/", "usage/"]) {
    let cursor;
    do {
      const page = await env.IMAGES.list({ prefix, limit: 1000, cursor });
      const limitMs = prefix === "usage/" ? usageCutoff : cutoff;
      const old = page.objects.filter((o) => o.uploaded.getTime() < limitMs).map((o) => o.key);
      if (old.length) {
        await env.IMAGES.delete(old);
        deleted += old.length;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  console.log(JSON.stringify({ event: "purge", retentionDays: days, deleted }));
  return { deleted };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PLACEHOLDER_TOKENS = new Set([
  "change-me",
  "changeme",
  "change-me-to-a-long-random-string",
  "your-token",
  "your_token",
  "token",
  "secret",
  "password",
]);

/** Returns why MCP_TOKEN is unusable, or null when it is fine. */
function tokenProblem(env) {
  const token = env.MCP_TOKEN;
  if (!token) return "the MCP_TOKEN secret is not set";
  if (token.length < 16) return "MCP_TOKEN is too short (use at least 16 random characters)";
  if (PLACEHOLDER_TOKENS.has(token.toLowerCase())) return "MCP_TOKEN is still a placeholder value";
  return null;
}

/** Plain-text setup check at "/", handy after deploying from a phone. Never prints secret values. */
function statusPage(env, url) {
  const mark = (ok) => (ok ? "✓" : "✗");
  const problem = tokenProblem(env);
  const lines = [
    `${SERVER_INFO.title} (${SERVER_INFO.name} ${SERVER_INFO.version}) is running.`,
    "",
    "Setup check",
    `  ${mark(!problem)} MCP_TOKEN       ${problem ? problem : "set"}`,
    `  ${mark(!!env.OPENAI_API_KEY)} OPENAI_API_KEY  ${env.OPENAI_API_KEY ? "set (GPT Image 2.6 models and GPT Transcribe available)" : "not set (OpenAI models disabled)"}`,
    `  ${mark(!!env.GEMINI_API_KEY)} GEMINI_API_KEY  ${env.GEMINI_API_KEY ? "set (Nano Banana, text to speech, transcription and video/audio analysis available)" : "not set (Google models, text to speech and video/audio analysis disabled)"}`,
    `  ${mark(!!env.IMAGES)} R2 bucket       ${env.IMAGES ? "connected" : "missing IMAGES binding"}`,
    `  ${mark(true)} Retention       ${clampInt(env.RETENTION_DAYS, 0, 3650, 0) ? `images are deleted after ${clampInt(env.RETENTION_DAYS, 0, 3650, 0)} days` : "off (images are kept)"}`,
    "",
    "Your connector URL for Claude:",
    `  ${url.origin}/mcp/<your MCP_TOKEN>`,
    "",
    "Add it on claude.ai: Customize → Connectors → + → Add custom connector.",
    "It then shows up in the Claude phone and desktop apps too.",
  ];
  return new Response(lines.join("\n") + "\n", {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function isModernMessage(msg) {
  const meta = msg?.params?._meta;
  return !!meta && typeof meta === "object" && "io.modelcontextprotocol/protocolVersion" in meta;
}

function modernVersionOf(msg) {
  return String(msg?.params?._meta?.["io.modelcontextprotocol/protocolVersion"] ?? "unknown");
}

function unsupportedVersion(version) {
  return textResponse(
    `Unsupported MCP protocol version "${version}". This server uses the initialize handshake and supports: ` +
      `${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
    400,
  );
}

function originAllowed(origin, env, url) {
  if (origin === url.origin) return true;
  const extra = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes("*") || extra.includes(origin)) return true;
  let host;
  try {
    const u = new URL(origin);
    host = u.hostname;
    if ((host === "localhost" || host === "127.0.0.1" || host === "[::1]") && (u.protocol === "http:" || u.protocol === "https:")) {
      return true;
    }
    if (u.protocol !== "https:") return false;
  } catch {
    return false;
  }
  return ["claude.ai", "claude.com", "anthropic.com"].some((d) => host === d || host.endsWith(`.${d}`));
}

function rpcErrorBody(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/**
 * JSON.stringify that splices large base64 "data" strings in afterwards. Escaping-checking a
 * multi-megabyte string costs several ms of CPU (the Workers Free plan allows 10 ms per request);
 * base64 never needs escaping, so it can be copied in as-is. Only used for "data" fields this
 * Worker produced itself from raw bytes.
 */
function stringifyFast(obj) {
  const blobs = [];
  const json = JSON.stringify(obj, (key, value) => {
    if (key === "data" && typeof value === "string" && value.length > 8192) {
      blobs.push(value);
      return `\u0000blob:${blobs.length - 1}\u0000`;
    }
    return value;
  });
  if (!blobs.length) return json;
  return json.replace(/"\\u0000blob:(\d+)\\u0000"/g, (_, i) => `"${blobs[Number(i)]}"`);
}

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(stringifyFast(obj), {
    status,
    headers: { ...CORS_HEADERS, "content-type": "application/json", ...extraHeaders },
  });
}

function textResponse(text, status = 200) {
  return new Response(text + "\n", { status, headers: { ...CORS_HEADERS, "content-type": "text/plain; charset=utf-8" } });
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 600) };
  }
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.byteLength !== y.byteLength) return false;
  if (crypto.subtle?.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function randomId(byteLength = 16) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function truncateUtf8(s, maxBytes) {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return s;
  return new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/�+$/, "") + "…";
}

function mimeFor(format) {
  return { jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp", svg: "image/svg+xml" }[format] || "image/png";
}

function extFor(mimeType) {
  return { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg" }[mimeType] || "png";
}

/** True if the bytes look like an SVG document (optionally after a BOM, XML declaration and comments). */
export function isSvg(b) {
  const head = new TextDecoder().decode(b.subarray(0, 1024)); // drops a leading BOM itself
  return /^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.test(head);
}

function ascii(bytes, start, end) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

export function sniffMime(b) {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 6 && ascii(b, 0, 3) === "GIF") return "image/gif";
  return null;
}

const UNSUPPORTED_UPLOAD =
  "Unsupported file type. Images: PNG, JPEG or WebP. Audio and video: MP3, WAV, M4A, AAC, FLAC, OGG, Opus, AIFF, MP4, MOV, WebM, AVI, MPEG, FLV, WMV or 3GP.";

/** Identify an audio or video file from its first bytes. Returns a MIME type from Gemini's supported list, or null. */
export function sniffMedia(b) {
  if (b.length < 12) return null;
  const four = ascii(b, 0, 4);
  if (four === "RIFF") {
    const kind = ascii(b, 8, 12);
    if (kind === "WAVE") return "audio/wav";
    if (kind === "AVI ") return "video/avi";
    return null;
  }
  if (four === "FORM" && (ascii(b, 8, 12) === "AIFF" || ascii(b, 8, 12) === "AIFC")) return "audio/aiff";
  if (four === "fLaC") return "audio/flac";
  if (four === "OggS") return "audio/ogg";
  if (ascii(b, 4, 8) === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (["M4A ", "M4B ", "M4P ", "F4A "].includes(brand)) return "audio/m4a";
    if (brand === "qt  ") return "video/mov";
    if (brand.startsWith("3g")) return "video/3gpp";
    return "video/mp4";
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm"; // WebM / Matroska
  if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return "video/wmv"; // ASF
  if (ascii(b, 0, 3) === "FLV") return "video/x-flv";
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3)) return "video/mpeg";
  if (ascii(b, 0, 3) === "ID3") return "audio/mp3";
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "audio/aac"; // ADTS
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && ((b[1] >> 1) & 3) !== 0) return "audio/mp3"; // MPEG audio frame
  return null;
}

/** Map a content-type header to a type from Gemini's supported list. */
export function normalizeMediaMime(contentType) {
  const t = String(contentType || "").split(";")[0].trim().toLowerCase();
  const aliases = {
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/mpeg": "audio/mp3",
    "audio/mpeg3": "audio/mp3",
    "audio/x-mpeg-3": "audio/mp3",
    "audio/mp4": "audio/m4a",
    "audio/x-m4a": "audio/m4a",
    "audio/aacp": "audio/aac",
    "audio/x-aac": "audio/aac",
    "audio/x-flac": "audio/flac",
    "audio/x-aiff": "audio/aiff",
    "video/quicktime": "video/mov",
    "video/x-msvideo": "video/avi",
    "video/x-ms-wmv": "video/wmv",
    "video/mpg": "video/mpeg",
  };
  const supported = [
    "audio/wav", "audio/mp3", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac", "audio/m4a", "audio/opus", "audio/webm",
    "video/mp4", "video/mpeg", "video/mov", "video/avi", "video/x-flv", "video/webm", "video/wmv", "video/3gpp",
  ];
  const n = aliases[t] || t;
  return supported.includes(n) ? n : null;
}

function mediaMimeFromPath(path) {
  const ext = /\.([a-z0-9]{2,4})$/i.exec(path)?.[1]?.toLowerCase();
  const byExt = {
    wav: "audio/wav", mp3: "audio/mp3", m4a: "audio/m4a", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
    oga: "audio/ogg", opus: "audio/opus", aif: "audio/aiff", aiff: "audio/aiff", weba: "audio/webm",
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/mov", webm: "video/webm", avi: "video/avi", mpg: "video/mpeg",
    mpeg: "video/mpeg", flv: "video/x-flv", wmv: "video/wmv", "3gp": "video/3gpp",
  };
  return byExt[ext] || null;
}

/** Check for a RIFF/WAVE header and work out the length from the byte rate in its fmt chunk. */
export function wavInfo(b) {
  if (b.length < 44 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 12) !== "WAVE" || ascii(b, 12, 16) !== "fmt ") return null;
  const byteRate = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(28, true);
  return { seconds: byteRate ? Math.round(((b.length - 44) / byteRate) * 10) / 10 : null };
}

function formatDuration(seconds) {
  if (seconds === null) return "unknown length";
  const s = Math.round(seconds);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Read width/height from PNG, JPEG or WebP headers. */
export function imageDimensions(b) {
  try {
    const type = sniffMime(b);
    if (type === "image/png" && b.length >= 24) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (type === "image/jpeg") {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = b[i + 1];
        if (marker === 0xff) {
          i++;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        const len = (b[i + 2] << 8) | b[i + 3];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
        }
        i += 2 + len;
      }
    }
    if (type === "image/webp" && b.length >= 30) {
      const chunk = ascii(b, 12, 16);
      if (chunk === "VP8X") {
        return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
      }
      if (chunk === "VP8 ") return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
  } catch {
    // fall through
  }
  return null;
}
