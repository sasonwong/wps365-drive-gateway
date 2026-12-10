// S3 写路径：PUT 落盘直传、aws-chunked（新版 SDK 默认的流式校验）、分块上传乱序到达、
// append-only（批量删除 / 覆盖）、S3 与 REST 共用缓存、最终一致窗口。纯本地 fake WPS。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import express from "express";
import aws4 from "aws4";
import { createS3App } from "../src/s3.js";
import { createRestApp } from "../src/rest.js";
import { DirCache } from "../src/dircache.js";
import { makeFakeWps, sha256 } from "./fake-wps.js";

const CREDS = { accessKeyId: "test", secretAccessKey: "test-secret" };

async function setup({ lagNew = false, appendOnlyPaths = [] } = {}) {
  const fake = makeFakeWps({ pageSize: 3, lagNew });
  await fake.listen();
  const dirs = new DirCache(fake.wps, { ttlMs: 30_000 });
  const common = {
    wps: fake.wps, buckets: [{ name: "b", driveId: "drive-1" }],
    creds: [{ accessKey: "test", secretKey: "test-secret" }], appendOnlyPaths, dirs,
  };
  const app = express();
  app.use("/rest", createRestApp(common));
  app.use(createS3App({ ...common, pruneEmptyDirs: true }));
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const port = srv.address().port;
  const host = `127.0.0.1:${port}`;

  // signHeaders 参与签名；rawHeaders 不签（模拟 aws-chunked 的 body 与声明不一致等）
  const s3 = (method, path, { body = "", headers = {}, sign = true } = {}) => new Promise((resolve, reject) => {
    const signed = aws4.sign({ method, path, host, headers: { host, ...headers }, body, service: "s3", region: "us-east-1" }, CREDS);
    const h = sign ? signed.headers : { ...signed.headers, Authorization: signed.headers.Authorization.replace(/Signature=\w+/, `Signature=${"0".repeat(64)}`) };
    const r = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on("error", reject);
    r.end(body);
  });
  const restAuth = "Basic " + Buffer.from("test:test-secret").toString("base64");
  const rest = (method, p, body) => fetch(`http://${host}/rest/b${p}`, { method, body, headers: { Authorization: restAuth } });
  const close = async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await fake.close();
  };
  return { fake, dirs, s3, rest, close };
}

const keysOf = (xml) => [...String(xml).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);

// aws-chunked 编码：chunks 是 Buffer 数组；trailers 形如 { "x-amz-checksum-crc32": "..." }
function awsChunked(chunks, { trailers = {}, signed = false } = {}) {
  const ext = signed ? `;chunk-signature=${"a".repeat(64)}` : "";
  const parts = [];
  for (const c of chunks) parts.push(Buffer.from(`${c.length.toString(16)}${ext}\r\n`), c, Buffer.from("\r\n"));
  parts.push(Buffer.from(`0${ext}\r\n`));
  for (const [k, v] of Object.entries(trailers)) parts.push(Buffer.from(`${k}:${v}\r\n`));
  parts.push(Buffer.from("\r\n"));
  return Buffer.concat(parts);
}
const crc32b64 = (buf) => { const b = Buffer.alloc(4); b.writeUInt32BE(zlib.crc32(buf) >>> 0); return b.toString("base64"); };

test("PUT → HEAD/GET/列举：内容一致，ETag 在三处相同", async () => {
  const t = await setup();
  try {
    const data = Buffer.from("hello gateway");
    const put = await t.s3("PUT", "/b/dir/x.txt", { body: data });
    assert.equal(put.status, 200);
    const head = await t.s3("HEAD", "/b/dir/x.txt");
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers["content-length"]), data.length);
    assert.equal(head.headers.etag, put.headers.etag);
    const get = await t.s3("GET", "/b/dir/x.txt");
    assert.deepEqual(get.body, data);
    assert.equal(get.headers.etag, put.headers.etag);
    const list = String((await t.s3("GET", "/b?list-type=2")).body);
    assert.ok(put.headers.etag?.length > 2);
    assert.ok(list.includes(`<ETag>${put.headers.etag}</ETag>`), "列举里的 ETag 与 PUT 返回的不一致");
  } finally { await t.close(); }
});

