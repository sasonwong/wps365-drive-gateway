// WPS 客户端限流重试单测：429000001 退避 1s/2s 后成功（本地 fake server，无真实凭证）
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WpsClient } from "../src/wps.js";

function makeClient(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, () => {
    const port = server.address().port;
    const tokenFile = path.join(os.tmpdir(), `wps-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600_000 }));
    const wps = new WpsClient({ apiBase: `http://127.0.0.1:${port}`, tokenUrl: `http://127.0.0.1:${port}/oauth2/token`, clientId: "c", clientSecret: "s", kso1Sign: false }, tokenFile);
    resolve({ server, wps, tokenFile });
  }));
}

test("request() 限流 429000001 退避 1s/2s 后成功", async () => {
  let calls = 0;
  const { server, wps, tokenFile } = await makeClient((req, res) => {
    calls++;
    if (calls <= 2) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 429000001, msg: "throttled" }));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { ok: true } }));
    }
  });
  try {
    const t0 = Date.now();
    const data = await wps.request("GET", "/v7/test");
    assert.deepEqual(data, { ok: true });
    assert.equal(calls, 3);                                  // 限流 2 次 + 成功 1 次
    assert.ok(Date.now() - t0 >= 2800, `退避不足: ${Date.now() - t0}ms`); // 1s + 2s
  } finally {
    server.close();
    fs.rmSync(tokenFile);
  }
});

test("request() 非限流错误不重试，直接抛错", async () => {
  let calls = 0;
  const { server, wps, tokenFile } = await makeClient((req, res) => {
    calls++;
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 400000004, msg: "real error" }));
  });
  try {
    await assert.rejects(wps.request("GET", "/v7/test"), /real error/);
    assert.equal(calls, 1);
  } finally {
    server.close();
    fs.rmSync(tokenFile);
  }
});

test("save() 原子写 token：内容完整、权限 600、不残留 .tmp", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wps-save-"));
  const tokenFile = path.join(dir, "tokens.json");
  const wps = new WpsClient({ clientId: "c", clientSecret: "s" }, tokenFile);
  wps.accessToken = "a"; wps.refreshToken = "r"; wps.expiresAt = 123;

  wps.save();

  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, "utf8")),
    { access_token: "a", refresh_token: "r", expires_at: 123 });
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${tokenFile}.tmp`), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh() 采信 tokens.json 里已被别的进程轮换的 refresh_token", async () => {
  let gotRefresh = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      gotRefresh = new URLSearchParams(body).get("refresh_token");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }));
    });
  });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wps-adopt-"));
  const tokenFile = path.join(dir, "tokens.json");
  fs.writeFileSync(tokenFile, JSON.stringify({ access_token: "a1", refresh_token: "r1", expires_at: 0 }));
  const wps = new WpsClient({ tokenUrl: `http://127.0.0.1:${port}/oauth2/token`, clientId: "c", clientSecret: "s", kso1Sign: false }, tokenFile);

  // 模拟另一个进程做过一次 refresh 并轮换了 refresh_token
  fs.writeFileSync(tokenFile, JSON.stringify({ access_token: "a1b", refresh_token: "r1-new", expires_at: 0 }));
  try {
    await wps.refresh();
    assert.equal(gotRefresh, "r1-new");                                        // 用的是文件里的新值
    assert.equal(wps.accessToken, "a2");                                       // 采纳服务端返回
    assert.equal(JSON.parse(fs.readFileSync(tokenFile, "utf8")).refresh_token, "r2");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("网络抖动重试：GET 自动重试，POST 默认不重试，重试次数用尽才抛错", async () => {
  const wps = new WpsClient({ apiBase: "http://127.0.0.1:1", kso1Sign: false }, path.join(os.tmpdir(), "no-such-tokens.json"));
  let n = 0;
  const r = await wps.fetchRetry(async () => {
    if (++n < 3) throw new TypeError("fetch failed");
    return "ok";
  });
  assert.equal(r, "ok");
  assert.equal(n, 3);

  let m = 0;
  await assert.rejects(() => wps.fetchRetry(async () => { m++; throw new TypeError("fetch failed"); }));
  assert.equal(m, 3);                                   // 2 次重试后再抛

  let k = 0;
  await assert.rejects(() => wps.fetchRetry(async () => { k++; throw new TypeError("fetch failed"); }, false));
  assert.equal(k, 1);                                   // disabled 时只试一次
});

test("request() 的 GET 会重试网络错误，POST 不会", async () => {
  const orig = globalThis.fetch;
  const wps = () => {
    const w = new WpsClient({ apiBase: "http://fake", kso1Sign: false }, path.join(os.tmpdir(), "no-such-tokens.json"));
    w.accessToken = "t";
    w.expiresAt = Date.now() + 60000;
    return w;
  };
  try {
    // GET：第一次 fetch 抛错，重试后成功
    let calls = 0;
    globalThis.fetch = async () => {
      if (++calls === 1) throw new TypeError("fetch failed");
      return { ok: true, status: 200, json: async () => ({ code: 0, data: "ok" }) };
    };
    assert.equal(await wps().request("GET", "/x"), "ok");
    assert.equal(calls, 2);

    // POST：不重试，只发一次
    calls = 0;
    globalThis.fetch = async () => { calls++; throw new TypeError("fetch failed"); };
    await assert.rejects(() => wps().request("POST", "/y", {}));
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = orig;
  }
});

// ── token 刷新：单飞 + 401 不循环 ──────────────────────────────
// WPS 每次刷新都轮换 refresh_token：并发刷新时第二个拿着已作废的旧值去刷必然 401。
function tokenServer({ apiStatus = () => 200 } = {}) {
  const seen = { refresh: 0, api: 0, refreshTokens: [] };
  let gen = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      if (req.url.startsWith("/oauth2/token")) {
        seen.refresh++;
        seen.refreshTokens.push(new URLSearchParams(body).get("refresh_token"));
        await new Promise((r) => setTimeout(r, 30)); // 让并发请求有机会叠在一起
        gen++;
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ access_token: `a${gen}`, refresh_token: `r${gen}`, expires_in: 3600 }));
      }
      seen.api++;
      const st = apiStatus(req);
      res.writeHead(st, { "Content-Type": "application/json" });
      res.end(JSON.stringify(st === 200 ? { code: 0, data: { auth: req.headers.authorization } } : { code: 401000001, msg: "invalid token" }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wps-sf-"));
    const tokenFile = path.join(dir, "tokens.json");
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: "a0", refresh_token: "r0", expires_at: 0 })); // 已过期
    const wps = new WpsClient({ apiBase: `http://127.0.0.1:${port}`, tokenUrl: `http://127.0.0.1:${port}/oauth2/token`, clientId: "c", clientSecret: "s", kso1Sign: false }, tokenFile);
    resolve({ wps, seen, close: () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); } });
  }));
}

