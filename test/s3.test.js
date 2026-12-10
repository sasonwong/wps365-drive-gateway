// S3 协议层单测：V1/V2 列表分页（token + 普通 key marker）、GetBucketLocation、
// ListMultipartUploads、ListParts。纯本地（fake WPS + aws4 签名），无需真实凭证。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import aws4 from "aws4";
import { createS3App } from "../src/s3.js";

// fake WPS：root 下 20 个文件 f01..f20；children 返回倒序，验证分页不依赖顺序
const files = Array.from({ length: 20 }, (_, i) => ({
  id: `file-${i + 1}`, name: `f${String(i + 1).padStart(2, "0")}`, type: "file", size: i + 1, mtime: 1700000000 + i,
}));
const fakeWps = { accessToken: "test", children: async () => ({ items: [...files].reverse(), next_page_token: "" }) };

const app = createS3App({
  wps: fakeWps,
  buckets: [{ name: "personal", driveId: "drive-1" }],
  creds: [{ accessKey: "test", secretKey: "test-secret" }],
  readOnly: false, tokenFile: null, pruneEmptyDirs: false,
});
const server = app.listen(0);
after(() => new Promise((r) => server.close(r))); // 关掉 server，否则进程不退出

function call(method, path, { body, headers = {} } = {}) {
  const host = `127.0.0.1:${server.address().port}`;
  const signed = aws4.sign({
    method, path, host,
    headers: { host, ...headers }, body: body ?? "",
    service: "s3", region: "us-east-1",
  }, { accessKeyId: "test", secretAccessKey: "test-secret" });
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: server.address().port, method, path, headers: signed.headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    r.on("error", reject);
    r.end(body ?? "");
  });
}

const allKeys = Array.from({ length: 20 }, (_, i) => `f${String(i + 1).padStart(2, "0")}`).sort();
const keysIn = (body) => [...body.matchAll(/<Key>(f\d+)<\/Key>/g)].map((m) => m[1]).sort();

test("ListObjectsV1 分页：NextMarker token 回传续页", async () => {
  const keys = [];
  let marker = "";
  for (let i = 0; i < 10; i++) {
    const r = await call("GET", "/personal?list-type=1&max-keys=7" + (marker ? `&marker=${encodeURIComponent(marker)}` : ""));
    assert.equal(r.status, 200);
    assert.match(r.body, /<Marker>/);          // V1 有 Marker、无 KeyCount
    assert.doesNotMatch(r.body, /KeyCount/);
    keys.push(...keysIn(r.body));
    if (!/<IsTruncated>true/.test(r.body)) break;
    marker = r.body.match(/<NextMarker>([^<]+)<\/NextMarker>/)?.[1];
    assert.ok(marker);
  }
  assert.deepEqual(keys.sort(), allKeys);
});

test("ListObjectsV1 普通 key marker（客户端拿最后 key 续页）", async () => {
  const r = await call("GET", "/personal?list-type=1&max-keys=100&marker=f07");
  assert.deepEqual(keysIn(r.body), allKeys.slice(7)); // 跳过 f01..f07
});

test("ListObjectsV2 分页：ContinuationToken 回传续页 + KeyCount", async () => {
  const keys = [];
  let token = "";
  let sawKeyCount = false;
  for (let i = 0; i < 10; i++) {
    const r = await call("GET", "/personal?list-type=2&max-keys=7" + (token ? `&continuation-token=${encodeURIComponent(token)}` : ""));
    assert.equal(r.status, 200);
    if (i > 0) assert.match(r.body, /<ContinuationToken>/); // 后续页回显 token
    assert.match(r.body, /<KeyCount>\d+<\/KeyCount>/);
    sawKeyCount ||= true;
    keys.push(...keysIn(r.body));
    if (!/<IsTruncated>true/.test(r.body)) break;
    token = r.body.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
    assert.ok(token);
  }
  assert.equal(sawKeyCount, true);
  assert.deepEqual(keys.sort(), allKeys);
});

test("GetBucketLocation", async () => {
  const r = await call("GET", "/personal?location=");
  assert.equal(r.status, 200);
  assert.match(r.body, /<LocationConstraint[^>]*>us-east-1<\/LocationConstraint>/);
});