test("x-amz-content-sha256 与 body 不符 → 400，不上传", async () => {
  const t = await setup();
  try {
    const r = await t.s3("PUT", "/b/x.bin", { body: "abc", headers: { "X-Amz-Content-Sha256": sha256(Buffer.from("xyz")) } });
    assert.equal(r.status, 400);
    assert.match(String(r.body), /XAmzContentSHA256Mismatch/);
    assert.equal(t.fake.calls.uploads, 0);
  } finally { await t.close(); }
});

test("签名错误的 PUT 在读 body 之前就被拒（403），不上传", async () => {
  const t = await setup();
  try {
    const r = await t.s3("PUT", "/b/x.bin", { body: "abc", sign: false });
    assert.equal(r.status, 403);
    assert.equal(t.fake.calls.uploads, 0);
  } finally { await t.close(); }
});

test("aws-chunked + CRC32 trailer（新版 SDK 默认）：解码后入库；CRC 不符 → BadDigest", { skip: typeof zlib.crc32 !== "function" }, async () => {
  const t = await setup();
  try {
    const data = Buffer.from("chunked-upload-content-0123456789");
    const body = awsChunked([data.subarray(0, 10), data.subarray(10)], { trailers: { "x-amz-checksum-crc32": crc32b64(data) } });
    const headers = {
      "X-Amz-Content-Sha256": "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
      "Content-Encoding": "aws-chunked",
      "X-Amz-Decoded-Content-Length": String(data.length),
      "X-Amz-Trailer": "x-amz-checksum-crc32",
    };
    const ok = await t.s3("PUT", "/b/c.bin", { body, headers });
    assert.equal(ok.status, 200, String(ok.body));
    assert.deepEqual((await t.s3("GET", "/b/c.bin")).body, data);

    const bad = awsChunked([data], { trailers: { "x-amz-checksum-crc32": crc32b64(Buffer.from("other")) } });
    const r = await t.s3("PUT", "/b/d.bin", { body: bad, headers });
    assert.equal(r.status, 400);
    assert.match(String(r.body), /BadDigest/);
  } finally { await t.close(); }
});

