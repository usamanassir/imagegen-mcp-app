import { beforeEach, describe, expect, it } from "vitest";
import { normalizeMediaMime, parseClipTime, sniffMedia, youtubeUrl } from "../src/index.js";
import { ORIGIN, PNG, call, clearBucket, env, providerCalls, run, textOf } from "./helpers.js";

const fast = { env: { MEDIA_POLL_MS: "0" } };
const geminiLog = async () => (await fetch("https://mock.test/__gemini")).json();
const openAiAudio = async () => (await fetch("https://mock.test/__openai_audio")).json();

const bytesOf = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const MP3 = new Uint8Array([...bytesOf("ID3"), 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64, ...new Array(200).fill(0)]);
const mp4 = (size = 220, brand = "isom") => {
  const b = new Uint8Array(size);
  b.set([0, 0, 0, 0x18, ...bytesOf("ftyp"), ...bytesOf(brand)]);
  return b;
};

async function uploadMedia(body, description) {
  const link = await call("create_upload_link", description ? { description } : {});
  // Requests built in a test carry no content-length unless it is set, unlike curl's.
  const headers = { "content-length": String(body.length) };
  const res = await run(new Request(link.structuredContent.uploadUrl, { method: "PUT", body, headers }));
  return { res, id: link.structuredContent.id };
}

beforeEach(async () => {
  await clearBucket();
  await providerCalls();
  await geminiLog();
});

describe("uploading audio and video", () => {
  it("stores audio under media/ without serving it, and says what to call next", async () => {
    const { res, id } = await uploadMedia(MP3, "team standup");
    expect(res.status).toBe(201);
    const j = await res.json();
    expect(j).toMatchObject({ ok: true, id, kind: "audio", mimeType: "audio/mp3", bytes: MP3.length });
    expect(j.url).toBeUndefined();
    expect(j.next).toContain("transcribe_audio");
    const stored = await env.IMAGES.head(`media/${id}`);
    expect(stored.size).toBe(MP3.length);
    expect(stored.customMetadata).toMatchObject({ tool: "upload", description: "team standup" });
    expect((await call("list_images")).structuredContent.total).toBe(0);
  });

  it("is single use across images and media", async () => {
    const link = await call("create_upload_link", {});
    const put = (body) => run(new Request(link.structuredContent.uploadUrl, { method: "PUT", body }));
    expect((await put(mp4())).status).toBe(201);
    expect((await put(PNG)).status).toBe(409);
  });

  it("streams files over the image limit into R2 and checks them afterwards", async () => {
    const big = mp4(21 * 1024 * 1024);
    const { res, id } = await uploadMedia(big);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ kind: "video", mimeType: "video/mp4", bytes: big.length });
    expect((await env.IMAGES.head(`media/${id}`)).size).toBe(big.length);

    const junk = new Uint8Array(21 * 1024 * 1024);
    const bad = await uploadMedia(junk);
    expect(bad.res.status).toBe(415);
    expect(await env.IMAGES.head(`media/${bad.id}`)).toBeNull();
  });

  it("accepts large multipart uploads", async () => {
    const { uploadUrl, id } = (await call("create_upload_link", {})).structuredContent;
    const form = new FormData();
    form.append("file", new Blob([mp4(21 * 1024 * 1024, "qt  ")], { type: "video/quicktime" }), "clip.mov");
    const res = await run(new Request(uploadUrl, { method: "POST", body: form }));
    expect(res.status).toBe(201);
    expect((await res.json()).mimeType).toBe("video/mov");
    expect(await env.IMAGES.head(`media/${id}`)).not.toBeNull();
  });

  it("rejects files over the media limit", async () => {
    const { uploadUrl } = (await call("create_upload_link", {})).structuredContent;
    const res = await run(new Request(uploadUrl, { method: "PUT", body: "x", headers: { "content-length": String(101 * 1024 * 1024) } }));
    expect(res.status).toBe(413);
  });
});

