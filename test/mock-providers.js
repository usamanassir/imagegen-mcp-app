// Fake OpenAI, Gemini and a public image host. All outbound fetches from the Worker under test are
// routed here (see vitest.config.js: miniflare.outboundService), so tests never reach the internet.
//
// Prompts containing "fail-me" make the provider return an error; "blocked" makes Gemini return no
// image. For speech, "no-audio" returns no audio block and "not-wav" returns bytes that aren't WAV.
// GET https://mock.test/__calls returns and resets the request counters; GET https://mock.test/__speech
// returns the last speech request.
//
// Media: Gemini's Files API is faked (resumable start + upload/finalize, GET to poll, DELETE). Uploaded videos
// are PROCESSING until polled once; bytes containing "process-fail" end up FAILED. Text interactions answer
// "Mock answer: <first 40 chars of the prompt>"; a prompt containing "no-text" gets no text back and one
// containing "too-long" comes back with status "incomplete". GET https://mock.test/__gemini returns (and
// resets) the last text interaction, the last image request, the uploads and the deleted file names. OpenAI's transcription endpoint
// returns "Hello from OpenAI." and GET https://mock.test/__openai_audio the last transcription request.
//
// Images: output_format "svg" makes OpenAI return an SVG; GET https://mock.test/__openai_image returns the last
// image request's fields; a prompt with "needs-svg-model" fails without svg.model. Gemini's imageConfig.task UPSCALE returns one PNG per input image; SVG_LAYERING returns
// an SVG blob plus a PNG preview (a prompt with "svg-as-text" sends the SVG as text, "no-svg" sends only a PNG).

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAeBgMBmgS2IwAAAABJRU5ErkJggg==";
const PNG = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
const SVG = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 3"><rect width="2" height="3"/></svg>';
const SVG_B64 = btoa(SVG);

// One second of silence as a 24 kHz, mono, 16-bit WAV: 44-byte header plus 48,000 bytes of samples.
function makeWav() {
  const wav = new Uint8Array(44 + 48000);
  const dv = new DataView(wav.buffer);
  const tag = (at, s) => [...s].forEach((c, i) => (wav[at + i] = c.charCodeAt(0)));
  tag(0, "RIFF");
  dv.setUint32(4, 36 + 48000, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 24000, true);
  dv.setUint32(28, 48000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  tag(36, "data");
  dv.setUint32(40, 48000, true);
  return wav;
}
const WAV_B64 = btoa(Array.from(makeWav(), (b) => String.fromCharCode(b)).join(""));
let lastSpeech = null;
let gemini = { interaction: null, image: null, uploads: [], deleted: [], polls: 0 };
let lastOpenAiAudio = null;
let lastOpenAiImage = null;
const files = new Map(); // name -> file
let fileSeq = 0;

// Small media files for the remote host and the tests: a WAV, an "MP3" (ID3 tag) and an "MP4" (ftyp box).
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64, ...new Array(200).fill(0)]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, ...[..."ftypisom"].map((c) => c.charCodeAt(0)), 0, 0, 2, 0, ...new Array(200).fill(0)]);