test("aws-chunked 带分块签名（STREAMING-AWS4-HMAC-SHA256-PAYLOAD）可上传", async () => {
  const t = await setup();
  try {
    const data = Buffer.from("signed-chunks");
    const r = await t.s3("PUT", "/b/s.bin", {
      body: awsChunked([data], { signed: true }),
      headers: { "X-Amz-Content-Sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "Content-Encoding": "aws-chunked", "X-Amz-Decoded-Content-Length": String(data.length) },
    });
    assert.equal(r.status, 200, String(r.body));
    assert.deepEqual((await t.s3("GET", "/b/s.bin")).body, data);
  } finally { await t.close(); }
});

test("分块上传：分块乱序到达，按编号拼接并按 WPS 块大小重切", async () => {
  const t = await setup();
  try {
    const init = await t.s3("POST", "/b/big/f.bin?uploads");
    const id = String(init.body).match(/<UploadId>([^<]+)</)[1];
    const p1 = Buffer.from("first-part-"), p2 = Buffer.from("second-part");
    // 先到 2 再到 1（客户端并发传分块时的常态）
    assert.equal((await t.s3("PUT", `/b/big/f.bin?partNumber=2&uploadId=${id}`, { body: p2 })).status, 200);
    assert.equal((await t.s3("PUT", `/b/big/f.bin?partNumber=1&uploadId=${id}`, { body: p1 })).status, 200);
    const uploads = String((await t.s3("GET", "/b?uploads")).body);
    assert.match(uploads, new RegExp(`<UploadId>${id}</UploadId>`));
    const xml = "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>";
    const done = await t.s3("POST", `/b/big/f.bin?uploadId=${id}`, { body: xml });
    assert.equal(done.status, 200, String(done.body));
    assert.deepEqual((await t.s3("GET", "/b/big/f.bin")).body, Buffer.concat([p1, p2]));
    assert.equal((await t.s3("GET", `/b/big/f.bin?uploadId=${id}`)).status, 404); // 会话已清理
  } finally { await t.close(); }
});

test("分块上传：Complete 引用未上传的分块 → InvalidPart；Abort 后会话消失", async () => {
  const t = await setup();
  try {
    const id = String((await t.s3("POST", "/b/m.bin?uploads")).body).match(/<UploadId>([^<]+)</)[1];
    await t.s3("PUT", `/b/m.bin?partNumber=1&uploadId=${id}`, { body: "aaaa" });
    const r = await t.s3("POST", `/b/m.bin?uploadId=${id}`, { body: "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>3</PartNumber></Part></CompleteMultipartUpload>" });
    assert.equal(r.status, 400);
    assert.match(String(r.body), /InvalidPart/);
    assert.equal((await t.s3("DELETE", `/b/m.bin?uploadId=${id}`)).status, 204);
    assert.equal((await t.s3("GET", `/b/m.bin?uploadId=${id}`)).status, 404);
  } finally { await t.close(); }
});

test("append-only：DeleteObjects 不能绕过；新 key 可写，已有 key 不能覆盖", async () => {
  const t = await setup({ appendOnlyPaths: ["b/cold"] });
  try {
    assert.equal((await t.s3("PUT", "/b/cold/x", { body: "v1" })).status, 200);       // 新增允许
    const over = await t.s3("PUT", "/b/cold/x", { body: "v2" });                     // 覆盖拒绝
    assert.equal(over.status, 403);
    assert.match(String(over.body), /append-only/);
    assert.equal((await t.s3("PUT", "/b/tmp/y", { body: "y" })).status, 200);

    const xml = "<Delete><Object><Key>cold/x</Key></Object><Object><Key>tmp/y</Key></Object></Delete>";
    const r = String((await t.s3("POST", "/b?delete", { body: xml })).body);
    assert.match(r, /<Error><Key>cold\/x<\/Key><Code>AccessDenied/);
    assert.match(r, /<Deleted><Key>tmp\/y<\/Key>/);
    assert.deepEqual((await t.s3("GET", "/b/cold/x")).body, Buffer.from("v1")); // 冷数据还在
    assert.equal((await t.s3("HEAD", "/b/tmp/y")).status, 404);
  } finally { await t.close(); }
});

test("最终一致窗口：WPS 暂时列不出新文件，HEAD/列举仍可见，强制重拉目录也不丢", async () => {
  const t = await setup({ lagNew: true });
  try {
    assert.equal((await t.s3("PUT", "/b/d/new.txt", { body: "n" })).status, 200);
    assert.equal((await t.s3("HEAD", "/b/d/new.txt")).status, 200);
    const d = await t.dirs.resolve("drive-1", ["d"]);
    await t.dirs.map("drive-1", d.id, { refresh: true }); // 模拟 TTL 过期后的重拉
    assert.deepEqual(keysOf((await t.s3("GET", "/b?list-type=2")).body), ["d/new.txt"]);
  } finally { await t.close(); }
});

test("S3 与 REST 共用目录缓存：REST 写入的对象 S3 立即可见", async () => {
  const t = await setup({ lagNew: true });
  try {
    assert.equal((await t.rest("POST", "/repo/?create=true")).status, 200);
    const blob = Buffer.from("pack-bytes");
    const id = sha256(blob);
    assert.equal((await t.rest("POST", `/repo/data/${id}`, blob)).status, 200);
    const head = await t.s3("HEAD", `/b/repo/data/${id.slice(0, 2)}/${id}`);
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers["content-length"]), blob.length);
  } finally { await t.close(); }
});

test("WPS 忙且重试用尽：S3 回 503 SlowDown（客户端会退避重试），不是 500", async () => {
  const t = await setup();
  try {
    assert.equal((await t.s3("PUT", "/b/busy.txt", { body: "x" })).status, 200);
    t.fake.wps.deleteFile = async () => { throw Object.assign(new Error("WPS POST delete: 403 正在进行文件操作 (403008006)"), { code: 403008006 }); };
    const r = await t.s3("DELETE", "/b/busy.txt");
    assert.equal(r.status, 503);
    assert.match(String(r.body), /SlowDown/);
  } finally { await t.close(); }
});