test("ListMultipartUploads 返回空列表", async () => {
  const r = await call("GET", "/personal?uploads");
  assert.equal(r.status, 200);
  assert.match(r.body, /<ListMultipartUploadsResult/);
  assert.match(r.body, /<IsTruncated>false<\/IsTruncated>/);
  assert.doesNotMatch(r.body, /<Upload>/);
});

test("ListParts 返回已上传分片；未知 uploadId → NoSuchUpload", async () => {
  let r = await call("POST", "/personal/big.bin?uploads");
  const uploadId = r.body.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
  assert.ok(uploadId);
  await call("PUT", `/personal/big.bin?partNumber=1&uploadId=${uploadId}`, { body: "hello" });
  await call("PUT", `/personal/big.bin?partNumber=2&uploadId=${uploadId}`, { body: "world" });
  r = await call("GET", `/personal/big.bin?uploadId=${uploadId}`);
  assert.equal(r.status, 200);
  assert.match(r.body, /<ListPartsResult/);
  assert.match(r.body, /<PartNumber>1<\/PartNumber>/);
  assert.match(r.body, /<PartNumber>2<\/PartNumber>/);
  assert.match(r.body, /<Size>5<\/Size>/);

  r = await call("GET", "/personal/big.bin?uploadId=ghost");
  assert.equal(r.status, 404);
  assert.match(r.body, /NoSuchUpload/);
});

// ── 回归：分页必须按名字续页，不能用下标 ────────────────────────
// 下面这套 fake WPS 支持真实分页（next_page_token）与运行时插入，用来复现两个 bug：
//   1) childrenMap 从不把 page_token 传给 children → 目录 >1 页时解析不到后半部分
//   2) listTree 用「本页数组下标」续页 → 目录内容变动时错位，重复/漏条目
function pagedApp(initial, pageSize = 2, driveId = "d1") {
  let items = [...initial].sort((a, b) => (a.name < b.name ? -1 : 1));
  const wps = {
    accessToken: "test",
    children: async (_drive, _parent, token) => {
      const start = token ? Number(token) : 0;
      return { items: items.slice(start, start + pageSize), next_page_token: start + pageSize < items.length ? String(start + pageSize) : "" };
    },
  };
  const app = createS3App({ wps, buckets: [{ name: "personal", driveId }], creds: [{ accessKey: "test", secretKey: "test-secret" }], pruneEmptyDirs: false });
  const srv = app.listen(0);
  const req = (path) => new Promise((resolve, reject) => {
    const host = `127.0.0.1:${srv.address().port}`;
    const signed = aws4.sign({ method: "GET", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    http.request({ host: "127.0.0.1", port: srv.address().port, method: "GET", path, headers: signed.headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString()));
    }).on("error", reject).end();
  });
  return {
    req,
    insert: (name) => { items = [...items, { id: `id-${name}`, name, type: "file", size: 1, mtime: 1700000000 }].sort((a, b) => (a.name < b.name ? -1 : 1)); },
    close: () => new Promise((r) => srv.close(r)),
    names: () => items.map((i) => i.name),
  };
}

const keysOf = (xml) => [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]).sort();

test("childrenMap 会翻完目录所有页（修复前只看第一页）", async () => {
  const names = ["g1", "g2", "g3", "g4", "g5"];
  const p = pagedApp(names.map((n, i) => ({ id: `id-${n}`, name: n, type: "file", size: i, mtime: 1700000000 })), 2, "d-g");
  try {
    const xml = await p.req("/personal?list-type=2&max-keys=100");
    assert.deepEqual(keysOf(xml), names);                       // 5 条都在
    // 直接解析最后一个文件（修复前 childrenMap 只有第一页，会 404）
    const head = await p.req("/personal/g5");
    assert.doesNotMatch(head, /NoSuchKey/);
  } finally { await p.close(); }
});

test("listTree 按名字续页：目录在翻页期间插入新条目也不会重复/漏掉原有条目", async () => {
  const original = ["h1", "h2", "h3", "h4", "h5"];
  const p = pagedApp(original.map((n) => ({ id: `id-${n}`, name: n, type: "file", size: 1, mtime: 1700000000 })), 2, "d-h");
  try {
    const seen = [];
    let token = "";
    for (let i = 0; i < 10; i++) {
      const xml = await p.req(`/personal?list-type=2&max-keys=2${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`);
      seen.push(...keysOf(xml));
      if (i === 0) p.insert("h0");        // 第一页之后插入一条排在最前的
      if (!/<IsTruncated>true/.test(xml)) break;
      token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
      assert.ok(token);
    }
    // 原有的 5 条一条不少、且没有重复（插入的 h0 排在游标之前，能与 S3 一样漏掉）
    assert.deepEqual([...new Set(seen)].sort(), original.filter((n) => seen.includes(n)).sort());
    for (const n of original) assert.ok(seen.includes(n), `漏了 ${n}`);
    assert.equal(seen.length, new Set(seen).size, "出现重复条目");
  } finally { await p.close(); }
});

