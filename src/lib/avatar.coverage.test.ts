/**
 * Coverage suite for src/lib/avatar.ts — the parts avatar.test.ts cannot
 * reach: the AvatarError class and the fileToAvatarDataUrl canvas pipeline
 * (decode → center cover-crop → square resize → JPEG data URL, with every
 * typed failure path).
 *
 * vitest.config runs everything in the node environment, so the browser
 * surface (createImageBitmap, Image, URL.createObjectURL, document/canvas)
 * is stubbed with controllable fakes — the assertions pin the pipeline's
 * geometry, cleanup calls, and error codes, not real pixel data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AVATAR_OUTPUT_QUALITY,
  AVATAR_OUTPUT_SIZE,
  AvatarError,
  fileToAvatarDataUrl,
} from "./avatar";

// ─── Browser surface fakes ───────────────────────────────────────────────────

let imageShouldLoad = true;
let imageNaturalSize = { width: 0, height: 0 };

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;
  private _src = "";

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
    queueMicrotask(() => {
      if (imageShouldLoad) {
        this.naturalWidth = imageNaturalSize.width;
        this.naturalHeight = imageNaturalSize.height;
        this.onload?.();
      } else {
        this.onerror?.();
      }
    });
  }
}

interface DrawCall {
  source: unknown;
  sx: number;
  sy: number;
  sWidth: number;
  sHeight: number;
  dx: number;
  dy: number;
  dWidth: number;
  dHeight: number;
}

function makeCanvas(toDataUrlResult: string | Error) {
  const drawCalls: DrawCall[] = [];
  const ctx2d = {
    imageSmoothingQuality: "",
    drawImage: vi.fn((...args: unknown[]) => {
      drawCalls.push({
        source: args[0],
        sx: args[1] as number,
        sy: args[2] as number,
        sWidth: args[3] as number,
        sHeight: args[4] as number,
        dx: args[5] as number,
        dy: args[6] as number,
        dWidth: args[7] as number,
        dHeight: args[8] as number,
      });
    }),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx2d),
    toDataURL: vi.fn(() => {
      if (toDataUrlResult instanceof Error) throw toDataUrlResult;
      return toDataUrlResult;
    }),
  };
  return { canvas, ctx2d, drawCalls };
}

let canvasInstance = makeCanvas("data:image/jpeg;base64,/9j/4AAQSkZJRg==");

const createImageBitmapMock = vi.fn();
const createObjectURLMock = vi.fn(() => "blob:avatar-fake");
const revokeObjectURLMock = vi.fn();

function stubBrowser() {
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("createImageBitmap", createImageBitmapMock);
  vi.stubGlobal("URL", { createObjectURL: createObjectURLMock, revokeObjectURL: revokeObjectURLMock });
  vi.stubGlobal("document", {
    createElement: vi.fn((tag: string) => {
      if (tag !== "canvas") throw new Error(`unexpected element: ${tag}`);
      return canvasInstance.canvas;
    }),
  });
}

/** fileToAvatarDataUrl only reads type/size — a plain object is enough. */
const file = (type: string, size: number) => ({ type, size }) as unknown as File;

const GOOD_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

describe("AvatarError", () => {
  it("carries the typed code, a stable name, and a parseable message", () => {
    const err = new AvatarError("decode-failed");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("AvatarError");
    expect(err.code).toBe("decode-failed");
    expect(err.message).toBe("avatar:decode-failed");
  });
});

describe("fileToAvatarDataUrl — pre-decode guards", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    createImageBitmapMock.mockReset();
    createObjectURLMock.mockReset();
    revokeObjectURLMock.mockReset();
    imageShouldLoad = true;
    imageNaturalSize = { width: 0, height: 0 };
    canvasInstance = makeCanvas(GOOD_JPEG);
  });

  beforeEach(() => {
    stubBrowser();
  });

  it("rejects an unsupported type before any decode work", async () => {
    await expect(fileToAvatarDataUrl(file("image/svg+xml", 100))).rejects.toMatchObject({
      name: "AvatarError",
      code: "unsupported-type",
    });
    expect(createImageBitmapMock).not.toHaveBeenCalled();
  });

  it("rejects an oversized raw pick before any decode work", async () => {
    await expect(fileToAvatarDataUrl(file("image/png", 8 * 1024 * 1024 + 1))).rejects.toMatchObject({
      code: "too-large",
    });
    expect(createImageBitmapMock).not.toHaveBeenCalled();
  });
});

