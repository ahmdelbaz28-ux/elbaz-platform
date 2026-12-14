/**
 * COVERAGE SUITE — api/lib/r2.ts (Task 4-f, wave F).
 *
 * The @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner boundary is fully
 * mocked (command constructors capture their input; the S3 client's `send` and
 * the presigner are vi.fn stubs) — no network, no credentials, no real R2.
 * The env boundary is a mutable mock so every configuration branch is driven:
 *   • getR2Client: not-configured throw, account-id endpoint derivation,
 *     singleton behavior (later env mutations never re-construct),
 *   • presign lanes: stream (GetObject/inline/30min), upload (PutObject/5min),
 *     download (GetObject/attachment + filename sanitization incl. Arabic),
 *   • getR2ObjectMetadata: head success, 404 via $metadata, "NotFound" name,
 *     unexpected error → silent null, missing bucket → silent null,
 *   • deleteR2Object: command shape + failure logged then rethrown,
 *   • validateFileForUpload: zero/negative/oversize/disallowed-type throws,
 *     allowlist membership, empty content-type bypass, context in messages.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const sendMock = vi.fn();
  const getSignedUrlMock = vi.fn();
  // must stay constructible (`new S3Client(...)`) — hence a non-arrow function
  const S3ClientMock = vi.fn().mockImplementation(function FakeS3Client(this: Record<string, unknown>, config: unknown) {
    this.config = config;
    this.send = sendMock;
  });
  const makeCommand = (name: string) => {
    const cmd = vi.fn();
    // non-arrow implementation so `new cmd({...})` stays valid
    cmd.mockImplementation(function FakeCommand(this: Record<string, unknown>, input: unknown) {
      this.__cmd = name;
      this.input = input;
    });
    return cmd;
  };
  return {
    sendMock,
    getSignedUrlMock,
    S3ClientMock,
    GetObjectCommand: makeCommand("GetObjectCommand"),
    PutObjectCommand: makeCommand("PutObjectCommand"),
    HeadObjectCommand: makeCommand("HeadObjectCommand"),
    DeleteObjectCommand: makeCommand("DeleteObjectCommand"),
  };
});

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: h.S3ClientMock,
  GetObjectCommand: h.GetObjectCommand,
  PutObjectCommand: h.PutObjectCommand,
  HeadObjectCommand: h.HeadObjectCommand,
  DeleteObjectCommand: h.DeleteObjectCommand,
}));
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: h.getSignedUrlMock }));

const envMock = vi.hoisted(() => ({
  R2_ACCOUNT_ID: "" as string | undefined,
  R2_ACCESS_KEY_ID: "" as string | undefined,
  R2_SECRET_ACCESS_KEY: "" as string | undefined,
  R2_BUCKET_NAME: "" as string | undefined,
  R2_ENDPOINT: "" as string | undefined,
}));
vi.mock("./env", () => ({ env: envMock }));

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  REFERENCE_ALLOWED_CONTENT_TYPES,
  REFERENCE_MAX_FILE_SIZE,
  deleteR2Object,
  generateR2DownloadUrl,
  generateR2PresignedUrl,
  generateR2UploadUrl,
  getR2Client,
  getR2ObjectMetadata,
  validateFileForUpload,
} from "./r2";
import { logger } from "./logger.js";

const FULL_ENV = {
  R2_ACCOUNT_ID: "acc-42",
  R2_ACCESS_KEY_ID: "ak",
  R2_SECRET_ACCESS_KEY: "sk",
  R2_BUCKET_NAME: "elbaz-bucket",
  R2_ENDPOINT: "",
};

beforeEach(() => {
  h.sendMock.mockReset();
  h.getSignedUrlMock
    .mockReset()
    .mockImplementation(
      async (_client: unknown, cmd: { __cmd: string; input: { Key?: string } }) =>
        `https://signed.test/${cmd.__cmd}/${cmd.input.Key ?? ""}`,
    );
  h.S3ClientMock.mockClear();
  h.GetObjectCommand.mockClear();
  h.PutObjectCommand.mockClear();
  h.HeadObjectCommand.mockClear();
  h.DeleteObjectCommand.mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
});

describe("r2.coverage — client singleton + configuration branches", () => {
  it("without any R2 env vars the client refuses with the explicit not-configured error", () => {
    Object.assign(envMock, { R2_ACCOUNT_ID: "", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "", R2_BUCKET_NAME: "", R2_ENDPOINT: "" });
    expect(() => getR2Client()).toThrow(/R2 is not configured/);
    // keys missing even with an endpoint present → same guard
    Object.assign(envMock, { R2_ENDPOINT: "https://endpoint.example", R2_ACCESS_KEY_ID: "" });
    expect(() => getR2Client()).toThrow(/R2 is not configured/);
    expect(h.S3ClientMock).not.toHaveBeenCalled();
  });

  it("derives the endpoint from R2_ACCOUNT_ID, pins the client config, and never re-constructs afterwards", () => {
    Object.assign(envMock, FULL_ENV); // R2_ENDPOINT empty → account-id derivation lane
    const client = getR2Client();
    expect(h.S3ClientMock).toHaveBeenCalledTimes(1);
    expect(h.S3ClientMock.mock.calls[0][0]).toEqual({
      region: "auto",
      endpoint: "https://acc-42.r2.cloudflarestorage.com",
      credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
      forcePathStyle: false,
    });
    // singleton: even mutated env must not re-read into a second client
    envMock.R2_ENDPOINT = "https://explicit.example";
    expect(getR2Client()).toBe(client);
    expect(getR2Client()).toBe(client);
    expect(h.S3ClientMock).toHaveBeenCalledTimes(1);
  });
});

describe("r2.coverage — validateFileForUpload", () => {
  const ONE_GB = 1024 * 1024 * 1024;

  it("rejects zero/negative sizes, oversize, and unsupported types — with context in every message", () => {
    expect(() => validateFileForUpload(0, "video/mp4")).toThrow("Invalid file size for upload: 0 bytes");
    expect(() => validateFileForUpload(-5, "video/mp4", "lesson")).toThrow("Invalid file size for lesson: -5 bytes");
    expect(() => validateFileForUpload(ONE_GB + 1, "video/mp4")).toThrow(
      "File too large for upload: 1024.0MB exceeds 1024MB limit",
    );
    expect(() => validateFileForUpload(10, "application/x-msdownload")).toThrow(
      'Unsupported file type for upload: "application/x-msdownload"',
    );
    expect(() => validateFileForUpload(10, "application/x-msdownload", "reference")).toThrow(/Allowed: /);
  });

  it("accepts the pinned allowlist (1GB boundary inclusive) and bypasses the type gate on empty content-type", () => {
    expect(() => validateFileForUpload(ONE_GB, "video/mp4")).not.toThrow();
    for (const ok of [
      "video/webm",
      "video/quicktime",
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
      "image/svg+xml",
      "application/pdf",
      "text/plain",
      "application/json",
      "application/zip",
      "application/x-zip-compressed",
      "application/x-rar-compressed",
      "application/vnd.rar",
      "application/x-7z-compressed",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-powerpoint",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/octet-stream",
    ]) {
      expect(() => validateFileForUpload(10, ok)).not.toThrow();
    }
    expect(() => validateFileForUpload(10, "")).not.toThrow(); // no content-type → only the size gates apply
  });

  it("exports the reference-upload constants (50MB cap, document/CAD allowlist without video)", () => {
    expect(REFERENCE_MAX_FILE_SIZE).toBe(50 * 1024 * 1024);
    for (const ok of [
      "text/csv",
      "text/markdown",
      "application/rtf",
      "application/vnd.oasis.opendocument.spreadsheet",
      "image/bmp",
      "image/tiff",
      "application/x-tar",
      "application/gzip",
      "application/x-gtar",
      "model/stl",
      "application/sla",
      "application/dwg",
      "application/x-autocad",
      "image/vnd.dxf",
    ]) {
      expect(REFERENCE_ALLOWED_CONTENT_TYPES.has(ok)).toBe(true);
    }
    expect(REFERENCE_ALLOWED_CONTENT_TYPES.has("video/mp4")).toBe(false); // video allowlist is the upload lane's job
  });
});

describe("r2.coverage — presigned URL lanes", () => {
  it("generateR2PresignedUrl: GetObject + inline disposition, 30-minute default, custom expiry honored", async () => {
    const url = await generateR2PresignedUrl({ objectKey: "videos/lesson-5.mp4" });
    expect(url).toBe("https://signed.test/GetObjectCommand/videos/lesson-5.mp4");
    expect(h.GetObjectCommand.mock.calls[0][0]).toEqual({
      Bucket: "elbaz-bucket",
      Key: "videos/lesson-5.mp4",
      ResponseContentType: "video/mp4",
      ResponseContentDisposition: 'inline; filename="video.mp4"',
    });
    const [, cmd, opts] = h.getSignedUrlMock.mock.calls[0];
    expect((cmd as { __cmd: string }).__cmd).toBe("GetObjectCommand");
    expect(opts).toEqual({ expiresIn: 1800 });

    await generateR2PresignedUrl({ objectKey: "videos/v.webm", expiresIn: 45, disposition: "attachment" });
    expect(h.GetObjectCommand.mock.calls[1][0]).toMatchObject({
      ResponseContentDisposition: 'attachment; filename="video.mp4"',
    });
    expect(h.getSignedUrlMock.mock.calls[1][2]).toEqual({ expiresIn: 45 });
  });

  it("generateR2UploadUrl: PutObject with content-type, 5-minute default expiry", async () => {
    const url = await generateR2UploadUrl("references/file-123.pdf", "application/pdf");
    expect(url).toBe("https://signed.test/PutObjectCommand/references/file-123.pdf");
    expect(h.PutObjectCommand.mock.calls[0][0]).toEqual({
      Bucket: "elbaz-bucket",
      Key: "references/file-123.pdf",
      ContentType: "application/pdf",
    });
    expect(h.getSignedUrlMock.mock.calls[0][2]).toEqual({ expiresIn: 300 });

    await generateR2UploadUrl("refs/a.zip", "application/zip", 90);
    expect(h.getSignedUrlMock.mock.calls[1][2]).toEqual({ expiresIn: 90 });
  });

  it("generateR2DownloadUrl: attachment disposition with sanitized filename (Arabic + dot + dash preserved)", async () => {
    await generateR2DownloadUrl("refs/a b.pdf", "my report$.pdf");
    expect(h.GetObjectCommand.mock.calls[0][0]).toEqual({
      Bucket: "elbaz-bucket",
      Key: "refs/a b.pdf",
      ResponseContentType: undefined,
      ResponseContentDisposition: 'attachment; filename="my_report_.pdf"',
    });
    expect(h.getSignedUrlMock.mock.calls[0][2]).toEqual({ expiresIn: 3600 });

    await generateR2DownloadUrl("refs/t.pdf", "تقرير-1.pdf", "application/pdf", 120);
    expect(h.GetObjectCommand.mock.calls[1][0]).toMatchObject({
      ResponseContentType: "application/pdf",
      ResponseContentDisposition: 'attachment; filename="تقرير-1.pdf"',
    });
    expect(h.getSignedUrlMock.mock.calls[1][2]).toEqual({ expiresIn: 120 });
  });
});

describe("r2.coverage — metadata head + delete", () => {
  it("getR2ObjectMetadata: HeadObject success shape; 404 and NotFound → {exists:false}; unexpected error → null", async () => {
    const when = new Date("2026-02-03T04:05:06.000Z");
    h.sendMock.mockResolvedValueOnce({ ContentLength: 1024, ContentType: "video/mp4", LastModified: when });
    expect(await getR2ObjectMetadata("videos/lesson-5.mp4")).toEqual({
      exists: true,
      sizeBytes: 1024,
      contentType: "video/mp4",
      lastModified: when,
    });
    expect(h.HeadObjectCommand.mock.calls[0][0]).toEqual({ Bucket: "elbaz-bucket", Key: "videos/lesson-5.mp4" });

    h.sendMock.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
    expect(await getR2ObjectMetadata("gone.mp4")).toEqual({ exists: false });

    h.sendMock.mockRejectedValueOnce({ name: "NotFound" });
    expect(await getR2ObjectMetadata("gone.mp4")).toEqual({ exists: false });

    h.sendMock.mockRejectedValueOnce(new Error("boom"));
    expect(await getR2ObjectMetadata("broken.mp4")).toBeNull();
  });

  it("deleteR2Object: sends DeleteObjectCommand; failures are logged then rethrown", async () => {
    h.sendMock.mockResolvedValueOnce({});
    await deleteR2Object("videos/old.mp4");
    expect(h.DeleteObjectCommand.mock.calls[0][0]).toEqual({ Bucket: "elbaz-bucket", Key: "videos/old.mp4" });

    h.sendMock.mockRejectedValueOnce(new Error("delete denied"));
    await expect(deleteR2Object("videos/old.mp4")).rejects.toThrow("delete denied");
    expect(logger.warn).toHaveBeenCalledWith("[R2] Failed to delete object", {
      objectKey: "videos/old.mp4",
      error: "Error: delete denied",
    });
  });
});

describe("r2.coverage — missing bucket name (every lane rejects even with a cached client)", () => {
  it("presign/upload/download/delete throw, metadata head degrades to null", async () => {
    envMock.R2_BUCKET_NAME = "";
    await expect(generateR2PresignedUrl({ objectKey: "x.mp4" })).rejects.toThrow("R2 bucket is not configured");
    await expect(generateR2UploadUrl("x", "application/pdf")).rejects.toThrow("R2 bucket is not configured");
    await expect(generateR2DownloadUrl("x", "f.pdf")).rejects.toThrow("R2 bucket is not configured");
    await expect(deleteR2Object("x")).rejects.toThrow("R2 bucket is not configured");
    expect(await getR2ObjectMetadata("x")).toBeNull(); // caught as a generic failure → silent null
  });
});

describe("r2.coverage — fresh module instance honors an explicit R2_ENDPOINT", () => {
  it("an explicit R2_ENDPOINT wins over account-id derivation on a clean registry", async () => {
    Object.assign(envMock, {
      R2_ACCOUNT_ID: "acc-99",
      R2_ACCESS_KEY_ID: "ak2",
      R2_SECRET_ACCESS_KEY: "sk2",
      R2_BUCKET_NAME: "bucket-2",
      R2_ENDPOINT: "https://custom-endpoint.example",
    });
    vi.resetModules();
    const s3 = await import("@aws-sdk/client-s3");
    const r2 = await import("./r2.js");
    await r2.getR2Client();
    expect(s3.S3Client).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://custom-endpoint.example" }),
    );
  });
});