test("listTree 静态目录：max-keys=1 逐页拉完，结果精确等于全集", async () => {
  const names = ["k1", "k2", "k3", "k4"];
  const p = pagedApp(names.map((n) => ({ id: `id-${n}`, name: n, type: "file", size: 1, mtime: 1700000000 })), 3, "d-k");
  try {
    const seen = [];
    let token = "";
    for (let i = 0; i < 10; i++) {
      const xml = await p.req(`/personal?list-type=2&max-keys=1${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`);
      seen.push(...keysOf(xml));
      if (!/<IsTruncated>true/.test(xml)) break;
      token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
    }
    assert.deepEqual(seen, names);   // 顺序 + 完整性
  } finally { await p.close(); }
});

test("下载中途上游断开：不产生未捕获的 promise 拒绝（网关曾因此整进程崩溃）", async () => {
  const file = { id: "f1", name: "a.bin", type: "file", size: 10, mtime: 1700000000 };
  const wps = {
    accessToken: "t",
    children: async () => ({ items: [file], next_page_token: "" }),
    meta: async () => ({ size: 10, mtime: 1700000000 }),
    downloadUrl: async () => "http://127.0.0.1:1/whatever",
  };
  const app = createS3App({ wps, buckets: [{ name: "personal", driveId: "d-dl" }], creds: [{ accessKey: "test", secretAccessKey: "test-secret" }], pruneEmptyDirs: false });
  const server = app.listen(0);
  const origFetch = globalThis.fetch;
  // 模拟 WPS 传到一半 ECONNRESET
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.error(new Error("ECONNRESET")); },
  }));
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on("unhandledRejection", onRej);
  try {
    const host = `127.0.0.1:${server.address().port}`;
    const path = "/personal/a.bin";
    const signed = aws4.sign({ method: "GET", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    await new Promise((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: server.address().port, method: "GET", path, headers: signed.headers }, (res) => {
        res.on("data", () => {}); res.on("end", resolve); res.on("error", resolve);
      });
      r.on("error", resolve);
      r.end();
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(rejections, [], "出现了未处理的 promise 拒绝");
  } finally {
    process.off("unhandledRejection", onRej);
    globalThis.fetch = origFetch;
    server.close();
  }
});

test("目录宽度大于 50 时续页不漏条目（曾因 token 截断栈丢掉整批子目录）", async () => {
  const dirs = Array.from({ length: 60 }, (_, i) => `s${String(i).padStart(2, "0")}`);
  const tree = { "0": dirs.map((d) => ({ id: `d-${d}`, name: d, type: "folder" })) };
  for (const d of dirs) tree[`d-${d}`] = [1, 2].map((n) => ({ id: `${d}-${n}`, name: `f${n}`, type: "file", size: n, mtime: 1700000000 }));
  const wps = { accessToken: "t", children: async (_dr, parent) => ({ items: tree[parent] ?? [], next_page_token: "" }) };
  const app = createS3App({ wps, buckets: [{ name: "personal", driveId: "d-wide" }], creds: [{ accessKey: "test", secretKey: "test-secret" }], pruneEmptyDirs: false });
  const srv = app.listen(0);
  const get = (path) => new Promise((resolve, reject) => {
    const host = `127.0.0.1:${srv.address().port}`;
    const signed = aws4.sign({ method: "GET", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    http.request({ host: "127.0.0.1", port: srv.address().port, method: "GET", path, headers: signed.headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString()));
    }).on("error", reject).end();
  });
  try {
    const got = [];
    let token = "";
    for (let page = 0; page < 100; page++) {
      const xml = await get(`/personal?list-type=2&max-keys=7${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`);
      got.push(...keysOf(xml));
      token = (xml.match(/<NextContinuationToken>([^<]+)</) || [])[1] ?? "";
      if (!token) break;
    }
    assert.equal(got.length, 120, "总条目数不对");
    assert.equal(new Set(got).size, 120, "出现重复条目");
  } finally { await new Promise((r) => srv.close(r)); }
});

