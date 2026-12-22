"use strict";
/* =====================================================================
   [RP-R2-1202] Rizz Plaza member-media -> Cloudflare R2 engine.

   One factory, zero dependencies (node crypto/fs/http/https only —
   SigV4 signing is hand-rolled; the @aws-sdk/client-s3 entry in
   package.json is deliberately NOT used: server.js has never required
   it, and a boot-time require of an unverified install could take the
   whole Plaza down. This file cannot.)

   The factory is transport + ledger + pump only. Everything Plaza-
   specific (the JSON stores, record stamping) is injected by
   server.js, which keeps this module rig-testable against a mock S3
   endpoint with no Plaza code involved.

   Safety contract (the reason this can ship before the keys exist):
   - enabled() is false unless R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and
     R2_SECRET_ACCESS_KEY are all present. [RP-V7.804: an explicit
     endpointBase (Backblaze B2) substitutes for the account id, which
     only ever built the R2 virtual-hosted endpoint.] While disabled, every
     method is a no-op and server.js behaves exactly as it did before
     this build: local disk is the only store, local mounts the only
     serving path, and this module never touches the disk at all
     (the registry file is not even created).
   - While enabled, local disk stays the durability step: a post is
     saved locally first, exactly as today, and this engine copies
     the file to R2 in the background. A failed copy NEVER fails a
     post — the item simply stays unregistered, keeps serving
     locally, and is retried on the next scan.
   - Memory is bounded on a 512 MB instance: files are hashed and
     uploaded as streams (two sequential read passes, 64 KB chunks),
     one object at a time, with a breather between items. No file
     body is ever buffered whole, however large (reels run to
     500 MB).

   Key scheme: rel = path under PHOTO_DIR with forward slashes
   ("1699…-ab12.jpg", "reels/1699…-cd34.mp4", "feed/…", "stories/…",
   "dm/…", "workout/…"). R2 key = "media/" + rel, under the bucket's
   existing prefixes (music at root, scenes/, giftfx/). Public URL =
   R2_PUBLIC_BASE + key.
   ===================================================================== */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const R2_KEY_PREFIX = "media/";
const R2_MIN_FILE_AGE_MS = 15000; // never touch a file a writer may still be writing (multer lands bytes under the final name; ffmpeg pumps write .poster/.w720 outputs in place)
const R2_SCAN_INTERVAL_MS = 30000;
const R2_ITEM_BREATHER_MS = 120;
const R2_MISSING_SCANS_TO_DELETE = 2; // a registered rel must be gone from disk on 2 consecutive scans before its object is deleted (rename-safe)

const R2_CT_BY_EXT = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".heic": "image/heic",
  ".heif": "image/heif", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
  ".wav": "audio/wav", ".ogg": "audio/ogg",
};
function r2ContentType1202(rel) {
  return R2_CT_BY_EXT[path.extname(String(rel || "")).toLowerCase()] || "application/octet-stream";
}
function r2Sha256Hex1202(s) { return crypto.createHash("sha256").update(s, "utf8").digest("hex"); }
function r2Hmac1202(key, msg) { return crypto.createHmac("sha256", key).update(msg, "utf8").digest(); }
function r2Sleep1202(ms) { return new Promise((r) => setTimeout(r, ms)); }