test("token 过期时并发 10 个请求只刷新一次，全部成功", async () => {
  const t = await tokenServer();
  try {
    const rs = await Promise.all(Array.from({ length: 10 }, () => t.wps.get("/v7/x")));
    assert.equal(t.seen.refresh, 1);
    assert.deepEqual(t.seen.refreshTokens, ["r0"]);
    for (const r of rs) assert.equal(r.auth, "Bearer a1");
  } finally { t.close(); }
});

test("刷新后仍 401：只刷新一次就抛错，不无限循环", async () => {
  const t = await tokenServer({ apiStatus: () => 401 });
  try {
    t.wps.accessToken = "a0"; t.wps.expiresAt = Date.now() + 3600_000; // token 看起来有效
    await assert.rejects(t.wps.get("/v7/x"), /401/);
    assert.equal(t.seen.refresh, 1);
    assert.equal(t.seen.api, 2); // 原请求 + 刷新后重试一次
  } finally { t.close(); }
});

test("并发请求同时收到 401：只刷新一次，其余直接用新 token 重试", async () => {
  // 旧 token a0 被服务端判无效，新 token 有效
  const t = await tokenServer({ apiStatus: (req) => (req.headers.authorization === "Bearer a0" ? 401 : 200) });
  try {
    t.wps.accessToken = "a0"; t.wps.expiresAt = Date.now() + 3600_000;
    const rs = await Promise.all(Array.from({ length: 8 }, () => t.wps.get("/v7/x")));
    assert.equal(t.seen.refresh, 1);
    for (const r of rs) assert.equal(r.auth, "Bearer a1");
  } finally { t.close(); }
});

test("WPS 忙（403008006「正在进行文件操作」）：POST 也退避重试，成功后返回", async () => {
  let calls = 0;
  const { server, wps, tokenFile } = await makeClient((req, res) => {
    calls++;
    res.writeHead(calls <= 2 ? 403 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(calls <= 2 ? { code: 403008006, msg: "正在进行文件操作，请稍后重试" } : { code: 0, data: { ok: true } }));
  });
  try {
    const r = await wps.deleteFile("d", "f"); // POST
    assert.deepEqual(r, { ok: true });
    assert.equal(calls, 3);
  } finally {
    server.close();
    fs.rmSync(tokenFile, { force: true });
  }
});
