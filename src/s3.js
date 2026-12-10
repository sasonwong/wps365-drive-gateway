// S3 协议层：路由 + XML 响应
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import { verifySigV4, sigV4Error } from "./sigv4.js";
import { makeAppendOnly } from "./append-only.js";
import { DirCache, ROOT } from "./dircache.js";
import { createGate } from "./gate.js";
import { spool, rmQuiet } from "./spool.js";
import { createChunkDecoder, isStreamingPayload } from "./awschunked.js";
import { proxyDownload } from "./download.js";
import { BUSY, THROTTLED } from "./wps.js";

const NS = "http://s3.amazonaws.com/doc/2006-03-01/";
const MAX_SMALL_BODY = 16 * 1024 * 1024; // 非 PUT 请求体（DeleteObjects / Complete 的 XML）进内存，设上限
const MPU_TTL_MS = 24 * 3600_000;        // 未完成的分块上传会话保留时长，过期连同临时文件清掉
const HEX64 = /^[0-9a-f]{64}$/;
const PRUNE_DEBOUNCE_MS = 1000;            // 删除后等这么久再清理空目录：让同一批兄弟文件先删完
const PRUNE_RETRIES = 3;                   // 清理任务失败后的重试次数（间隔按 2 倍递增）
const TASK_IN_PROGRESS = new Set(["running", "pending", "queued", "waiting", "processing", "", undefined]);

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function xmlUnescape(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
function errXml(code, msg) {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(msg)}</Message></Error>`;
}
const sendErr = (res, status, code, msg) => res.status(status).type("xml").send(errXml(code, msg));
const httpError = (status, s3Code, msg) => Object.assign(new Error(msg), { status, s3Code });

const splitKey = (key) => key.split("/").filter(Boolean);
const httpDate = (sec) => new Date((sec || 0) * 1000).toUTCString();
const isoDate = (sec) => new Date((sec || 0) * 1000).toISOString();
const b64 = (hex) => Buffer.from(hex, "hex").toString("base64");

// ETag 在列举 / HEAD / GET / PUT 响应里必须一致：统一取 WPS 节点上的 hash，没有就退回文件 id。
// 不自己算 md5：32 位 hex 的 ETag 会被 rclone 当成 MD5 去比对本地文件。
export const etagOf = (node) => node?.hash?.sum || node?.id || "";

// 上传/复制提交后的节点：WPS 返回什么用什么，缺的字段用本地已知值补上
function nodeFrom(commit, name, size, fallbackId) {
  return {
    ...(commit ?? {}),
    id: commit?.id ?? fallbackId,
    name: commit?.name ?? name,
    type: "file",
    size: commit?.size ?? size,
    mtime: commit?.mtime ?? Math.floor(Date.now() / 1000),
  };
}

// 请求头 / aws-chunked trailer 里的校验值与实际内容比对；返回不匹配的算法名
function checksumMismatch(headers, trailers = {}, body) {
  const get = (n) => headers[n] ?? trailers[n];
  const crc = get("x-amz-checksum-crc32");
  if (crc && body.crc32 && crc !== body.crc32) return "CRC32";
  const sha = get("x-amz-checksum-sha256");
  if (sha && sha !== b64(body.sha256)) return "SHA256";
  const md5 = headers["content-md5"];
  if (md5 && md5 !== b64(body.md5)) return "Content-MD5";
  return null;
}

// 续页游标：只记「上一条返回的 key」，下次重新遍历跳过 <= 它的条目。
// 不能序列化待遍历的栈：data/ 下有 256 个分片目录，序列化后受 URL 长度限制只能截断，截断就是漏目录。
const encodeToken = (k) => Buffer.from(JSON.stringify({ k })).toString("base64url");
function decodeToken(t, fallbackRaw) {
  try { return JSON.parse(Buffer.from(t, "base64url").toString()).k ?? ""; } catch { return fallbackRaw ? t : ""; }
}

export function createS3App({
  wps, buckets, creds, readOnly = false, appendOnlyPaths = [], pruneEmptyDirs = true,
  cacheTtlMs = 30_000, listConcurrency = 16, uploadConcurrency = 2,
  dirs = new DirCache(wps, { ttlMs: cacheTtlMs, concurrency: listConcurrency }),
  writeGate = createGate(uploadConcurrency),
}) {
  const isAppendOnly = makeAppendOnly(appendOnlyPaths);
  const app = express();
  app.disable("x-powered-by");

  // ── 请求预处理：SigV4 验证 + 收 body ───────────────────────────
  // 声明了 x-amz-content-sha256 的请求先验签名再读 body：未认证的请求不该让网关收下请求体。
  // PUT 的 body 流式落临时文件（顺手算 sha256/md5/crc32），不进内存；其余请求的小 body 进内存。
  // 写请求先过写闸门：闸门卡在「收 body 之前」，限制同时在途的上传数（S3 与 REST 共用）。
  app.use(async (req, res, next) => {
    try {
      const declared = req.headers["x-amz-content-sha256"];
      if (declared && !verifySigV4(req, creds, { deferBodyCheck: true })) {
        return res.status(403).type("xml").send(sigV4Error().xml);
      }
      // 只读网关：写请求在收 body 之前就拒掉
      if (readOnly && ["PUT", "POST", "DELETE"].includes(req.method) && declared) {
        return sendErr(res, 403, "AccessDenied", "gateway is read-only");
      }
      if (req.method === "PUT" || req.method === "POST") {
        let held = false, done = false;
        const release = () => { done = true; if (held) { held = false; writeGate.release(); } };
        res.on("finish", release);
        res.on("close", release); // 客户端中断也要还名额
        await writeGate.acquire();
        held = true;
        if (done) return release();
      }
      if (req.method === "PUT") {
        const dec = isStreamingPayload(declared) ? createChunkDecoder() : null;
        const body = await spool(req, { transforms: dec ? [dec] : [], tag: "s3" });
        req.payload = body;
        res.on("close", () => { if (!body.kept) rmQuiet(body.file); });
        if (dec) {
          const want = req.headers["x-amz-decoded-content-length"];
          if (want !== undefined && Number(want) !== body.size) {
            return sendErr(res, 400, "IncompleteBody", `decoded length ${body.size} != ${want}`);
          }
        } else if (declared && HEX64.test(declared) && declared !== body.sha256) {
          return sendErr(res, 400, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
        }
        if (!declared && !verifySigV4(req, creds, { bodySha256: body.sha256 })) {
          return res.status(403).type("xml").send(sigV4Error().xml);
        }
        const bad = checksumMismatch(req.headers, dec?.trailers, body);
        if (bad) return sendErr(res, 400, "BadDigest", `${bad} checksum does not match the uploaded content`);
        return next();
      }
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_SMALL_BODY) return sendErr(res, 413, "EntityTooLarge", "request body too large");
        chunks.push(c);
      }
      req.rawBody = Buffer.concat(chunks);
      if (!verifySigV4(req, creds)) return res.status(403).type("xml").send(sigV4Error().xml);
      next();
    } catch (e) {
      next(e);
    }
  });

  const bucket = (name) => buckets.find((b) => b.name === name);
  const noBucket = (res) => sendErr(res, 404, "NoSuchBucket", "The specified bucket does not exist");
  const noKey = (res) => sendErr(res, 404, "NoSuchKey", "The specified key does not exist.");
  const denied = (res, msg) => sendErr(res, 403, "AccessDenied", msg);

  // append-only 路径下只许新增：已存在的 key 不能覆盖（PUT 默认 overwrite 语义会替换内容）。
  // 存在性强制向 WPS 重查，不信缓存——这是保护冷数据的最后一道闸。
  async function appendOnlyBlocks(b, key) {
    if (!isAppendOnly(b.name, key)) return false;
    return Boolean(await dirs.resolve(b.driveId, splitKey(key), { refreshOnMiss: true }));
  }

  // ── ListBuckets: GET / ────────────────────────────────────────
  app.get("/", (req, res) => {
    res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult xmlns="${NS}">
  <Owner><ID>wps365</ID></Owner>
  <Buckets>${buckets.map((b) => `<Bucket><Name>${xmlEscape(b.name)}</Name></Bucket>`).join("")}</Buckets>
</ListAllMyBucketsResult>`);
  });

  // ── HeadBucket: HEAD /{bucket}（rclone/aws cli 检查 bucket 存在性）──
  app.head("/:bucket", (req, res) => {
    if (!bucket(req.params.bucket)) return noBucket(res);
    res.status(200).end();
  });

  // ── ListObjects V1/V2 / ListMultipartUploads / GetBucketLocation: GET /{bucket} ──
  app.get("/:bucket", async (req, res, next) => {
    try {
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      if (req.query.uploads !== undefined) return listUploads(req, res, b);
      // GetBucketLocation：bucket 是固定映射，无真实区域，回 us-east-1
      if (req.query.location !== undefined) {
        return res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<LocationConstraint xmlns="${NS}">us-east-1</LocationConstraint>`);
      }
      const isV2 = req.query["list-type"] === "2";
      const prefix = req.query.prefix ?? "";
      const delimiter = req.query.delimiter;
      // V2 用 continuation-token（其次 start-after）；V1 用 marker（可能是网关发的 NextMarker，也可能是裸 key）
      const contToken = isV2 ? (req.query["continuation-token"] ?? "") : "";
      const marker = isV2 ? "" : (req.query.marker ?? "");
      const lastKey = isV2
        ? (contToken ? decodeToken(contToken, false) : (req.query["start-after"] ?? ""))
        : (marker ? decodeToken(marker, true) : "");
      const maxKeys = Math.min(parseInt(req.query["max-keys"] ?? "1000", 10) || 1000, 5000);

      const { items, nextToken } = await listTree(b.driveId, prefix, delimiter, maxKeys, lastKey);

      const contents = items.filter((f) => !f.isCommonPrefix).map((f) => `<Contents>
  <Key>${xmlEscape(f.key)}</Key>
  <Size>${f.size ?? 0}</Size>
  <LastModified>${isoDate(f.mtime)}</LastModified>
  <ETag>"${xmlEscape(f.etag)}"</ETag>
  <StorageClass>STANDARD</StorageClass>
</Contents>`).join("");
      const commonPrefixes = items.filter((f) => f.isCommonPrefix)
        .map((f) => `<CommonPrefixes><Prefix>${xmlEscape(f.key)}</Prefix></CommonPrefixes>`).join("");

      // V1/V2 分页字段：V2 用 ContinuationToken/NextContinuationToken + KeyCount；
      // V1（s3cmd 等）用 Marker/NextMarker——NextMarker 复用内部 token，客户端原样传回即可续页
      const pagination = isV2
        ? `${contToken ? `<ContinuationToken>${xmlEscape(contToken)}</ContinuationToken>` : ""}
  ${req.query["start-after"] ? `<StartAfter>${xmlEscape(req.query["start-after"])}</StartAfter>` : ""}
  <KeyCount>${items.length}</KeyCount>
  ${nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : ""}`
        : `<Marker>${xmlEscape(marker)}</Marker>
  ${nextToken ? `<NextMarker>${xmlEscape(nextToken)}</NextMarker>` : ""}`;
      res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="${NS}">
  <Name>${xmlEscape(b.name)}</Name>
  <Prefix>${xmlEscape(prefix)}</Prefix>
  ${pagination}
  ${delimiter ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : ""}
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${nextToken ? "true" : "false"}</IsTruncated>
  ${contents}${commonPrefixes}
</ListBucketResult>`);
    } catch (e) { next(e); }
  });

  // ── GetObject / HeadObject: GET|HEAD /{bucket}/{key} ──────────
  // 元数据直接取目录缓存里的节点（size / mtime / hash），不再每次 HEAD 都调 /meta
  const handleGet = async (req, res, next) => {
    try {
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      const key = req.params[0];
      const file = await dirs.resolve(b.driveId, splitKey(key));
      if (!file) return noKey(res);
      // rclone 判定：HEAD 无尾斜杠 200=文件 / 404=目录（NewFs）；
      // HEAD 带尾斜杠（directory marker，MinIO 兼容）= 200 + application/directory（Update 验证）
      if (file.type === "folder") {
        if (!key.endsWith("/")) return noKey(res);
        res.set({ "Content-Type": "application/directory", "Content-Length": 0, ETag: `"${file.id}"` });
        return res.status(200).end();
      }
      const meta = { ETag: `"${etagOf(file)}"`, "Last-Modified": httpDate(file.mtime) };
      if (req.method === "HEAD") {
        res.set({ ...meta, "Content-Length": file.size ?? 0, "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes" });
        return res.end();
      }
      const r = await proxyDownload(wps, req, res, b.driveId, file.id, meta);
      if (!r.ok) sendErr(res, 502, "InternalError", `download failed: ${r.status}`);
    } catch (e) { next(e); }
  };

  // ── Multipart upload 会话：分块落临时文件，Complete 时按 WPS 的块大小重新切块上传 ──
  const mpu = new Map(); // uploadId → { b, key, parts: Map<n, {file,size,etag}>, created }
  const dropSession = (id) => {
    const up = mpu.get(id);
    if (!up) return;
    mpu.delete(id);
    for (const p of up.parts.values()) rmQuiet(p.file);
  };
  // 客户端放弃的上传（没发 Abort）不能永远占着磁盘
  setInterval(() => {
    for (const [id, up] of mpu) if (Date.now() - up.created > MPU_TTL_MS) dropSession(id);
  }, 10 * 60_000).unref();

  function listUploads(req, res, b) {
    const prefix = req.query.prefix ?? "";
    const ups = [...mpu.entries()].filter(([, u]) => u.b === b && u.key.startsWith(prefix))
      .sort(([, x], [, y]) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<ListMultipartUploadsResult xmlns="${NS}">
  <Bucket>${xmlEscape(b.name)}</Bucket>
  <KeyMarker>${xmlEscape(req.query["key-marker"] ?? "")}</KeyMarker>
  <UploadIdMarker>${xmlEscape(req.query["upload-id-marker"] ?? "")}</UploadIdMarker>
  <Prefix>${xmlEscape(prefix)}</Prefix>
  <MaxUploads>${Math.min(parseInt(req.query["max-uploads"] ?? "1000", 10) || 1000, 1000)}</MaxUploads>
  <IsTruncated>false</IsTruncated>
  ${ups.map(([id, u]) => `<Upload><Key>${xmlEscape(u.key)}</Key><UploadId>${id}</UploadId><Initiated>${new Date(u.created).toISOString()}</Initiated><StorageClass>STANDARD</StorageClass></Upload>`).join("")}
</ListMultipartUploadsResult>`);
  }

  const sessionFor = (req, b) => {
    const up = mpu.get(req.query.uploadId);
    return up && up.b === b && up.key === req.params[0] ? up : null;
  };

  // ListParts: GET /{bucket}/{key}?uploadId=...（rclone 断点续传 / aws s3api list-parts 调试）
  app.get("/:bucket/*", (req, res, next) => {
    if (req.query.uploadId === undefined) return next();
    const b = bucket(req.params.bucket);
    if (!b) return noBucket(res);
    const up = sessionFor(req, b);
    if (!up) return sendErr(res, 404, "NoSuchUpload", "The specified upload does not exist.");
    const parts = [...up.parts.entries()].sort(([x], [y]) => x - y)
      .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${p.etag}"</ETag><Size>${p.size}</Size></Part>`)
      .join("");
    res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<ListPartsResult xmlns="${NS}">
  <Bucket>${xmlEscape(b.name)}</Bucket>
  <Key>${xmlEscape(up.key)}</Key>
  <UploadId>${xmlEscape(req.query.uploadId)}</UploadId>
  <PartNumberMarker>0</PartNumberMarker>
  <NextPartNumberMarker>0</NextPartNumberMarker>
  <MaxParts>${Math.min(parseInt(req.query["max-parts"] ?? "1000", 10) || 1000, 1000)}</MaxParts>
  <IsTruncated>false</IsTruncated>
  ${parts}
</ListPartsResult>`);
  });
  app.get("/:bucket/*", handleGet);
  app.head("/:bucket/*", handleGet);

  // CreateMultipartUpload: POST /{bucket}/{key}?uploads
  // CompleteMultipartUpload: POST /{bucket}/{key}?uploadId=...
  app.post("/:bucket/*", async (req, res, next) => {
    try {
      if (readOnly) return denied(res, "gateway is read-only");
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      const key = req.params[0];
      if (await appendOnlyBlocks(b, key)) return denied(res, "append-only: overwriting an existing key is not allowed");
      if (req.query.uploads !== undefined) {
        const uploadId = crypto.randomUUID();
        mpu.set(uploadId, { b, key, parts: new Map(), created: Date.now() });
        return res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="${NS}">
  <Bucket>${xmlEscape(b.name)}</Bucket>
  <Key>${xmlEscape(key)}</Key>
  <UploadId>${uploadId}</UploadId>
</InitiateMultipartUploadResult>`);
      }
      if (req.query.uploadId) return await completeUpload(req, res, b);
      next();
    } catch (e) { next(e); }
  });

  async function completeUpload(req, res, b) {
    const up = sessionFor(req, b);
    if (!up) return sendErr(res, 404, "NoSuchUpload", "The specified upload does not exist.");
    // 按 Complete 请求里列出的分块、按编号顺序拼接。客户端是并发传分块的，
    // 到达顺序 ≠ 编号顺序；按到达顺序拼会得到一个损坏的文件。
    const listed = [...req.rawBody.toString().matchAll(/<Part>([\s\S]*?)<\/Part>/g)]
      .map((m) => Number(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1])?.[1]));
    const order = listed.length ? listed : [...up.parts.keys()].sort((x, y) => x - y);
    if (order.length === 0) return sendErr(res, 400, "MalformedXML", "no parts");
    for (let i = 0; i < order.length; i++) {
      if (!up.parts.has(order[i])) return sendErr(res, 400, "InvalidPart", `part ${order[i]} was not uploaded`);
      if (i > 0 && order[i] <= order[i - 1]) return sendErr(res, 400, "InvalidPartOrder", "parts must be in ascending order");
    }
    const parts = splitKey(up.key);
    const name = parts.pop();
    const parent = await dirs.ensureDir(b.driveId, parts);
    const files = order.map((n) => up.parts.get(n).file);
    const whole = await spool(Readable.from((async function* () {
      for (const f of files) yield* fs.createReadStream(f);
    })()), { tag: "s3-mpu" });
    try {
      const task = await wps.multipartCreate(b.driveId, parent.id, name, whole.size, whole.sha256);
      // 按 WPS 下发的固定块大小重新切块上传（S3 客户端的块大小不受控），一次只读一块进内存
      const fh = await fs.promises.open(whole.file);
      try {
        for (let i = 0; i < task.part_count; i++) {
          const off = i * task.part_size;
          const buf = Buffer.alloc(Math.min(task.part_size, whole.size - off));
          await fh.read(buf, 0, buf.length, off);
          await wps.multipartPutPart(task.upload_addr, i + 1, buf);
        }
      } finally { await fh.close(); }
      const commit = await wps.multipartCommit(task.upload_id);
      const node = nodeFrom(commit, name, whole.size, task.upload_id);
      await dirs.put(b.driveId, parent.id, node);
      dropSession(req.query.uploadId);
      res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<CompleteMultipartUploadResult xmlns="${NS}">
  <Location>${xmlEscape(b.name)}</Location>
  <Bucket>${xmlEscape(b.name)}</Bucket>
  <Key>${xmlEscape(up.key)}</Key>
  <ETag>"${xmlEscape(etagOf(node))}"</ETag>
</CompleteMultipartUploadResult>`);
    } finally {
      rmQuiet(whole.file);
    }
  }

  // ── PutBucket: PUT /{bucket}（rclone copyto 等会尝试创建；固定映射视为已存在）──
  app.put("/:bucket", (req, res) => {
    if (!bucket(req.params.bucket)) return denied(res, "bucket creation not supported");
    res.status(200).end();
  });

  // ── DeleteObjects: POST /{bucket}?delete（批量删除，映射 batch_delete）──
  app.post("/:bucket", async (req, res, next) => {
    try {
      if (readOnly) return denied(res, "gateway is read-only");
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      if (req.query.delete === undefined) return next();
      const xml = req.rawBody.toString();
      const keys = [...xml.matchAll(/<Object>([\s\S]*?)<\/Object>/g)]
        .map((m) => /<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1])
        .filter((k) => k !== undefined)
        .map(xmlUnescape);
      const quiet = /<Quiet>\s*true\s*<\/Quiet>/.test(xml);
      if (keys.length === 0) return sendErr(res, 400, "MalformedXML", "no keys");

      const deleted = [], errors = [];
      const errEntry = (key, code, msg) => errors.push(`  <Error><Key>${xmlEscape(key)}</Key><Code>${code}</Code><Message>${xmlEscape(msg)}</Message></Error>`);
      const batch = []; // { key, file, parent }
      for (const key of keys) {
        // append-only 必须逐个 key 判断：批量删除是 `aws s3 rm --recursive` 的实际路径
        if (isAppendOnly(b.name, key)) { errEntry(key, "AccessDenied", "append-only: delete is not allowed"); continue; }
        const parts = splitKey(key);
        const parent = await dirs.resolve(b.driveId, parts.slice(0, -1));
        const file = parent && parts.length ? await dirs.child(b.driveId, parent.id, parts.at(-1)) : null;
        // 不存在的 key 按 S3 语义视为删除成功（删除幂等）
        if (!file) deleted.push(key);
        else batch.push({ key, file, parent });
      }
      // 一次 batch_delete 全删（文件夹也支持）；分 200 一批
      const done = [];
      for (let i = 0; i < batch.length; i += 200) {
        const chunk = batch.slice(i, i + 200);
        try {
          await batchDelete(b.driveId, chunk.map((c) => c.file.id));
          for (const c of chunk) {
            dirs.remove(b.driveId, c.parent.id, c.file.name);
            deleted.push(c.key);
            done.push(c);
          }
        } catch (e) {
          for (const c of chunk) errEntry(c.key, "InternalError", e.message);
        }
      }
      if (pruneEmptyDirs) for (const c of done) schedulePrune(b, splitKey(c.key).slice(0, -1));
      const out = quiet ? [] : deleted.map((k) => `  <Deleted><Key>${xmlEscape(k)}</Key></Deleted>`);
      res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<DeleteResult xmlns="${NS}">\n${out.join("\n")}${errors.join("\n")}\n</DeleteResult>`);
    } catch (e) { next(e); }
  });

  // ── PutObject / CopyObject / UploadPart: PUT /{bucket}/{key} ──
  app.put("/:bucket/*", async (req, res, next) => {
    try {
      if (readOnly) return denied(res, "gateway is read-only");
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      const key = req.params[0];
      const parts = splitKey(key);
      const body = req.payload;

      // UploadPart：分块文件交给会话保管（Complete 时统一上传）
      if (req.query.uploadId && req.query.partNumber) {
        const up = sessionFor(req, b);
        if (!up) return sendErr(res, 404, "NoSuchUpload", "The specified upload does not exist.");
        const n = parseInt(req.query.partNumber, 10);
        if (!(n >= 1 && n <= 10000)) return sendErr(res, 400, "InvalidArgument", "partNumber must be 1..10000");
        rmQuiet(up.parts.get(n)?.file); // 同一编号重传：替换旧分块
        body.kept = true;
        up.parts.set(n, { file: body.file, size: body.size, etag: body.md5 });
        return res.status(200).set("ETag", `"${body.md5}"`).end();
      }

      if (await appendOnlyBlocks(b, key)) return denied(res, "append-only: overwriting an existing key is not allowed");

      // CopyObject: x-amz-copy-source=/srcbucket/srckey[?versionId=...]
      if (req.headers["x-amz-copy-source"]) {
        const src = decodeURIComponent(req.headers["x-amz-copy-source"].split("?")[0]).replace(/^\//, "");
        const slash = src.indexOf("/");
        const sb = bucket(src.slice(0, slash));
        if (slash < 0 || !sb) return sendErr(res, 404, "NoSuchBucket", "source bucket not found");
        const srcFile = await dirs.resolve(sb.driveId, splitKey(src.slice(slash + 1)));
        if (!srcFile || srcFile.type === "folder") return sendErr(res, 404, "NoSuchKey", "The specified source key does not exist.");
        const name = parts.pop();
        const parent = await dirs.ensureDir(b.driveId, parts);
        const dstFileId = await wps.copyFile(sb.driveId, srcFile.id, b.driveId, parent.id);
        if (dstFileId && name !== srcFile.name) await wps.renameFile(b.driveId, dstFileId, name);
        dirs.invalidate(b.driveId, parent.id);
        if (dstFileId) await dirs.put(b.driveId, parent.id, nodeFrom({ ...srcFile, id: dstFileId, name, mtime: undefined }, name, srcFile.size));
        // S3 规范要求 CopyObjectResult XML 响应体（rclone 等客户端会反序列化）
        return res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<CopyObjectResult xmlns="${NS}"><ETag>"${xmlEscape(etagOf(srcFile))}"</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyObjectResult>`);
      }

      // S3 directory marker：PUT 尾斜杠 key = 创建文件夹（rclone directory_markers / MinIO 语义），幂等
      if (key.endsWith("/")) {
        if (parts.length === 0) return sendErr(res, 400, "InvalidArgument", "empty key");
        const node = await dirs.ensureDir(b.driveId, parts);
        return res.status(200).set("ETag", `"${node.id}"`).end();
      }

      // 普通 PUT（整块上传，body 已落盘）
      const name = parts.pop();
      if (!name) return sendErr(res, 400, "InvalidArgument", "empty key");
      if (name.startsWith(".")) {
        return sendErr(res, 400, "InvalidArgument", `WPS 云盘不支持点号开头的文件名: ${name}`);
      }
      const parent = await dirs.ensureDir(b.driveId, parts);
      const { upload_id, store_request } = await wps.requestUploadHashed(b.driveId, parent.id, name, body.size, body.sha256);
      await wps.uploadStoreHashed(store_request, body.file, body.size, body.sha256);
      const commit = await wps.commitUpload(b.driveId, parent.id, upload_id);
      // 登记进目录缓存：WPS children 有最终一致延迟，紧接着的 HEAD / 列举要立即看得到
      const node = nodeFrom(commit, name, body.size, upload_id);
      await dirs.put(b.driveId, parent.id, node);
      res.status(200).set("ETag", `"${etagOf(node)}"`).end();
    } catch (e) { next(e); }
  });

  // ── DeleteObject / AbortMultipartUpload: DELETE /{bucket}/{key} ──
  app.delete("/:bucket/*", async (req, res, next) => {
    try {
      if (readOnly) return denied(res, "gateway is read-only");
      const b = bucket(req.params.bucket);
      if (!b) return noBucket(res);
      if (req.query.uploadId) { // Abort
        if (!sessionFor(req, b)) return sendErr(res, 404, "NoSuchUpload", "The specified upload does not exist.");
        dropSession(req.query.uploadId);
        return res.status(204).end();
      }
      if (isAppendOnly(b.name, req.params[0])) return denied(res, "append-only: delete is not allowed");
      const parts = splitKey(req.params[0]);
      const parent = await dirs.resolve(b.driveId, parts.slice(0, -1));
      const file = parent && parts.length ? await dirs.child(b.driveId, parent.id, parts.at(-1)) : null;
      // 不存在按 S3 语义回 204（删除幂等）：客户端超时重试时，第一次其实已经删掉了
      if (!file) return res.status(204).end();
      if (file.type === "folder") {
        await batchDelete(b.driveId, [file.id]); // delete_file 不支持文件夹，文件夹必须走 batch_delete（异步）
        dirs.invalidate(b.driveId, file.id);
      } else {
        await wps.deleteFile(b.driveId, file.id);
      }
      dirs.remove(b.driveId, parent.id, file.name);
      res.status(204).end();
      if (pruneEmptyDirs) schedulePrune(b, parts.slice(0, -1));
    } catch (e) { next(e); }
  });

  // ── 错误处理 ──────────────────────────────────────────────────
  app.use((err, req, res, _next) => {
    // WPS 限流 / 忙（网关内部重试后仍失败）→ 503 SlowDown：S3 客户端会退避重试，而不是当成硬错误
    if (err.code === BUSY || err.code === THROTTLED) { err.status = 503; err.s3Code = "SlowDown"; }
    const status = err.status ?? 500;
    if (status >= 500) console.error("[s3]", err.message);
    if (res.headersSent) return res.destroy();
    sendErr(res, status, err.s3Code ?? (status >= 500 ? "InternalError" : "InvalidRequest"), err.message);
  });

  // ── 工具 ──────────────────────────────────────────────────────
  // batch_delete 是异步任务：轮询到结束为止；失败或超时抛错（调用方据此决定是否报删除成功）。
  // 实测状态先是 running、完成后 success；文档没列出全部取值，所以「不在进行中」就算结束，
  // 结束但不是 success 一律按失败处理并带上实际状态——否则遇到没见过的终态会一直轮询到超时。
  async function batchDelete(driveId, fileIds) {
    const t = await wps.post(`/v7/drives/${driveId}/files/batch_delete`, { file_ids: fileIds });
    let last = "";
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 500 : 1000));
      const m = await wps.taskMeta(t.task_id);
      last = m.status;
      if (m.failed > 0) throw new Error(`batch delete task failed (status=${m.status}, failed=${m.failed})`);
      if (m.status === "success") return;
      if (!TASK_IN_PROGRESS.has(m.status)) throw new Error(`batch delete task ended with status=${m.status}`);
    }
    throw new Error(`batch delete task timeout (last status=${last})`);
  }

  // 空目录清理放到后台：DELETE 不必等 WPS 的异步任务（曾因此让客户端超时重试）。
  //   - 按目录去抖：一批兄弟文件连续删除只清理一次
  //   - 同一 bucket 的清理串行执行：实测 WPS 对同一棵树上并发的目录删除任务会以 status=failed 结束
  //   - 失败（与用户的删除撞上目录锁）退避后重试几次
  const pruneState = new Map(); // bucket/path → { again }
  const pruneChain = new Map(); // bucket → 串行队列尾
  function schedulePrune(b, parts, attempt = 0) {
    if (parts.length === 0) return;
    const pk = `${b.name}/${parts.join("/")}`;
    const st = pruneState.get(pk);
    if (st) { st.again = true; return; }
    const s = { again: false };
    pruneState.set(pk, s);
    setTimeout(() => {
      const run = async () => {
        let ok = true;
        try {
          do { s.again = false; ok = await pruneEmptyFolders(b, parts); } while (ok && s.again);
        } finally {
          pruneState.delete(pk);
        }
        if (!ok && attempt < PRUNE_RETRIES) schedulePrune(b, parts, attempt + 1);
        else if (!ok) console.warn(`[s3] 清理空目录放弃（重试 ${PRUNE_RETRIES} 次仍失败）: ${pk}`);
      };
      const tail = (pruneChain.get(b.name) ?? Promise.resolve()).then(run).catch((e) => console.warn("[s3] 清理空目录出错:", e.message));
      pruneChain.set(b.name, tail);
      tail.finally(() => { if (pruneChain.get(b.name) === tail) pruneChain.delete(b.name); });
    }, PRUNE_DEBOUNCE_MS * 2 ** attempt).unref();
  }

  // 删除对象后清理变空的父目录（WPS 目录是真实实体，S3 语义下 purge/rm 会留空目录）。
  // 从最深层向上，有内容即停；下次 PUT 会自动重建目录。
  // 判断「空」用强制重拉 + 覆盖层：本进程刚上传、WPS 还没列出来的文件也算内容，不会误删。
  // 返回 false 表示删除任务失败、值得稍后重试。
  async function pruneEmptyFolders(b, parentParts) {
    for (let i = parentParts.length; i > 0; i--) {
      const gp = await dirs.resolve(b.driveId, parentParts.slice(0, i - 1));
      const dir = gp && await dirs.child(b.driveId, gp.id, parentParts[i - 1]);
      if (!dir || dir.type !== "folder") return true;
      if ((await dirs.map(b.driveId, dir.id, { refresh: true })).size > 0) return true;
      try {
        await batchDelete(b.driveId, [dir.id]);
      } catch (e) {
        console.warn(`[s3] 清理空目录失败（稍后重试）: ${e.message}`);
        return false;
      }
      dirs.remove(b.driveId, gp.id, dir.name);
      dirs.invalidate(b.driveId, dir.id);
    }
    return true;
  }

  // 列举：迭代式 DFS，按 S3 key 的字典序输出 + 按 key 续页。
  // 每个目录的条目按 sortKey 排序（目录按 "name/"），子目录在它的排序位置上就地展开，
  // 所以输出顺序就是 key 的字典序——续页「跳过 <= lastKey」才不会漏条目。
  async function listTree(driveId, prefix, delimiter, maxKeys, lastKey) {
    const items = [];
    const slash = prefix.lastIndexOf("/");
    const startDirKey = slash >= 0 ? prefix.slice(0, slash + 1) : "";
    const base = startDirKey ? await dirs.resolve(driveId, splitKey(startDirKey)) : ROOT;
    if (!base || base.type !== "folder") return { items, nextToken: "" };

    const relevant = (dk) => dk.startsWith(prefix) || prefix.startsWith(dk);
    // 子树里的 key 都以 dk 开头：lastKey 比 dk 大又不以它开头，说明整棵子树都已返回过
    const subtreeDone = (dk) => lastKey > dk && !lastKey.startsWith(dk);
    const frame = async (dirKey, id) => {
      const arr = await dirs.sorted(driveId, id);
      // 预取同层的子目录：并发拉取（受 listConcurrency 限制），展开时直接命中缓存
      if (!delimiter) {
        for (const f of arr) {
          const dk = dirKey + f.name + "/";
          if (f.type === "folder" && relevant(dk) && !subtreeDone(dk)) dirs.entry(driveId, f.id).catch(() => {});
        }
      }
      return { dirKey, arr, i: 0 };
    };

    const stack = [await frame(startDirKey, base.id)];
    let more = false;
    while (stack.length > 0 && !more) {
      const top = stack.at(-1);
      if (top.i >= top.arr.length) { stack.pop(); continue; }
      const f = top.arr[top.i++];
      if (f.type === "folder") {
        const dk = top.dirKey + f.name + "/";
        if (delimiter) {
          if (!dk.startsWith(prefix) || dk <= lastKey) continue;
          if (items.length >= maxKeys) { more = true; break; }
          items.push({ key: dk, isCommonPrefix: true });
          lastKey = dk;
        } else if (relevant(dk) && !subtreeDone(dk)) {
          stack.push(await frame(dk, f.id));
        }
        continue;
      }
      const key = top.dirKey + f.name;
      if (key <= lastKey || !key.startsWith(prefix)) continue;
      if (items.length >= maxKeys) { more = true; break; }
      items.push({ key, size: f.size, mtime: f.mtime, etag: etagOf(f), isCommonPrefix: false });
      lastKey = key;
    }
    return { items, nextToken: more ? encodeToken(lastKey) : "" };
  }

  return app;
}