describe("fileToAvatarDataUrl — bitmap decode lane", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    createImageBitmapMock.mockReset();
    createObjectURLMock.mockReset();
    revokeObjectURLMock.mockReset();
    imageShouldLoad = true;
    imageNaturalSize = { width: 0, height: 0 };
    canvasInstance = makeCanvas(GOOD_JPEG);
  });

  beforeEach(() => {
    stubBrowser();
  });

  it("landscape image: center cover-crop keeps the square source window and closes the bitmap", async () => {
    const bitmap = {
      width: 400,
      height: 200,
      close: vi.fn(),
    };
    createImageBitmapMock.mockResolvedValueOnce(bitmap);

    const out = await fileToAvatarDataUrl(file("image/png", 1000));

    expect(out).toBe(GOOD_JPEG);
    expect(canvasInstance.canvas.width).toBe(AVATAR_OUTPUT_SIZE);
    expect(canvasInstance.canvas.height).toBe(AVATAR_OUTPUT_SIZE);
    expect(canvasInstance.ctx2d.imageSmoothingQuality).toBe("high");
    // side = min(400,200)=200; sx centers horizontally (100), sy = 0
    expect(canvasInstance.drawCalls[0]).toMatchObject({
      source: bitmap,
      sx: 100,
      sy: 0,
      sWidth: 200,
      sHeight: 200,
      dx: 0,
      dy: 0,
      dWidth: AVATAR_OUTPUT_SIZE,
      dHeight: AVATAR_OUTPUT_SIZE,
    });
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(canvasInstance.canvas.toDataURL).toHaveBeenCalledWith("image/jpeg", AVATAR_OUTPUT_QUALITY);
  });

  it("portrait image: the crop window moves vertically instead", async () => {
    const bitmap = { width: 200, height: 500, close: vi.fn() };
    createImageBitmapMock.mockResolvedValueOnce(bitmap);

    await fileToAvatarDataUrl(file("image/webp", 1000));

    expect(canvasInstance.drawCalls[0]).toMatchObject({ sx: 0, sy: 150, sWidth: 200, sHeight: 200 });
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("a zero-dimension bitmap (corrupt file that still decodes) fails with decode-failed", async () => {
    createImageBitmapMock.mockResolvedValueOnce({ width: 0, height: 0, close: vi.fn() });

    await expect(fileToAvatarDataUrl(file("image/png", 100))).rejects.toMatchObject({ code: "decode-failed" });
  });

  it("an unavailable canvas 2d context fails with the unknown code", async () => {
    createImageBitmapMock.mockResolvedValueOnce({ width: 100, height: 100, close: vi.fn() });
    const noCtx = makeCanvas(GOOD_JPEG);
    noCtx.canvas.getContext = vi.fn(() => null);
    canvasInstance = noCtx;

    await expect(fileToAvatarDataUrl(file("image/png", 100))).rejects.toMatchObject({ code: "unknown" });
  });

  it("an oversized compressed output fails fast client-side with too-large", async () => {
    createImageBitmapMock.mockResolvedValueOnce({ width: 100, height: 100, close: vi.fn() });
    const huge = `data:image/jpeg;base64,${"A".repeat(400_001)}`;
    canvasInstance = makeCanvas(huge);

    await expect(fileToAvatarDataUrl(file("image/png", 100))).rejects.toMatchObject({ code: "too-large" });
  });

  it("a malformed compressed output (invalid base64 chars) is rejected by the server-contract guard", async () => {
    createImageBitmapMock.mockResolvedValueOnce({ width: 100, height: 100, close: vi.fn() });
    canvasInstance = makeCanvas("data:image/jpeg;base64,not##base64!!");

    await expect(fileToAvatarDataUrl(file("image/png", 100))).rejects.toMatchObject({ code: "too-large" });
  });
});

describe("fileToAvatarDataUrl — <img> fallback lane", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    createImageBitmapMock.mockReset();
    createObjectURLMock.mockReset();
    revokeObjectURLMock.mockReset();
    imageShouldLoad = true;
    imageNaturalSize = { width: 0, height: 0 };
    canvasInstance = makeCanvas(GOOD_JPEG);
  });

  beforeEach(() => {
    stubBrowser();
  });

  it("when createImageBitmap is unavailable, decodes via Image + object URL and still re-encodes", async () => {
    createImageBitmapMock.mockRejectedValueOnce(new Error("no bitmap support"));
    imageNaturalSize = { width: 640, height: 640 };

    const out = await fileToAvatarDataUrl(file("image/jpeg", 1000));

    expect(out).toBe(GOOD_JPEG);
    expect(createObjectURLMock).toHaveBeenCalledWith(expect.objectContaining({ type: "image/jpeg" }));
    expect(revokeObjectURLMock).not.toHaveBeenCalled(); // success keeps the URL till GC
    expect(canvasInstance.drawCalls[0]).toMatchObject({ sx: 0, sy: 0, sWidth: 640, sHeight: 640 });
  });

  it("a decode failure on the <img> path revokes the object URL and throws decode-failed", async () => {
    createImageBitmapMock.mockRejectedValueOnce(new Error("no bitmap support"));
    imageShouldLoad = false;

    await expect(fileToAvatarDataUrl(file("image/png", 100))).rejects.toMatchObject({ code: "decode-failed" });
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:avatar-fake");
  });
});