describe("transcribe_audio", () => {
  it("uploads the file to Google's Files API, asks for a transcript and deletes the file", async () => {
    const { id } = await uploadMedia(MP3, "team standup");
    const r = await call("transcribe_audio", { source: id }, fast);
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain(`Transcript for "team standup" (${id}) · Gemini 4 Hydrogen:`);
    expect(textOf(r)).toContain("Mock answer: Transcribe all speech");
    expect(r.structuredContent).toMatchObject({
      tool: "transcribe_audio",
      model: "gemini-4-hydrogen",
      source: { type: "r2", id, mimeType: "audio/mp3", bytes: MP3.length },
      incomplete: false,
    });

    const log = await geminiLog();
    expect(log.uploads).toEqual([
      expect.objectContaining({ mimeType: "audio/mp3", length: MP3.length, received: MP3.length, protocol: "resumable", command: "upload, finalize" }),
    ]);
    expect(log.interaction.store).toBe(false);
    expect(log.interaction.model).toBe("gemini-4-hydrogen");
    const [media, prompt] = log.interaction.input[0].content;
    expect(media).toEqual({ type: "audio", uri: "https://gemini.test/v1beta/files/" + log.deleted[0].slice(6), mime_type: "audio/mp3" });
    expect(prompt.text).toContain("Speaker 1, Speaker 2");
    expect(prompt.text).toContain("[MM:SS]");
    expect(log.deleted).toHaveLength(1);
  });

  it("builds the prompt from the options", async () => {
    const { id } = await uploadMedia(MP3);
    await call(
      "transcribe_audio",
      { source: id, speakers: false, timestamps: false, language: "Urdu", instructions: "translate into English", end: "2:00" },
      fast,
    );
    const prompt = (await geminiLog()).interaction.input[0].content[1].text;
    expect(prompt).not.toContain("Speaker 1");
    expect(prompt).not.toContain("[MM:SS]");
    expect(prompt).toContain("probably Urdu");
    expect(prompt).toContain("Additional instructions from the user (these take priority): translate into English");
    expect(prompt).toContain("from the beginning to 2:00");
  });

  it("passes YouTube links straight to Gemini, without an upload", async () => {
    const r = await call("transcribe_audio", { source: "https://youtu.be/dQw4w9WgXcQ?t=10" });
    expect(r.isError).toBeUndefined();
    const log = await geminiLog();
    expect(log.uploads).toEqual([]);
    expect(log.interaction.input[0].content[0]).toEqual({ type: "video", uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  });

  it("downloads public links, using the content-type or the bytes", async () => {
    let r = await call("transcribe_audio", { source: "https://images.test/talk.mp3" }, fast);
    expect(r.isError).toBeUndefined();
    expect((await geminiLog()).uploads[0]).toMatchObject({ mimeType: "audio/mp3", received: MP3.length });

    r = await call("transcribe_audio", { source: "https://images.test/talk-octet" }, fast);
    expect(r.isError).toBeUndefined();
    expect((await geminiLog()).uploads[0].mimeType).toBe("audio/mp3");

    r = await call("transcribe_audio", { source: "https://images.test/text.txt" }, fast);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("doesn't look like an audio or video file");
  });

  it("transcribes with OpenAI, sending the file with a matching extension", async () => {
    const { id } = await uploadMedia(MP3);
    const r = await call("transcribe_audio", { source: id, model: "gpt-transcribe" });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain("Hello from OpenAI.");
    expect(await openAiAudio()).toMatchObject({ model: "gpt-transcribe", filename: "audio.mp3" });
    expect((await providerCalls()).gemini).toBe(0);
  });

  it("uses OpenAI by default when only OPENAI_API_KEY is set, and refuses what it can't do", async () => {
    const { id } = await uploadMedia(MP3);
    const openaiOnly = { env: { GEMINI_API_KEY: "" } };
    expect((await call("transcribe_audio", { source: id }, openaiOnly)).structuredContent.model).toBe("gpt-transcribe");

    let r = await call("transcribe_audio", { source: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, openaiOnly);
    expect(textOf(r)).toContain("can't open YouTube links");
    r = await call("transcribe_audio", { source: id, instructions: "summarize" }, openaiOnly);
    expect(textOf(r)).toContain("only makes a plain transcript");
    r = await call("transcribe_audio", { source: id, model: "gemini-4-hydrogen" }, openaiOnly);
    expect(textOf(r)).toContain("GEMINI_API_KEY is not set");
  });

  it("refuses files over OpenAI's 25 MB limit", async () => {
    const { id } = await uploadMedia(mp4(26 * 1024 * 1024));
    const r = await call("transcribe_audio", { source: id, model: "gpt-transcribe" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("at most 25 MB");
  });

  it("transcribes speech made by text_to_speech", async () => {
    const { url } = (await call("text_to_speech", { text: "hello" })).structuredContent;
    const r = await call("transcribe_audio", { source: url }, fast);
    expect(r.isError).toBeUndefined();
    expect((await geminiLog()).uploads[0].mimeType).toBe("audio/wav");
  });

  it.each([
    [{}, "'source' must be"],
    [{ source: "not a link or id!" }, "isn't an uploaded file id"],
    [{ source: "ftp://example.com/a.mp3" }, "Unsupported URL"],
    [{ source: "abcdefghijklmnopqrstuv" }, "File not found on this server"],
    [{ source: "abcdefghijklmnopqrstuv", model: "constructor" }, "Unknown model 'constructor'"],
    [{ source: "abcdefghijklmnopqrstuv", start: "soon" }, "'start' must be a time"],
    [{ source: "abcdefghijklmnopqrstuv", start: "2:00", end: "1:00" }, "'end' must be after 'start'"],
  ])("rejects bad arguments %#", async (args, message) => {
    const r = await call("transcribe_audio", args);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(message);
    expect(await env.IMAGES.head(`usage/${new Date().toISOString().slice(0, 10)}`)).toBeNull();
  });

  it("points images to edit_image", async () => {
    const { id, url } = (await call("generate_image", { prompt: "x" })).structuredContent;
    expect(textOf(await call("transcribe_audio", { source: id }))).toContain("is an image");
    expect(textOf(await call("transcribe_audio", { source: url }))).toContain("is an image");
  });

  it("counts toward DAILY_LIMIT", async () => {
    const { id } = await uploadMedia(MP3);
    const limited = { env: { DAILY_LIMIT: "1", MEDIA_POLL_MS: "0" } };
    expect((await call("transcribe_audio", { source: id }, limited)).isError).toBeUndefined();
    const r = await call("transcribe_audio", { source: id }, limited);
    expect(textOf(r)).toContain("Daily limit of 1 images, audio clips and analyses reached");
  });

  it("notes when the output was cut off", async () => {
    const { id } = await uploadMedia(MP3);
    const r = await call("transcribe_audio", { source: id, instructions: "too-long" }, fast);
    expect(r.structuredContent.incomplete).toBe(true);
    expect(textOf(r)).toContain("cut off");
  });
});

describe("analyze_media", () => {
  it("waits for a video to be processed, clips it and deletes it afterwards", async () => {
    const { id } = await uploadMedia(mp4());
    const r = await call("analyze_media", { source: id, prompt: "What happens?", start: "1:30", end: "120" }, fast);
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain(`Answer for uploaded file ${id} (1:30–2:00) · Gemini 4 Hydrogen:`);
    expect(textOf(r)).toContain("Mock answer: What happens?");
    const log = await geminiLog();
    expect(log.polls).toBe(1);
    expect(log.interaction.input[0].content[0]).toMatchObject({
      type: "video",
      mime_type: "video/mp4",
      processing: { type: "static", start_offset: "90s", end_offset: "120s" },
    });
    expect(log.interaction.input[0].content[1]).toEqual({ type: "text", text: "What happens?" });
    expect(log.deleted).toHaveLength(1);
  });

  it("reports a file Google couldn't process, and still deletes it", async () => {
    const bad = mp4();
    bad.set(bytesOf("process-fail"), 40);
    const { id } = await uploadMedia(bad);
    const r = await call("analyze_media", { source: id, prompt: "x" }, fast);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("simulated processing failure");
    expect((await geminiLog()).deleted).toHaveLength(1);
    expect(await env.IMAGES.head(`usage/${new Date().toISOString().slice(0, 10)}`)).toBeNull();
  });

  it("requires a prompt and a Gemini model", async () => {
    expect(textOf(await call("analyze_media", { source: "https://youtu.be/dQw4w9WgXcQ" }))).toContain("'prompt' must say");
    const r = await call("analyze_media", { source: "https://youtu.be/dQw4w9WgXcQ", prompt: "x", model: "gpt-transcribe" });
    expect(textOf(r)).toContain("Unknown model 'gpt-transcribe'");
    expect(textOf(await call("analyze_media", { source: "x", prompt: "x" }, { env: { GEMINI_API_KEY: "" } }))).toContain(
      "GEMINI_API_KEY is not set",
    );
  });

  it("reports an empty answer from Google", async () => {
    const r = await call("analyze_media", { source: "https://youtu.be/dQw4w9WgXcQ", prompt: "no-text" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Google returned no text (failed)");
  });
});

describe("text_to_speech dialogue", () => {
  const lastSpeech = async () => (await fetch("https://mock.test/__speech")).json();

  it("sends one item per turn with its speaker, and a voice per speaker", async () => {
    const r = await call("text_to_speech", {
      dialogue: [
        { speaker: "Joe", text: "How's it going, Jane?", style: "cheerful" },
        { speaker: "Jane", text: "Not too bad!" },
        { speaker: "Joe", text: "Great." },
      ],
      speakers: [{ name: "Jane", voice: "Puck" }],
      style: "relaxed",
    });
    expect(r.isError).toBeUndefined();
    const req = await lastSpeech();
    expect(req.input[0].content).toEqual([
      { type: "text", text: "How's it going, Jane?", annotations: [{ type: "speech_metadata", speaker: "Joe", style: "cheerful" }] },
      { type: "text", text: "Not too bad!", annotations: [{ type: "speech_metadata", speaker: "Jane", style: "relaxed" }] },
      { type: "text", text: "Great.", annotations: [{ type: "speech_metadata", speaker: "Joe", style: "relaxed" }] },
    ]);
    // Joe gets the first default voice; Puck is taken by Jane, so it is skipped.
    expect(req.generation_config.speech_config).toEqual([
      { speaker: "Joe", voice: "Kore" },
      { speaker: "Jane", voice: "Puck" },
    ]);
    expect(r.structuredContent.speakers).toEqual([
      { name: "Joe", voice: "Kore" },
      { name: "Jane", voice: "Puck" },
    ]);
    expect(textOf(r)).toContain("Voices: Joe: Kore, Jane: Puck");
    const stored = await env.IMAGES.head(`audio/${r.structuredContent.id}.wav`);
    expect(stored.customMetadata.text).toBe("Joe: How's it going, Jane?\nJane: Not too bad!\nJoe: Great.");
  });

  it("never gives two speakers the same default voice", async () => {
    await call("text_to_speech", {
      dialogue: [
        { speaker: "A", text: "hi" },
        { speaker: "B", text: "hey" },
      ],
      speakers: [{ name: "B", voice: "Kore" }],
    });
    expect((await lastSpeech()).generation_config.speech_config).toEqual([
      { speaker: "A", voice: "Puck" },
      { speaker: "B", voice: "Kore" },
    ]);
  });

  it.each([
    [{ text: "x", dialogue: [{ speaker: "A", text: "x" }] }, "either 'text' or 'dialogue'"],
    [{ text: "x", speakers: [{ name: "A", voice: "Puck" }] }, "only works together with 'dialogue'"],
    [{ dialogue: [] }, "non-empty array of turns"],
    [{ dialogue: [{ speaker: "A", text: " " }] }, "dialogue[0].text must be"],
    [{ dialogue: [{ text: "x" }] }, "dialogue[0] needs a speaker name"],
    [{ dialogue: [{ speaker: "A", text: "x" }], voice: "Puck" }, "set voices in 'speakers'"],
    [
      { dialogue: ["A", "B", "C"].map((speaker) => ({ speaker, text: "x" })) },
      "has 3 speakers (A, B, C); at most 2 per call",
    ],
    [{ dialogue: [{ speaker: "A", text: "x".repeat(5001) }] }, "'dialogue' is too long"],
    [{ dialogue: [{ speaker: "A", text: "x" }], speakers: [{ name: "Z", voice: "Puck" }] }, "'Z' has no turn in dialogue"],
    [{ dialogue: [{ speaker: "A", text: "x" }], speakers: [{ name: "A", voice: "Nobody" }] }, "Unknown voice 'Nobody'"],
  ])("rejects bad dialogue %#", async (args, message) => {
    await providerCalls();
    const r = await call("text_to_speech", args);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(message);
    expect((await providerCalls()).gemini).toBe(0);
  });
});

describe("helpers", () => {
  it("sniffMedia identifies common audio and video containers", () => {
    const pad = (arr) => {
      const b = new Uint8Array(64);
      b.set(arr);
      return b;
    };
    expect(sniffMedia(pad([...bytesOf("RIFF"), 0, 0, 0, 0, ...bytesOf("WAVE")]))).toBe("audio/wav");
    expect(sniffMedia(pad([...bytesOf("RIFF"), 0, 0, 0, 0, ...bytesOf("AVI ")]))).toBe("video/avi");
    expect(sniffMedia(pad([...bytesOf("RIFF"), 0, 0, 0, 0, ...bytesOf("WEBP")]))).toBeNull();
    expect(sniffMedia(pad(bytesOf("fLaC")))).toBe("audio/flac");
    expect(sniffMedia(pad(bytesOf("OggS")))).toBe("audio/ogg");
    expect(sniffMedia(pad([0, 0, 0, 0x20, ...bytesOf("ftypM4A ")]))).toBe("audio/m4a");
    expect(sniffMedia(pad([0, 0, 0, 0x20, ...bytesOf("ftypqt  ")]))).toBe("video/mov");
    expect(sniffMedia(pad([0, 0, 0, 0x20, ...bytesOf("ftyp3gp4")]))).toBe("video/3gpp");
    expect(sniffMedia(pad([0, 0, 0, 0x20, ...bytesOf("ftypmp42")]))).toBe("video/mp4");
    expect(sniffMedia(pad([0x1a, 0x45, 0xdf, 0xa3]))).toBe("video/webm");
    expect(sniffMedia(pad([0xff, 0xf1, 0x50, 0x80]))).toBe("audio/aac");
    expect(sniffMedia(pad([0xff, 0xfb, 0x90, 0x64]))).toBe("audio/mp3");
    expect(sniffMedia(PNG)).toBeNull();
    expect(sniffMedia(pad([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(sniffMedia(new Uint8Array(4))).toBeNull();
  });

  it("normalizeMediaMime maps aliases onto Gemini's list", () => {
    expect(normalizeMediaMime("audio/mpeg")).toBe("audio/mp3");
    expect(normalizeMediaMime("video/quicktime; charset=binary")).toBe("video/mov");
    expect(normalizeMediaMime("audio/x-m4a")).toBe("audio/m4a");
    expect(normalizeMediaMime("application/octet-stream")).toBeNull();
    expect(normalizeMediaMime(null)).toBeNull();
  });

  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/watch?v=short", null],
    ["https://www.youtube.com/channel/UCabc", null],
    ["https://notyoutube.com/watch?v=dQw4w9WgXcQ", null],
    ["dQw4w9WgXcQ", null],
  ])("youtubeUrl(%s)", (input, id) => {
    expect(youtubeUrl(input)).toBe(id ? `https://www.youtube.com/watch?v=${id}` : null);
  });

  it.each([
    [undefined, null],
    ["", null],
    ["90", 90],
    [90, 90],
    ["90s", 90],
    ["1:30", 90],
    ["1:02:03", 3723],
  ])("parseClipTime(%s)", (input, seconds) => {
    expect(parseClipTime(input)).toBe(seconds);
  });

  it("parseClipTime rejects nonsense", () => {
    expect(() => parseClipTime("1:99")).toThrow();
    expect(() => parseClipTime("soon")).toThrow();
  });
});

describe("status page", () => {
  it("mentions the media tools", async () => {
    const out = await (await run(new Request(`${ORIGIN}/`))).text();
    expect(out).toContain("transcription and video/audio analysis available");
  });
});