test("append-only：冷仓路径下的 DELETE 被拒，其他路径照常", async () => {
  const files = { "cold/repo/data/ab/x": { id: "f1", type: "file" }, "tmp/x": { id: "f2", type: "file" } };
  const deleted = [];
  const wps = {
    accessToken: "t",
    children: async () => ({ items: [], next_page_token: "" }),
    meta: async (_d, id) => files[Object.keys(files).find((k) => files[k].id === id)] ?? null,
    deleteFile: async (_d, id) => { deleted.push(id); },
    resolve: null,
  };
  // resolvePath 按名字逐级查：用一个最小的树给 DELETE 用（目录 root/tmp 与 root/cold/repo/data/ab）
  const tree = {
    "0": [{ id: "d-tmp", name: "tmp", type: "folder" }, { id: "d-rustic", name: "rustic", type: "folder" }],
    "d-rustic": [{ id: "d-life", name: "life", type: "folder" }],
    "d-life": [{ id: "d-data", name: "data", type: "folder" }],
    "d-data": [{ id: "d-ab", name: "ab", type: "folder" }],
    "d-ab": [{ id: "f1", name: "x", type: "file", size: 1, mtime: 1700000000 }],
    "d-tmp": [{ id: "f2", name: "x", type: "file", size: 1, mtime: 1700000000 }],
  };
  wps.children = async (_d, parent) => ({ items: tree[parent] ?? [], next_page_token: "" });
  wps.meta = async (_d, id) => Object.values(tree).flat().find((f) => f.id === id) ?? null;
  const app = createS3App({ wps, buckets: [{ name: "personal", driveId: "d-ao" }], creds: [{ accessKey: "test", secretKey: "test-secret" }], appendOnlyPaths: ["personal/cold/repo"], pruneEmptyDirs: false });
  const srv = app.listen(0);
  const req = (path) => new Promise((resolve) => {
    const host = `127.0.0.1:${srv.address().port}`;
    const signed = aws4.sign({ method: "DELETE", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    http.request({ host: "127.0.0.1", port: srv.address().port, method: "DELETE", path, headers: signed.headers }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
    }).on("error", () => resolve({ status: 0, body: "" })).end();
  });
  try {
    const blocked = await req("/personal/cold/repo/data/ab/x");
    assert.equal(blocked.status, 403);
    assert.match(blocked.body, /append-only/);
    assert.deepEqual(deleted, []);
    const ok = await req("/personal/tmp/x");
    assert.equal(ok.status, 204);
    assert.deepEqual(deleted, ["f2"]);
  } finally { await new Promise((r) => srv.close(r)); }
});

// ── 回归：列举顺序必须是 key 的字典序 ─────────────────────────────
// 目录在 key 空间里是 "name/"：同层的文件 "b" 排在目录 "a/" 之后，"a.txt" 排在 "a/" 之前。
// 曾经先输出当前目录的全部文件、再展开子目录，续页游标「跳过 <= lastKey」就把
// 排在前面的子目录内容整批跳过（递归列举漏 a/x），delimiter 列举漏 a.txt。
function treeApp(tree, extra = {}) {
  const wps = { accessToken: "t", children: async (_d, parent) => ({ items: tree[parent] ?? [], next_page_token: "" }) };
  const app = createS3App({ wps, buckets: [{ name: "b", driveId: `d-${Math.random()}` }], creds: [{ accessKey: "test", secretKey: "test-secret" }], pruneEmptyDirs: false, ...extra });
  const srv = app.listen(0);
  const get = (path) => new Promise((resolve, reject) => {
    const host = `127.0.0.1:${srv.address().port}`;
    const signed = aws4.sign({ method: "GET", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    http.request({ host: "127.0.0.1", port: srv.address().port, method: "GET", path, headers: signed.headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString()));
    }).on("error", reject).end();
  });
  const head = (path) => new Promise((resolve, reject) => {
    const host = `127.0.0.1:${srv.address().port}`;
    const signed = aws4.sign({ method: "HEAD", path, host, headers: { host }, body: "", service: "s3", region: "us-east-1" }, { accessKeyId: "test", secretAccessKey: "test-secret" });
    http.request({ host: "127.0.0.1", port: srv.address().port, method: "HEAD", path, headers: signed.headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    }).on("error", reject).end();
  });
  return { get, head, close: () => new Promise((r) => srv.close(r)) };
}
const f = (id, name) => ({ id, name, type: "file", size: 1, mtime: 1700000000 });
const d = (id, name) => ({ id, name, type: "folder" });
const mixedTree = {
  "0": [d("d-a", "a"), f("f1", "a.txt"), f("f2", "a-b"), f("f3", "b"), d("d-c", "c"), f("f4", "a0")],
  "d-a": [f("f5", "x"), d("d-ab", "b"), f("f6", "a.txt")],
  "d-ab": [f("f7", "y")],
  "d-c": [f("f8", "z")],
};
const allMixed = ["a-b", "a.txt", "a/a.txt", "a/b/y", "a/x", "a0", "b", "c/z"]; // 字典序
const prefixesOf = (xml) => [...xml.matchAll(/<Prefix>([^<]+)<\/Prefix>/g)].map((m) => m[1]);

test("递归列举：文件名排在子目录之后时，子目录内容不丢，顺序为字典序", async () => {
  const p = treeApp(mixedTree);
  try {
    const xml = await p.get("/b?list-type=2");
    assert.deepEqual([...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]), allMixed);
  } finally { await p.close(); }
});

