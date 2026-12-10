// 测试用 fake WPS：内存目录树 + 分页 children + 直链下载（支持 Range）。
// 分页故意很小，用来证明 REST 层的列举真的会翻完所有页。
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";

export const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

// lagNew：模拟 WPS children 的最终一致窗口——新上传的文件暂时列不出来
export function makeFakeWps({ pageSize = 3, lagNew = false } = {}) {
  const hidden = new Set();     // lagNew 时尚未「可见」的文件 id
  const dirs = new Map([["0", new Map()]]);
  const blobs = new Map();     // fileId → Buffer
  const pending = new Map();   // uploadId → 元数据
  let seq = 1;
  let port = 0;
  const calls = { children: 0, uploads: 0, downloads: 0 };

  const downloadSrv = http.createServer((req, res) => {
    calls.downloads++;
    const buf = blobs.get(req.url.slice(1));
    if (!buf) return res.writeHead(404).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (!m) return res.writeHead(200, { "Content-Length": buf.length }).end(buf);
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : buf.length - 1;
    const part = buf.subarray(a, b + 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${a}-${b}/${buf.length}`,
      "Content-Length": part.length,
      "Accept-Ranges": "bytes",
    }).end(part);
  });

  const wps = {
    accessToken: "test-token",
    async children(_driveId, parentId, token) {
      calls.children++;
      const all = [...(dirs.get(parentId) ?? new Map()).values()].filter((n) => !hidden.has(n.id));
      const start = Number(token || 0);
      const next = start + pageSize < all.length ? String(start + pageSize) : "";
      return { items: all.slice(start, start + pageSize), next_page_token: next };
    },
    async createFolder(_driveId, parentId, name) {
      const node = { id: `dir-${seq++}`, name, type: "folder" };
      dirs.get(parentId).set(name, node);
      dirs.set(node.id, new Map());
      return node;
    },
    async requestUploadHashed(_driveId, parentId, name, size, sum) {
      calls.uploads++;
      const upload_id = `blob-${seq++}`;
      pending.set(upload_id, { parentId, name, size, sum });
      return { upload_id, store_request: { url: `http://127.0.0.1:1/${upload_id}`, method: "PUT" } };
    },
    async uploadStoreHashed(storeRequest, filePath, _size, _sum) {
      pending.get(storeRequest.url.split("/").pop()).body = fs.readFileSync(filePath);
    },
    async commitUpload(_driveId, parentId, uploadId) {
      const rec = pending.get(uploadId);
      const node = { id: uploadId, name: rec.name, type: "file", size: rec.body.length };
      dirs.get(parentId).set(rec.name, node);
      if (lagNew) hidden.add(uploadId);
      blobs.set(uploadId, rec.body);
      pending.delete(uploadId);
      return node;
    },
    async deleteFile(_driveId, fileId) {
      blobs.delete(fileId);
      for (const m of dirs.values()) for (const [k, v] of m) if (v.id === fileId) m.delete(k);
    },
    async downloadUrl(_driveId, fileId) {
      return `http://127.0.0.1:${port}/${fileId}`;
    },
    // 分块上传：固定 4 字节一块，用来验证网关按 WPS 块大小重新切块
    async multipartCreate(_driveId, parentId, name, size, sum) {
      const upload_id = `mp-${seq++}`;
      pending.set(upload_id, { parentId, name, size, sum, parts: [] });
      return { upload_id, upload_addr: `http://127.0.0.1:1/${upload_id}`, part_size: 4, part_count: Math.ceil(size / 4) };
    },
    async multipartPutPart(addr, n, buf) {
      pending.get(addr.split("/").pop()).parts[n - 1] = Buffer.from(buf);
    },
    async multipartCommit(uploadId) {
      const rec = pending.get(uploadId);
      const body = Buffer.concat(rec.parts);
      if (body.length !== rec.size || sha256(body) !== rec.sum) throw new Error("fake: multipart content mismatch");
      const node = { id: uploadId, name: rec.name, type: "file", size: body.length };
      dirs.get(rec.parentId).set(rec.name, node);
      blobs.set(uploadId, body);
      pending.delete(uploadId);
      return node;
    },
    async post(uri, body) {
      if (!uri.endsWith("/batch_delete")) throw new Error(`fake: unsupported POST ${uri}`);
      for (const id of body.file_ids) {
        blobs.delete(id);
        for (const m of dirs.values()) for (const [k, v] of m) if (v.id === id) m.delete(k);
        dirs.delete(id);
      }
      return { task_id: "task-1" };
    },
    async taskMeta() { return { status: "success", failed: 0 }; },
  };

  return {
    wps, dirs, blobs, calls,
    reveal: () => hidden.clear(), // 最终一致窗口结束
    // 翻完所有页（测试断言用）
    async allChildren(parentId, driveId = "drive-1") {
      const out = [];
      let token = "";
      do {
        const d = await wps.children(driveId, parentId, token);
        out.push(...d.items);
        token = d.next_page_token;
      } while (token);
      return out;
    },
    async listen() {
      await new Promise((r) => downloadSrv.listen(0, "127.0.0.1", r));
      port = downloadSrv.address().port;
    },
    async close() {
      downloadSrv.closeAllConnections();
      await new Promise((r) => downloadSrv.close(r));
    },
  };
}