const counts = { openai: 0, gemini: 0, remote: 0 };
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.hostname === "mock.test" && url.pathname === "/__calls") {
      const out = { ...counts };
      counts.openai = counts.gemini = counts.remote = 0;
      return json(200, out);
    }
    if (url.hostname === "mock.test" && url.pathname === "/__speech") return json(200, lastSpeech);
    if (url.hostname === "mock.test" && url.pathname === "/__gemini") {
      const out = gemini;
      gemini = { interaction: null, image: null, uploads: [], deleted: [], polls: 0 };
      return json(200, out);
    }
    if (url.hostname === "mock.test" && url.pathname === "/__openai_audio") return json(200, lastOpenAiAudio);
    if (url.hostname === "mock.test" && url.pathname === "/__openai_image") return json(200, lastOpenAiImage);

    if (url.hostname === "openai.test") {
      counts.openai++;
      if (request.headers.get("authorization") !== "Bearer sk-test") return json(401, { error: { message: "bad key" } });
      const body = new TextDecoder("latin1").decode(await request.arrayBuffer());
      if (body.includes("fail-me")) return json(400, { error: { message: "simulated openai failure" } });
      if (url.pathname === "/v1/audio/transcriptions") {
        lastOpenAiAudio = {
          model: /name="model"\r\n\r\n([^\r]+)/.exec(body)?.[1],
          filename: /name="file"; filename="([^"]+)"/.exec(body)?.[1],
          bytes: body.length,
        };
        return json(200, { text: "Hello from OpenAI." });
      }
      let fields;
      if (url.pathname === "/v1/images/generations") fields = JSON.parse(body);
      else {
        fields = {};
        for (const m of body.matchAll(/name="([a-z_[\]]+)"\r\n\r\n([^\r]*)/g)) fields[m[1]] = m[2];
      }
      lastOpenAiImage = fields;
      const n = Number(fields.n || 1);
      const svg = fields.output_format === "svg";
      // Like a project with SVG model selection enabled.
      if (svg && body.includes("needs-svg-model") && !fields.svg?.model && !fields["svg[model]"]) {
        return json(400, { error: { message: "SVG generation requires 'svg.model'." } });
      }
      return json(200, {
        data: Array.from({ length: n }, () => ({ b64_json: svg ? SVG_B64 : PNG_B64 })),
        output_format: svg ? "svg" : "png",
      });
    }

    if (url.hostname === "gemini.test" && url.pathname.startsWith("/upload-session/")) {
      const body = new TextDecoder("latin1").decode(await request.arrayBuffer());
      const up = gemini.uploads.find((u) => u.session === url.href);
      up.received = body.length;
      up.command = request.headers.get("x-goog-upload-command");
      const name = `files/mock${fileSeq}`;
      const state = body.includes("process-fail") ? "FAILED" : up.mimeType.startsWith("video/") ? "PROCESSING" : "ACTIVE";
      const file = { name, uri: `https://gemini.test/v1beta/${name}`, mimeType: up.mimeType, state };
      if (state === "FAILED") file.error = { message: "simulated processing failure" };
      files.set(name, file);
      return json(200, { file });
    }
    if (url.hostname === "gemini.test") {
      counts.gemini++;
      if (request.headers.get("x-goog-api-key") !== "gm-test") return json(403, { error: { message: "bad key" } });
      const body = new TextDecoder("latin1").decode(await request.arrayBuffer());
      if (body.includes("fail-me")) return json(500, { error: { message: "simulated gemini failure" } });
      // Files API: resumable upload start, then the bytes at the returned session URL.
      if (url.pathname === "/upload/v1beta/files") {
        const session = `https://gemini.test/upload-session/${++fileSeq}`;
        gemini.uploads.push({
          session,
          mimeType: request.headers.get("x-goog-upload-header-content-type"),
          length: Number(request.headers.get("x-goog-upload-header-content-length")),
          protocol: request.headers.get("x-goog-upload-protocol"),
        });
        return new Response("{}", { headers: { "x-goog-upload-url": session, "content-type": "application/json" } });
      }
      if (url.pathname.startsWith("/v1beta/files/")) {
        const name = url.pathname.slice("/v1beta/".length);
        if (request.method === "DELETE") {
          gemini.deleted.push(name);
          files.delete(name);
          return json(200, {});
        }
        const file = files.get(name);
        if (!file) return json(404, { error: { message: "no such file" } });
        gemini.polls++;
        if (file.state === "PROCESSING") file.state = "ACTIVE";
        return json(200, file);
      }
      if (url.pathname === "/v1beta/interactions" && !JSON.parse(body).response_format) {
        const req = JSON.parse(body);
        gemini.interaction = req;
        const prompt = req.input[0].content.find((c) => c.type === "text")?.text || "";
        if (prompt.includes("no-text")) return json(200, { status: "failed", steps: [{ type: "model_output", content: [] }] });
        return json(200, {
          status: prompt.includes("too-long") ? "incomplete" : "completed",
          steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "text", text: `Mock answer: ${prompt.slice(0, 40)}` }] }],
        });
      }
      if (url.pathname === "/v1beta/interactions") {
        lastSpeech = JSON.parse(body);
        const output = (content) => json(200, { steps: [{ type: "user_input" }, { type: "model_output", content }] });
        if (body.includes("no-audio")) return output([{ type: "text", text: "Nope." }]);
        if (body.includes("not-wav")) return output([{ type: "audio", data: PNG_B64 }]);
        return output([{ type: "audio", data: WAV_B64 }]);
      }
      gemini.image = JSON.parse(body);
      const task = gemini.image.generationConfig?.imageConfig?.task;
      const png = { inlineData: { mimeType: "image/png", data: PNG_B64 } };
      const reply = (parts) => json(200, { candidates: [{ content: { parts } }] });
      if (task === "UPSCALE") {
        const inputs = gemini.image.contents[0].parts.filter((p) => p.inlineData).length;
        return reply(Array.from({ length: inputs }, () => png));
      }
      if (task === "SVG_LAYERING") {
        if (body.includes("no-svg")) return reply([png]);
        if (body.includes("svg-as-text")) return reply([{ text: SVG }, png]);
        return reply([{ inlineData: { mimeType: "image/svg+xml", data: SVG_B64 } }, png]);
      }
      if (body.includes("blocked")) {
        return json(200, { candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "Nope." }] } }] });
      }
      return json(200, {
        candidates: [
          { content: { parts: [{ text: "Here is your image." }, { inlineData: { mimeType: "image/png", data: PNG_B64 } }] } },
        ],
      });
    }

    if (url.hostname === "images.test") {
      counts.remote++;
      switch (url.pathname) {
        case "/talk.mp3":
          return new Response(MP3, { headers: { "content-type": "audio/mpeg" } });
        case "/talk-octet":
          return new Response(MP3, { headers: { "content-type": "application/octet-stream" } });
        case "/clip.mp4":
          return new Response(MP4, { headers: { "content-type": "video/mp4" } });
        case "/small.png":
          return new Response(PNG, { headers: { "content-type": "image/png" } });
        case "/missing.png":
          return new Response("nope", { status: 404 });
        case "/text.txt":
          return new Response("not an image", { headers: { "content-type": "text/plain" } });
        case "/huge.png": {
          // Claims to be small, streams 25 MB: the Worker must stop reading at its 20 MB limit.
          const { readable, writable } = new TransformStream();
          (async () => {
            const w = writable.getWriter();
            await w.write(PNG);
            const chunk = new Uint8Array(1024 * 1024);
            for (let i = 0; i < 25; i++) await w.write(chunk).catch(() => {});
            await w.close().catch(() => {});
          })();
          return new Response(readable, { headers: { "content-type": "image/png", "content-length": "100" } });
        }
        case "/huge-honest.png": {
          const big = new Uint8Array(21 * 1024 * 1024);
          big.set(PNG);
          return new Response(big, { headers: { "content-type": "image/png" } });
        }
      }
    }
    return json(404, { error: { message: `mock: no route for ${request.url}` } });
  },
};
