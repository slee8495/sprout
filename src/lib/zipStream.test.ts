import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { crc32, zipStream, type ZipEntry } from "./zipStream";

async function collect(stream: ReadableStream<Uint8Array>) {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

describe("zipStream", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789")).toString(16)).toBe("cbf43926");
  });

  it("writes an archive unzip can list and test", async () => {
    async function* files(): AsyncGenerator<ZipEntry> {
      yield { name: "2026-12-25/1.jpg", day: "2026-12-25", data: new TextEncoder().encode("first photo") };
      yield { name: "2026-12-26/1.jpg", day: "2026-12-26", data: new Uint8Array([1, 2, 3, 255]) };
    }
    const zip = await collect(zipStream(files()));
    const dir = mkdtempSync(join(tmpdir(), "ziptest-"));
    const path = join(dir, "t.zip");
    writeFileSync(path, zip);
    const list = execFileSync("unzip", ["-l", path]).toString();
    expect(list).toContain("2026-12-25/1.jpg");
    expect(list).toContain("2026-12-26/1.jpg");
    expect(execFileSync("unzip", ["-t", path]).toString()).toContain("No errors detected");
  });
});
