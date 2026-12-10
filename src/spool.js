// 请求体落盘：边写临时文件边算哈希，大对象不进内存。
// WPS 申请直传需要 size + 整体 sha256，必须先拿到完整内容；落盘后再从文件流式直传。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// 每个进程一个私有临时目录（0700），退出时整体删除；TMPDIR 可改位置
let dir = null;
export function tmpDir() {
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wps365-gw-"));
    // 谁建谁清：不只网关入口，任何用到落盘的进程（测试、脚本）正常退出时都删掉
    process.once("exit", cleanupTmpDir);
  }
  return dir;
}
export function tmpPath(tag = "body") {
  return path.join(tmpDir(), `${tag}-${crypto.randomUUID()}`);
}
export function cleanupTmpDir() {
  if (dir) { fs.rmSync(dir, { recursive: true, force: true }); dir = null; }
}
export function rmQuiet(file) {
  if (file) fs.rm(file, { force: true }, () => {});
}

// zlib.crc32 从 Node 20.15 / 22.2 起才有；没有就跳过 CRC32 校验
export const hasCrc32 = typeof zlib.crc32 === "function";

// src 可读流 → 临时文件。transforms 依次串在前面（例如 aws-chunked 解码）。
// 返回 { file, size, sha256(hex), md5(hex), crc32(base64|null) }，失败时临时文件已删除。
export async function spool(src, { transforms = [], tag } = {}) {
  const file = tmpPath(tag);
  const sha = crypto.createHash("sha256");
  const md5 = crypto.createHash("md5");
  let crc = 0, size = 0;
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      sha.update(chunk);
      md5.update(chunk);
      if (hasCrc32) crc = zlib.crc32(chunk, crc);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  try {
    await pipeline(src, ...transforms, tap, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (e) {
    rmQuiet(file);
    throw e;
  }
  let crc32 = null;
  if (hasCrc32) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(crc >>> 0);
    crc32 = b.toString("base64");
  }
  return { file, size, sha256: sha.digest("hex"), md5: md5.digest("hex"), crc32 };
}