test("DELETE 不存在的 key → 204（S3 语义；客户端超时重试时第一次其实已删掉）", async () => {
  const t = await setup();
  try {
    assert.equal((await t.s3("DELETE", "/b/never/existed.txt")).status, 204);
  } finally { await t.close(); }
});

test("连续删除同目录的文件：响应不等清理；空目录在后台只清理一次", async () => {
  const t = await setup();
  try {
    for (const k of ["p/x/f1", "p/x/f2", "p/x/f3", "p/keep"]) assert.equal((await t.s3("PUT", `/b/${k}`, { body: k })).status, 200);
    let batchDeletes = 0;
    const post = t.fake.wps.post;
    t.fake.wps.post = async (...a) => { batchDeletes++; return post(...a); };
    for (const k of ["p/x/f1", "p/x/f2", "p/x/f3"]) assert.equal((await t.s3("DELETE", `/b/${k}`)).status, 204);
    assert.equal(batchDeletes, 0, "清理不该阻塞在 DELETE 响应里");
    await new Promise((r) => setTimeout(r, 2500)); // 去抖 + 任务轮询
    assert.equal(batchDeletes, 1, "同一目录只该清理一次");
    const keys = keysOf((await t.s3("GET", "/b?list-type=2")).body);
    assert.deepEqual(keys, ["p/keep"]);
    const p = await t.dirs.resolve("drive-1", ["p"]);
    assert.equal((await t.fake.allChildren(p.id)).some((n) => n.name === "x"), false, "空目录 p/x 没被清理");
  } finally { await t.close(); }
});

test("batch_delete 任务以未知终态结束：立即报错并带上状态，不轮询到超时", async () => {
  const t = await setup();
  try {
    assert.equal((await t.s3("PUT", "/b/dir/", { body: "" })).status, 200); // 建目录
    t.fake.wps.taskMeta = async () => ({ status: "cancelled", failed: 0 });
    const t0 = Date.now();
    const r = await t.s3("DELETE", "/b/dir/");
    assert.equal(r.status, 500);
    assert.match(String(r.body), /status=cancelled/);
    assert.ok(Date.now() - t0 < 5000, "应当在第一次轮询后就结束");
  } finally { await t.close(); }
});

test("空目录清理按 bucket 串行：多个兄弟目录同时变空时，删除任务不并发", async () => {
  const t = await setup();
  try {
    const keys = ["q/a/f", "q/b/f", "q/c/f", "q/d/f"];
    for (const k of keys) assert.equal((await t.s3("PUT", `/b/${k}`, { body: k })).status, 200);
    let running = 0, maxRunning = 0;
    const post = t.fake.wps.post, meta = t.fake.wps.taskMeta;
    t.fake.wps.post = async (...a) => { running++; maxRunning = Math.max(maxRunning, running); return post(...a); };
    t.fake.wps.taskMeta = async () => { running--; return meta(); };
    await Promise.all(keys.map((k) => t.s3("DELETE", `/b/${k}`)));
    await new Promise((r) => setTimeout(r, 6000));
    assert.equal(maxRunning, 1, "清理任务出现了并发");
    assert.equal((await t.fake.allChildren("0")).some((n) => n.name === "q"), false, "q/ 应被逐级清理掉");
  } finally { await t.close(); }
});

test("清理任务失败（WPS 目录锁）：退避重试，最终清理掉", async () => {
  const t = await setup();
  try {
    assert.equal((await t.s3("PUT", "/b/r/x/f", { body: "f" })).status, 200);
    let fails = 1;
    const meta = t.fake.wps.taskMeta;
    t.fake.wps.taskMeta = async () => (fails-- > 0 ? { status: "failed", failed: 0 } : meta());
    assert.equal((await t.s3("DELETE", "/b/r/x/f")).status, 204);
    await new Promise((r) => setTimeout(r, 6000)); // 去抖 1s + 失败 + 重试去抖 2s + 任务
    assert.equal((await t.fake.allChildren("0")).some((n) => n.name === "r"), false, "重试后 r/ 应被清理");
  } finally { await t.close(); }
});