function createR2Media1202(opts) {
  const o = opts || {};
  const cfg = {
    accountId: String(o.accountId || "").trim(),
    accessKeyId: String(o.accessKeyId || "").trim(),
    secretAccessKey: String(o.secretAccessKey || "").trim(),
    bucket: String(o.bucket || "rizzplaza-audio").trim() || "rizzplaza-audio",
    publicBase: String(o.publicBase || "https://pub-36984ea881324a4d86f2d7923492fb87.r2.dev/").trim(),
    // [RP-V7.804] Public base that objects written BEFORE a backend
    // cutover play from. Registry entries stamped before the cutover
    // carry no per-item base and resolve here; new entries stamp the
    // base they were written under (cfg.publicBase at upload time).
    legacyPublicBase: String(o.legacyPublicBase || "https://pub-36984ea881324a4d86f2d7923492fb87.r2.dev/").trim(),
    // [RP-V7.804] SigV4 region: "auto" for R2; a real region (e.g.
    // us-west-004) for Backblaze B2, whose S3 credential scope
    // rejects "auto".
    region: String(o.region || "auto").trim() || "auto",
    // Full base URL of a non-R2 S3 endpoint, e.g. the B2 endpoint
    // "https://s3.us-west-004.backblazeb2.com" [RP-V7.804] (rigs use
    // the same hook for a local mock). When set, requests go
    // path-style (<base>/<bucket>/<key>) instead of virtual-hosted.
    endpointBase: String(o.endpointBase || "").trim(),
  };
  if (cfg.publicBase && cfg.publicBase.slice(-1) !== "/") cfg.publicBase += "/";
  if (cfg.legacyPublicBase && cfg.legacyPublicBase.slice(-1) !== "/") cfg.legacyPublicBase += "/";
  const photoDir = o.photoDir;
  const registryFile = o.registryFile;
  const storeReadJson = o.storeReadJson;
  const storeWriteJson = o.storeWriteJson;
  const stampBatch = typeof o.stampBatch === "function" ? o.stampBatch : function () {};
  const log = typeof o.log === "function" ? o.log : function () {};
  // Directory names under PHOTO_DIR that are transient staging, never
  // published media: share-in files live 2h, are claimed by exactly one
  // member, and are re-posted through the normal composers (which land
  // a fresh upload) when actually published.
  const skipDirs = new Set(Array.isArray(o.skipDirs) ? o.skipDirs : ["sharein"]);

  // [RP-V7.804] accountId is only needed to build the R2 virtual-hosted
  // endpoint; with an explicit endpointBase (B2) it is not required.
  const enabled = !!((cfg.accountId || cfg.endpointBase) && cfg.accessKeyId && cfg.secretAccessKey && photoDir && registryFile);

  /* ---------------- registry (r2-media.json) ----------------
     { v: 1, items: { [rel]: { key, size, etag, md5, at } } }
     Loaded through the house store discipline (tmp/rename + .bak +
     read cache) via the injected storeReadJson/storeWriteJson. */
  let registry = null; // null until first load (and forever, while disabled)
  function regLoad() {
    if (registry) return registry;
    const d = storeReadJson(registryFile,
      (x) => !!x && typeof x === "object" && x.items && typeof x.items === "object",
      { v: 1, items: {} }, "r2-media");
    registry = (d && d.items && typeof d.items === "object") ? d : { v: 1, items: {} };
    if (!registry.items) registry.items = {};
    return registry;
  }
  let regSaveTimer = null;
  function regSaveSoon() {
    if (regSaveTimer) return;
    regSaveTimer = setTimeout(() => { regSaveTimer = null; regSaveNow(); }, 1000);
    if (regSaveTimer.unref) regSaveTimer.unref();
  }
  function regSaveNow() {
    if (!registry) return;
    try { storeWriteJson(registryFile, registry); } catch (e) { log("registry save failed: " + (e && e.message)); }
  }
  function regGet(rel) { return enabled ? (regLoad().items[rel] || null) : null; }

  /* ---------------- S3 transport (SigV4, hand-rolled) ---------------- */
  function endpointFor(key) {
    const encKey = key.split("/").map(encodeURIComponent).join("/");
    if (cfg.endpointBase) {
      const u = new URL(cfg.endpointBase.replace(/\/+$/, "") + "/" + encodeURIComponent(cfg.bucket) + "/" + encKey);
      return { url: u, canonicalUri: u.pathname, host: u.host, protocol: u.protocol };
    }
    const host = cfg.bucket + "." + cfg.accountId + ".r2.cloudflarestorage.com";
    return { url: new URL("https://" + host + "/" + encKey), canonicalUri: "/" + encKey, host, protocol: "https:" };
  }
  function signedHeaders(method, key, payloadHash) {
    const ep = endpointFor(key);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const dateStamp = amzDate.slice(0, 8);
    const region = cfg.region, service = "s3"; // [RP-V7.804] was hardcoded "auto" (R2-only)
    const signed = ["host", "x-amz-content-sha256", "x-amz-date"];
    const canonicalHeaders =
      "host:" + ep.host + "\n" +
      "x-amz-content-sha256:" + payloadHash + "\n" +
      "x-amz-date:" + amzDate + "\n";
    const canonicalRequest = [method, ep.canonicalUri, "", canonicalHeaders, signed.join(";"), payloadHash].join("\n");
    const scope = dateStamp + "/" + region + "/" + service + "/aws4_request";
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, r2Sha256Hex1202(canonicalRequest)].join("\n");
    const kSigning = r2Hmac1202(r2Hmac1202(r2Hmac1202(r2Hmac1202("AWS4" + cfg.secretAccessKey, dateStamp), region), service), "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
    return {
      ep,
      headers: {
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        "Authorization": "AWS4-HMAC-SHA256 Credential=" + cfg.accessKeyId + "/" + scope +
          ", SignedHeaders=" + signed.join(";") + ", Signature=" + signature,
      },
    };
  }
  function rawRequest(method, key, payloadHash, extraHeaders, bodyStream, contentLength) {
    return new Promise((resolve, reject) => {
      const { ep, headers } = signedHeaders(method, key, payloadHash);
      const h = Object.assign({}, headers, extraHeaders || {});
      if (contentLength != null) h["Content-Length"] = String(contentLength);
      const lib = ep.protocol === "http:" ? http : https;
      const req = lib.request({
        method, hostname: ep.url.hostname, port: ep.url.port || (ep.protocol === "http:" ? 80 : 443),
        path: ep.url.pathname, headers: h,
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => { if (chunks.length < 64) chunks.push(c); }); // error bodies only; capped
        res.on("end", () => resolve({
          status: res.statusCode || 0,
          etag: res.headers.etag || null,
          body: Buffer.concat(chunks).toString("utf8").slice(0, 500),
        }));
      });
      req.on("error", reject);
      req.setTimeout(10 * 60 * 1000, () => { try { req.destroy(new Error("R2 request timeout")); } catch (e) {} });
      if (bodyStream) {
        bodyStream.on("error", (e) => { try { req.destroy(e); } catch (e2) {} });
        bodyStream.pipe(req);
      } else req.end();
    });
  }
  // One streaming pass computing sha256 (for the signature), md5 (to
  // verify against the PUT ETag) and the exact size. Bounded memory.
  function hashFile(absPath) {
    return new Promise((resolve, reject) => {
      const h256 = crypto.createHash("sha256");
      const hMd5 = crypto.createHash("md5");
      let size = 0;
      const s = fs.createReadStream(absPath, { highWaterMark: 64 * 1024 });
      s.on("data", (c) => { h256.update(c); hMd5.update(c); size += c.length; });
      s.on("end", () => resolve({ sha256: h256.digest("hex"), md5: hMd5.digest("hex"), size }));
      s.on("error", reject);
    });
  }
  async function putFile(absPath, rel) {
    const key = R2_KEY_PREFIX + rel;
    const hh = await hashFile(absPath);
    const res = await rawRequest("PUT", key, hh.sha256, {
      "Content-Type": r2ContentType1202(rel),
      // Files under PHOTO_DIR are immutable by construction (unique
      // timestamp+random names, never rewritten — the V7.479 rule), so
      // the object can carry the same 30-day immutable promise the
      // local mounts make.
      "Cache-Control": "public, max-age=2592000, immutable",
    }, fs.createReadStream(absPath, { highWaterMark: 64 * 1024 }), hh.size);
    if (res.status !== 200) throw new Error("PUT " + key + " -> HTTP " + res.status + (res.body ? " " + res.body.slice(0, 160) : ""));
    // R2 answers a plain (non-multipart) PUT with ETag = the object
    // md5. When it looks like one, verify the bytes that landed.
    const etag = String(res.etag || "").replace(/"/g, "");
    if (/^[a-f0-9]{32}$/.test(etag) && etag !== hh.md5)
      throw new Error("PUT " + key + " ETag/md5 mismatch (etag " + etag + ", local md5 " + hh.md5 + ")");
    return { key, size: hh.size, md5: hh.md5, etag: res.etag || null };
  }
  async function headObject(rel) {
    const key = R2_KEY_PREFIX + rel;
    const res = await rawRequest("HEAD", key, r2Sha256Hex1202(""), {}, null, null);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error("HEAD " + key + " -> HTTP " + res.status);
    return { key, etag: res.etag || null };
  }
  async function deleteObject(rel) {
    const key = R2_KEY_PREFIX + rel;
    const res = await rawRequest("DELETE", key, r2Sha256Hex1202(""), {}, null, null);
    if (res.status !== 204 && res.status !== 200 && res.status !== 404)
      throw new Error("DELETE " + key + " -> HTTP " + res.status);
    return true;
  }

  /* ---------------- scan + pump (upload push AND backfill) ----------------
     One engine does both jobs: it walks PHOTO_DIR, and any file that
     is not registered (or whose size no longer matches its registry
     entry) is queued for upload. New posts are picked up by the
     debounced kick on POST finish and by the 30 s interval; the
     existing library is picked up by the first scan after boot. The
     walk is over DISK, which is a superset of every store reference —
     posters (.poster.jpg), thumbnails (.w720.jpg) and AI outputs are
     files too, and they are served, so they migrate with their
     originals without a per-feature hook. */
  const state = {
    started: false, scanning: false, pumping: false,
    lastScanAt: null, lastRunAt: null, lastError: null,
    uploadedTotal: 0, bytesTotal: 0, deletedTotal: 0, pending: 0,
  };
  const missingScans = new Map(); // rel -> consecutive scans seen missing from disk

  function walkMediaFiles() {
    const out = [];
    const stack = [""];
    while (stack.length) {
      const relDir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(relDir ? path.join(photoDir, relDir) : photoDir, { withFileTypes: true }); }
      catch (e) { continue; }
      for (const ent of entries) {
        const rel = relDir ? relDir + "/" + ent.name : ent.name;
        if (ent.isDirectory()) { if (!skipDirs.has(rel)) stack.push(rel); continue; }
        if (!ent.isFile()) continue;
        if (ent.name.charAt(0) === ".") continue;
        if (/\.tmp$/i.test(ent.name)) continue;
        if (/\.(trim|fx)\.mp4$/i.test(ent.name)) continue; // [RP-V7.587] the processing pump's transient outputs — the final renamed file is what registers
        out.push(rel);
      }
    }
    return out;
  }

  async function scanAndPump() {
    if (!enabled || state.scanning || state.pumping) return;
    state.scanning = true;
    let work = [], reconcile = [];
    try {
      const reg = regLoad();
      const files = walkMediaFiles();
      const onDisk = new Set(files);
      const now = Date.now();
      for (const rel of files) {
        let st;
        try { st = fs.statSync(path.join(photoDir, rel)); } catch (e) { continue; }
        if (now - st.mtimeMs < R2_MIN_FILE_AGE_MS) continue; // a writer may still be writing it
        const cur = reg.items[rel];
        if (!cur || cur.size !== st.size) work.push({ rel, size: st.size });
      }
      for (const rel of Object.keys(reg.items)) {
        if (onDisk.has(rel)) { missingScans.delete(rel); continue; }
        const n = (missingScans.get(rel) || 0) + 1;
        missingScans.set(rel, n);
        if (n >= R2_MISSING_SCANS_TO_DELETE) reconcile.push(rel);
      }
      state.lastScanAt = new Date().toISOString();
    } catch (e) {
      state.lastError = "scan: " + (e && e.message);
      log("scan failed: " + (e && e.message));
      state.scanning = false;
      return;
    }
    state.scanning = false;
    state.pending = work.length;
    if (!work.length && !reconcile.length) return;

    state.pumping = true;
    const stampPairs = [];
    try {
      for (const item of work) {
        const abs = path.join(photoDir, item.rel);
        try {
          const before = fs.statSync(abs);
          const put = await putFile(abs, item.rel);
          const after = fs.statSync(abs);
          if (after.size !== before.size) { // grew/shrank mid-upload — the object is not the file; retry next scan
            try { await deleteObject(item.rel); } catch (e) {}
            throw new Error("file changed size during upload");
          }
          // [RP-V7.804] `base` stamps the public base this object was
          // written under, so a later backend cutover never repoints
          // it: publicUrlForRel prefers the stamp over the live env.
          regLoad().items[item.rel] = { key: put.key, size: put.size, etag: put.etag, md5: put.md5, at: new Date().toISOString(), base: cfg.publicBase };
          stampPairs.push({ rel: item.rel, key: put.key });
          state.uploadedTotal++; state.bytesTotal += put.size;
          regSaveSoon();
        } catch (e) {
          state.lastError = "put " + item.rel + ": " + (e && e.message);
          log("PUT failed for " + item.rel + ": " + (e && e.message) + " (stays local, retried next scan)");
        }
        state.pending = Math.max(0, state.pending - 1);
        await r2Sleep1202(R2_ITEM_BREATHER_MS);
      }
      for (const rel of reconcile) {
        try {
          await deleteObject(rel);
          delete regLoad().items[rel];
          missingScans.delete(rel);
          state.deletedTotal++;
          regSaveSoon();
        } catch (e) {
          state.lastError = "delete " + rel + ": " + (e && e.message);
          log("reconcile DELETE failed for " + rel + ": " + (e && e.message));
        }
        await r2Sleep1202(R2_ITEM_BREATHER_MS);
      }
    } finally {
      state.pumping = false;
      state.lastRunAt = new Date().toISOString();
      regSaveNow();
    }
    if (stampPairs.length) {
      try { stampBatch(stampPairs); }
      catch (e) { log("record stamping failed: " + (e && e.message)); }
    }
  }

  let kickTimer = null;
  function kick() {
    if (!enabled) return;
    if (kickTimer) return;
    kickTimer = setTimeout(() => { kickTimer = null; scanAndPump().catch((e) => log("pump error: " + (e && e.message))); }, 3000);
    if (kickTimer.unref) kickTimer.unref();
  }

  let interval = null;
  function start() {
    if (!enabled || state.started) return;
    state.started = true;
    regLoad();
    log("R2 media engine on — bucket " + cfg.bucket + ", public base " + cfg.publicBase + ", " +
      Object.keys(registry.items).length + " object(s) already registered");
    scanAndPump().catch((e) => log("pump error: " + (e && e.message)));
    interval = setInterval(() => { scanAndPump().catch((e) => log("pump error: " + (e && e.message))); }, R2_SCAN_INTERVAL_MS);
    if (interval.unref) interval.unref();
  }
  function stop() {
    if (interval) { clearInterval(interval); interval = null; }
    if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
    if (regSaveTimer) { clearTimeout(regSaveTimer); regSaveTimer = null; regSaveNow(); }
    state.started = false;
  }

  /* ---------------- serving + deletes (used by server.js) ---------------- */
  function publicUrlForRel(rel) {
    if (!enabled || !rel) return null;
    const cur = regGet(rel);
    if (!cur) return null;
    // [RP-V7.804] per-item base stamp wins; unstamped (pre-cutover)
    // entries resolve to the legacy base, never the new backend's.
    return (cur.base || cfg.legacyPublicBase) + (cur.key || (R2_KEY_PREFIX + rel));
  }
  async function deleteRel(rel) {
    if (!enabled || !rel) return false;
    let had = false;
    try { had = !!regLoad().items[rel]; } catch (e) {}
    try { await deleteObject(rel); } catch (e) { log("DELETE failed for " + rel + ": " + (e && e.message)); return false; }
    if (had) { delete regLoad().items[rel]; regSaveSoon(); }
    missingScans.delete(rel);
    return true;
  }
  function status() {
    let registered = 0;
    try { if (enabled) registered = Object.keys(regLoad().items).length; } catch (e) {}
    return {
      enabled,
      bucket: cfg.bucket,
      publicBase: cfg.publicBase,
      legacyPublicBase: cfg.legacyPublicBase, // [RP-V7.804]
      region: cfg.region, // [RP-V7.804]
      endpointBase: cfg.endpointBase ? "set" : "", // [RP-V7.804] presence only, never a credential
      registered,
      pending: state.pending,
      lastScanAt: state.lastScanAt,
      lastRunAt: state.lastRunAt,
      lastError: state.lastError,
      uploadedTotal: state.uploadedTotal,
      bytesTotal: state.bytesTotal,
      deletedTotal: state.deletedTotal,
      pumping: state.pumping,
      scanning: state.scanning,
    };
  }

  return {
    enabled: () => enabled,
    start, stop, kick, scanAndPump,
    publicUrlForRel, deleteRel, status,
    keyForRel: (rel) => R2_KEY_PREFIX + rel,
    // transport exposed for the rig (and any future admin probe):
    _putFile: putFile, _headObject: headObject, _deleteObject: deleteObject, _hashFile: hashFile,
  };
}

module.exports = { createR2Media1202 };
