// aws-chunked 解码：任意切分的输入（网络分包）都能正确解码，trailer 能取到，截断报错
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createChunkDecoder } from "../src/awschunked.js";

async function decode(buf, step) {
  const dec = createChunkDecoder();
  const pieces = [];
  for (let i = 0; i < buf.length; i += step) pieces.push(buf.subarray(i, i + step));
  const out = [];
  for await (const c of Readable.from(pieces).pipe(dec)) out.push(c);
  return { data: Buffer.concat(out), trailers: dec.trailers };
}

const enc = "5;chunk-signature=" + "a".repeat(64) + "\r\nhello\r\n" +
  "6;chunk-signature=" + "b".repeat(64) + "\r\n world\r\n" +
  "0;chunk-signature=" + "c".repeat(64) + "\r\n" +
  "x-amz-checksum-crc32:AAAAAA==\r\n\r\n";

test("任意分包都能正确解码，trailer 可读", async () => {
  for (const step of [1, 2, 3, 7, 64, 4096]) {
    const { data, trailers } = await decode(Buffer.from(enc), step);
    assert.equal(data.toString(), "hello world", `step=${step}`);
    assert.equal(trailers["x-amz-checksum-crc32"], "AAAAAA==");
  }
});

test("缺最后一个 0 长度块 → 报错（body 被截断）", async () => {
  await assert.rejects(decode(Buffer.from("5\r\nhello\r\n"), 4), /truncated/);
});

test("非法块长度 → 报错", async () => {
  await assert.rejects(decode(Buffer.from("zz\r\nhello\r\n0\r\n\r\n"), 4), /bad chunk size/);
});

test("落盘临时目录在进程退出时自动删除（不依赖网关入口注册清理）", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const script = `import { spool, tmpDir } from ${JSON.stringify(new URL("../src/spool.js", import.meta.url).href)};
    import { Readable } from "node:stream";
    await spool(Readable.from([Buffer.from("x")]));
    console.log(tmpDir());`;
  const dir = execFileSync(process.execPath, ["--input-type=module", "-e", script]).toString().trim();
  assert.ok(dir.includes("wps365-gw-"));
  assert.equal(fs.existsSync(dir), false, "临时目录没有被清理");
});
