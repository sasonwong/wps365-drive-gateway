// aws-chunked 解码（S3 流式上传的分块编码）。
// 新版 AWS SDK / CLI 默认给上传算 CRC 校验，请求体用 aws-chunked 编码、校验值放在 trailer：
//   x-amz-content-sha256: STREAMING-UNSIGNED-PAYLOAD-TRAILER
// 也兼容带分块签名的 STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER]。
//
// 格式：<hex 长度>[;chunk-signature=<sig>]\r\n<数据>\r\n ... 0[;...]\r\n[<trailer>:<值>\r\n]*\r\n
//
// 分块签名不逐块校验：请求头的种子签名已经认证了身份，分块签名只防传输中篡改，
// 与网关已经接受的 UNSIGNED-PAYLOAD 是同一安全级别。数据完整性改由 trailer
// 里的 CRC32 / SHA256 校验值保证（见 s3.js 的 checksum 校验）。
import { Transform } from "node:stream";

export const isStreamingPayload = (v) => typeof v === "string" && v.startsWith("STREAMING-");

const CRLF = Buffer.from("\r\n");
const MAX_LINE = 4096;

export function createChunkDecoder() {
  let buf = Buffer.alloc(0);
  let state = "size"; // size → data → crlf → size ... → trailer → done
  let remaining = 0;
  const trailers = {};

  const fail = (cb, msg) => {
    const e = new Error(`aws-chunked: ${msg}`);
    e.status = 400;
    cb(e);
  };

  const dec = new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (state === "data") {
          if (buf.length === 0) break;
          const n = Math.min(remaining, buf.length);
          this.push(buf.subarray(0, n));
          buf = buf.subarray(n);
          remaining -= n;
          if (remaining === 0) state = "crlf";
          continue;
        }
        if (state === "done") { buf = Buffer.alloc(0); break; }
        const i = buf.indexOf(CRLF);
        if (i === -1) {
          if (buf.length > MAX_LINE) return fail(cb, "line too long");
          break;
        }
        const line = buf.subarray(0, i).toString("latin1");
        buf = buf.subarray(i + 2);
        if (state === "crlf") {
          if (line !== "") return fail(cb, "missing CRLF after chunk data");
          state = "size";
        } else if (state === "size") {
          const hex = line.split(";")[0].trim();
          if (!/^[0-9a-fA-F]+$/.test(hex)) return fail(cb, `bad chunk size "${hex.slice(0, 20)}"`);
          remaining = parseInt(hex, 16);
          state = remaining === 0 ? "trailer" : "data";
        } else if (state === "trailer") {
          if (line === "") { state = "done"; continue; }
          const c = line.indexOf(":");
          if (c > 0) trailers[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
        }
      }
      cb();
    },
    flush(cb) {
      // 最后一行空行有的客户端不发；只要 0 长度块到了就算完整
      if (state === "trailer" || state === "done") return cb();
      fail(cb, "truncated body");
    },
  });
  dec.trailers = trailers;
  return dec;
}
