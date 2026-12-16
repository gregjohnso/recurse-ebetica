import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addUpload,
  registerFile,
  removeFile,
} from "../../src/agents/runtime/attachments/publish";
import {
  MAX_FILE_BYTES,
  MAX_UPLOAD_BYTES,
} from "../../src/agents/runtime/attachments/base";
import { publishedFiles } from "../../src/agents/runtime/attachments/published";

async function withCollection(fn: (collection: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "publish-"));
  const collection = join(root, "collection");
  await mkdir(collection);
  try {
    await fn(collection);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("rejects one file above the per-file limit", () =>
  withCollection(async (collection) => {
    await expect(
      addUpload(collection, "owner", new Uint8Array(5), "large.bin", {
        limits: { maxFileBytes: 4 },
      }),
    ).rejects.toThrow("file is too large");
  }));

test("a conversation can hold more than the former 100 MB cap", () =>
  withCollection(async (collection) => {
    const ids = (() => {
      let n = 0;
      return () => (++n).toString(16).padStart(32, "0");
    })();
    const items = [];
    const payload = new Uint8Array(MAX_UPLOAD_BYTES);
    for (let n = 0; n < 5; n++)
      items.push(
        await addUpload(collection, "owner", payload, `f${n}.bin`, {
          ids,
          limits: { maxFileBytes: MAX_FILE_BYTES },
        }),
      );
    expect(items).toHaveLength(5);
    expect(await publishedFiles(collection, "owner")).toHaveLength(5);
    expect(await removeFile(collection, "owner", String(items[0]!.id))).toBe(
      true,
    );
  }));

test("a publication records its path without copying; uploads stay at 25 MB", () =>
  withCollection(async (collection) => {
    const folder = join(collection, "..");
    const source = join(folder, "big.bin");
    await writeFile(source, "x");
    await truncate(source, MAX_FILE_BYTES + 1);
    const run = "a".repeat(32);
    const published = await registerFile(
      collection,
      "owner",
      run,
      "call-1",
      source,
      "/",
    );
    expect(published).toMatchObject({ name: "big.bin", path: source });
    expect(await readdir(collection)).toEqual([`${published.id}.json`]);
    const second = join(folder, "second.txt");
    await writeFile(second, "second published file");
    const other = await registerFile(
      collection,
      "owner",
      run,
      "call-1",
      "second.txt",
      folder,
      { manyPerCall: true },
    );
    expect(other.path).toBe(second);
    for (const [path, id] of [
      [source, published.id],
      ["second.txt", other.id],
    ]) {
      const replayed = await registerFile(
        collection,
        "owner",
        run,
        "call-1",
        String(path),
        folder,
        { manyPerCall: true },
      );
      expect(replayed.id).toBe(id);
    }
    await rm(source);
    expect(
      (await publishedFiles(collection, "owner")).map((file) => file.path),
    ).toEqual(expect.arrayContaining([source, second]));
    await expect(
      registerFile(collection, "owner", run, "call-2", source, "/"),
    ).rejects.toThrow("No such file or directory");
    await expect(
      registerFile(collection, "owner", run, "call-3", folder, "/"),
    ).rejects.toThrow("source must be a regular file");
    await expect(
      addUpload(
        collection,
        "owner",
        new Uint8Array(MAX_UPLOAD_BYTES + 1),
        "big.bin",
      ),
    ).rejects.toThrow("file is too large (max 100 MB)");
    expect(await removeFile(collection, "owner", String(other.id))).toBe(true);
    expect(await publishedFiles(collection, "owner")).toHaveLength(1);
  }));

test("publishing an image snapshots its bytes so overwriting the file preserves earlier turns", () =>
  withCollection(async (collection) => {
    const folder = join(collection, "..");
    const figure = join(folder, "fig.png");
    const png1 = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
    ]);
    const png2 = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6, 5,
    ]);
    await writeFile(figure, png1);
    const first = await registerFile(
      collection,
      "owner",
      "a".repeat(32),
      "call-1",
      "fig.png",
      folder,
    );
    expect(first.path).toBeUndefined();
    expect(first.inline_media_type).toBe("image/png");
    expect(first.size).toBe(png1.length);

    await writeFile(figure, png2);
    const second = await registerFile(
      collection,
      "owner",
      "b".repeat(32),
      "call-2",
      "fig.png",
      folder,
    );
    expect(second.id).not.toBe(first.id);
    expect(second.size).toBe(png2.length);

    const firstBlob = new Uint8Array(
      await Bun.file(join(collection, `${first.id}.blob`)).arrayBuffer(),
    );
    const secondBlob = new Uint8Array(
      await Bun.file(join(collection, `${second.id}.blob`)).arrayBuffer(),
    );
    expect(firstBlob).toEqual(png1);
    expect(secondBlob).toEqual(png2);
  }));
