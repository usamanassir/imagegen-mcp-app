import { describe, it, expect, beforeEach } from "vitest";
import { call, textOf, run, providerCalls, clearBucket, env, ORIGIN, PNG } from "./helpers.js";

beforeEach(async () => {
  await clearBucket();
  await providerCalls(); // reset counters
  await geminiLog();
});

const geminiLog = async () => (await fetch("https://mock.test/__gemini")).json();
const openAiImage = async () => (await fetch("https://mock.test/__openai_image")).json();

/** Store a PNG in R2 as if it had been generated or uploaded; returns its id. */
async function seed(id, bytes = PNG) {
  await env.IMAGES.put(`img/${id}.png`, bytes, { httpMetadata: { contentType: "image/png" }, customMetadata: { tool: "upload" } });
  return id;
}

/** The 2x3 test PNG with a different size in its header (enough for the size checks). */
function pngOfSize(width, height) {
  const b = PNG.slice();
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  return b;
}

const ID = "AAAAAAAAAAAAAAAAAAAAA1";
const ID2 = "AAAAAAAAAAAAAAAAAAAAA2";

describe("remove_background", () => {
  it("asks Nano Banana 3 for a transparent cut-out of what to keep, at the input's size", async () => {
    await seed(ID);
    const r = await call("remove_background", { image: ID, keep: "the red bicycle" });
    expect(r.isError).toBeUndefined();
    const req = (await geminiLog()).image;
    expect(req.generationConfig.imageConfig).toEqual({ imageSize: "1K", background: "TRANSPARENT" });
    expect(req.contents[0].parts.at(-1).text).toContain("Cut out the red bicycle onto a fully transparent background");
    const sc = r.structuredContent;
    expect(sc).toMatchObject({ model: "gemini-nano-banana-3", mimeType: "image/png", count: 1 });
    expect(sc.sources).toEqual([{ url: `${ORIGIN}/img/${ID}.png`, id: ID }]);
    expect((await env.IMAGES.get(`img/${sc.id}.png`)).customMetadata).toMatchObject({ tool: "remove_background" });
  });

  it("picks the resolution from the input image unless one is given", async () => {
    await seed(ID, pngOfSize(3000, 2000));
    await call("remove_background", { image: ID });
    expect((await geminiLog()).image.generationConfig.imageConfig.imageSize).toBe("4K");
    await call("remove_background", { image: ID, resolution: "2K" });
    expect((await geminiLog()).image.generationConfig.imageConfig.imageSize).toBe("2K");
  });

  it("validates arguments and needs the Gemini key", async () => {
    let r = await call("remove_background", {});
    expect(textOf(r)).toContain("'image' must be an image id or URL");
    r = await call("remove_background", { image: ID, resolution: "8K" });
    expect(textOf(r)).toContain("Invalid resolution");
    r = await call("remove_background", { image: ID }, { env: { GEMINI_API_KEY: "" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("needs GEMINI_API_KEY");
  });
});

describe("upscale_image", () => {
  it("sends the UPSCALE task and returns one image per input", async () => {
    await seed(ID);
    await seed(ID2);
    const r = await call("upscale_image", { images: [ID, ID2], resolution: "4K" });
    expect(r.isError).toBeUndefined();
    const req = (await geminiLog()).image;
    expect(req.generationConfig.imageConfig).toEqual({ imageSize: "4K", task: "UPSCALE" });
    expect(req.contents[0].parts.filter((p) => p.inlineData)).toHaveLength(2);
    expect((await providerCalls()).gemini).toBe(1);
    expect(r.structuredContent.count).toBe(2);
    const meta = (await env.IMAGES.get(`img/${r.structuredContent.images[1].id}.png`)).customMetadata;
    expect(meta).toMatchObject({ tool: "upscale_image", prompt: "upscaled to 4K" });
  });

  it("defaults to 2K and rejects other sizes and too many images", async () => {
    await seed(ID);
    await call("upscale_image", { images: [ID] });
    expect((await geminiLog()).image.generationConfig.imageConfig.imageSize).toBe("2K");
    let r = await call("upscale_image", { images: [ID], resolution: "1K" });
    expect(textOf(r)).toContain("Allowed: 2K, 4K");
    r = await call("upscale_image", { images: [ID, ID, ID, ID, ID] });
    expect(textOf(r)).toContain("At most 4 images");
  });
});

describe("SVG output", () => {
  it("Nano Banana 3: SVG_LAYERING, stored as .svg, PNG preview attached for Claude", async () => {
    const r = await call("generate_image", { prompt: "flat fox logo", model: "gemini-nano-banana-3", format: "svg" });
    expect(r.isError).toBeUndefined();
    expect((await geminiLog()).image.generationConfig.imageConfig.task).toBe("SVG_LAYERING");
    const sc = r.structuredContent;
    expect(sc.mimeType).toBe("image/svg+xml");
    expect(sc.url).toMatch(/\.svg$/);
    expect(sc.images[0].preview).toBe(true);
    const img = r.content.find((c) => c.type === "image");
    expect(img.mimeType).toBe("image/png");
    expect(textOf(r)).toContain("a PNG preview is attached");

    const served = await run(new Request(sc.url));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/svg+xml");
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect(await served.text()).toContain("<svg");
  });

  it("accepts an SVG sent as text and refuses a raster-only reply", async () => {
    let r = await call("generate_image", { prompt: "svg-as-text logo", model: "gemini-nano-banana-3", format: "svg" });
    expect(r.structuredContent.mimeType).toBe("image/svg+xml");
    r = await call("generate_image", { prompt: "no-svg logo", model: "gemini-nano-banana-3", format: "svg" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("no SVG");
  });

  it("OpenAI: output_format svg with n=1 and no compression; nothing attached", async () => {
    const r = await call("generate_image", { prompt: "fox icon", format: "svg" });
    expect(r.isError).toBeUndefined();
    const fields = await openAiImage();
    expect(fields).toMatchObject({ output_format: "svg", n: 1 });
    expect(fields.output_compression).toBeUndefined();
    expect(r.structuredContent.mimeType).toBe("image/svg+xml");
    expect(r.content.filter((c) => c.type === "image")).toHaveLength(0);
    expect(textOf(r)).toContain("you can't see it");
    expect(textOf(r)).not.toContain("Some images are large");
  });

  it("OpenAI: sends OPENAI_SVG_MODEL as svg.model, and explains the error when it is missing", async () => {
    let r = await call("generate_image", { prompt: "needs-svg-model fox", format: "svg" }, { env: { OPENAI_SVG_MODEL: "" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("needs OPENAI_SVG_MODEL set on the server");
    expect(textOf(r)).toContain("use gemini-nano-banana-3 for SVG");

    const svgEnv = { env: { OPENAI_SVG_MODEL: "svg-author-test" } };
    r = await call("generate_image", { prompt: "needs-svg-model fox", format: "svg" }, svgEnv);
    expect(r.isError).toBeUndefined();
    expect((await openAiImage()).svg).toEqual({ model: "svg-author-test" });

    await seed(ID);
    r = await call("edit_image", { images: [ID], prompt: "needs-svg-model as svg", format: "svg" }, svgEnv);
    expect(r.isError).toBeUndefined();
    expect((await openAiImage())["svg[model]"]).toBe("svg-author-test");

    await call("generate_image", { prompt: "png please" }, svgEnv);
    expect((await openAiImage()).svg).toBeUndefined();
  });

  it("needs count 1, appears in list_images, and can't be edited", async () => {
    let r = await call("generate_image", { prompt: "x", format: "svg", count: 2 });
    expect(textOf(r)).toContain("count must be 1");

    r = await call("generate_image", { prompt: "fox icon", format: "svg" });
    const { id } = r.structuredContent;
    const list = await call("list_images", {});
    expect(list.structuredContent.images.map((i) => i.id)).toContain(id);

    r = await call("edit_image", { images: [id], prompt: "make it blue" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("is an SVG");
  });
});

describe("edit_image with a mask", () => {
  it("marks the base image and the mask for Nano Banana 3", async () => {
    await seed(ID);
    await seed(ID2);
    const r = await call("edit_image", { images: [ID], mask: ID2, prompt: "make the sky purple", model: "gemini-nano-banana-3" });
    expect(r.isError).toBeUndefined();
    const parts = (await geminiLog()).image.contents[0].parts;
    expect(parts).toHaveLength(3);
    expect(parts[0].imageMetadata).toEqual({ referenceType: "BASE_IMAGE" });
    expect(parts[1].imageMetadata).toEqual({ referenceType: "MASK" });
    expect(parts[2].text).toBe("make the sky purple");
  });

  it("refuses masks on other models, of another size, or with svg", async () => {
    await seed(ID);
    await seed(ID2, pngOfSize(4, 4));
    let r = await call("edit_image", { images: [ID], mask: ID, prompt: "x" });
    expect(textOf(r)).toContain("doesn't take a mask. Use gemini-nano-banana-3");
    r = await call("edit_image", { images: [ID], mask: ID2, prompt: "x", model: "gemini-nano-banana-3" });
    expect(textOf(r)).toContain("The mask is 4x4 but the image is 2x3");
    r = await call("edit_image", { images: [ID], mask: ID, prompt: "x", model: "gemini-nano-banana-3", format: "svg" });
    expect(textOf(r)).toContain("can't return SVG");
  });
});