test("delimiter 列举：同名前缀的文件（a.txt、a-b）与目录 a/ 并存时都在", async () => {
  const p = treeApp(mixedTree);
  try {
    const xml = await p.get("/b?list-type=2&delimiter=%2F");
    assert.deepEqual([...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]), ["a-b", "a.txt", "a0", "b"]);
    assert.deepEqual(prefixesOf(xml).filter((x) => x.endsWith("/")), ["a/", "c/"]);
  } finally { await p.close(); }
});

test("递归列举 max-keys=1 逐页续页：结果精确等于全集（混合目录/文件）", async () => {
  const p = treeApp(mixedTree);
  try {
    const seen = [];
    let token = "";
    for (let i = 0; i < 20; i++) {
      const xml = await p.get(`/b?list-type=2&max-keys=1${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`);
      seen.push(...keysOf(xml));
      if (!/<IsTruncated>true/.test(xml)) break;
      token = xml.match(/<NextContinuationToken>([^<]+)</)[1];
    }
    assert.deepEqual(seen, allMixed);
  } finally { await p.close(); }
});

test("delimiter 列举 max-keys=1 逐页续页：文件与公共前缀交错也不漏", async () => {
  const p = treeApp(mixedTree);
  try {
    const seen = [];
    let token = "";
    for (let i = 0; i < 20; i++) {
      const xml = await p.get(`/b?list-type=2&delimiter=%2F&max-keys=1${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`);
      seen.push(...keysOf(xml), ...prefixesOf(xml).filter((x) => x.endsWith("/")));
      if (!/<IsTruncated>true/.test(xml)) break;
      token = xml.match(/<NextContinuationToken>([^<]+)</)[1];
    }
    assert.deepEqual(seen, ["a-b", "a.txt", "a/", "a0", "b", "c/"]);
  } finally { await p.close(); }
});

test("IsTruncated 精确：恰好取完时不再给续页 token", async () => {
  const p = treeApp({ "0": [f("f1", "k1"), f("f2", "k2")] });
  try {
    const xml = await p.get("/b?list-type=2&max-keys=2");
    assert.match(xml, /<IsTruncated>false/);
    assert.doesNotMatch(xml, /NextContinuationToken/);
  } finally { await p.close(); }
});

test("HEAD 直接用目录缓存里的元数据，不调 /meta；ETag 与列举一致", async () => {
  const p = treeApp({ "0": [{ ...f("f1", "k"), size: 7, hash: { sum: "abc" } }] });
  try {
    // treeApp 的 fake 没有 meta()：如果 HEAD 还去调 /meta 会 500
    const r = await p.head("/b/k");
    assert.equal(r.status, 200);
    assert.equal(r.headers["content-length"], "7");
    assert.equal(r.headers.etag, '"abc"');
    assert.match(await p.get("/b?list-type=2"), /<ETag>"abc"<\/ETag>/);
  } finally { await p.close(); }
});
