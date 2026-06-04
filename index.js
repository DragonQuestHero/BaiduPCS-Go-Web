const express = require("express");
const bodyParser = require("body-parser");
const multer = require("multer");
const shell = require("shelljs");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
const port = 3000;
const binary = "./BaiduPCS-Go";
const uploadDir = path.join(__dirname, "uploads");
const webDownloadDir = path.join(__dirname, "web-downloads");
const downloadStateFile = path.join(__dirname, "download-state.json");
const MAX_JOB_OUTPUT_LENGTH = 256 * 1024;
const MAX_CONCURRENT_DOWNLOADS = Math.max(1, Number(process.env.MAX_CONCURRENT_DOWNLOADS || 2));

fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(webDownloadDir, { recursive: true });

const upload = multer({ dest: uploadDir });
const downloadJobs = new Map();
const downloadWatchers = new Map();

app.use(bodyParser.json({ limit: "20mb" }));
app.use(bodyParser.urlencoded({ extended: true, limit: "20mb" }));

if (process.env.CORS !== "0") {
  app.use("*", (req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type,Content-Length, Authorization, Accept,X-Requested-With"
    );
    res.header("Access-Control-Allow-Methods", "PUT,POST,GET,DELETE,OPTIONS");
    if (req.method === "OPTIONS") {
      res.sendStatus(200);
      return;
    }
    next();
  });
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\"'\"'`)}'`;
}

function joinCommand(parts) {
  return parts.map(shellQuote).join(" ");
}

function execPCS(args) {
  return new Promise(resolve => {
    const command = `${binary} ${joinCommand(args)}`;
    shell.exec(command, { silent: true }, (code, stdout, stderr) => {
      resolve({
        code,
        stdout: stdout || "",
        stderr: stderr || "",
        output: code === 0 ? stdout || "" : stderr || stdout || "",
        command
      });
    });
  });
}

function fail(res, result, status = 500) {
  res.status(status).send({
    code: result.code,
    message: result.output || "command failed",
    command: result.command
  });
}

function normalizePanPath(basePath, name, isDir = false) {
  const cleanName = isDir && name.endsWith("/") ? name.slice(0, -1) : name;
  if (basePath === "/") {
    return `/${cleanName}`;
  }
  return `${basePath.replace(/\/$/, "")}/${cleanName}`;
}

function removePathSafe(targetPath) {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch (error) {}
}

function loadDownloadState() {
  try {
    return JSON.parse(fs.readFileSync(downloadStateFile, "utf8"));
  } catch (error) {
    return { saveDir: webDownloadDir };
  }
}

function saveDownloadState(state) {
  fs.writeFileSync(downloadStateFile, JSON.stringify(state, null, 2), "utf8");
}

function getDownloadSaveDir() {
  const state = loadDownloadState();
  return state.saveDir || webDownloadDir;
}

function setDownloadSaveDir(dirPath) {
  const finalDir = path.resolve(dirPath);
  fs.mkdirSync(finalDir, { recursive: true });
  saveDownloadState({ saveDir: finalDir });
  return finalDir;
}

function parseLogList(output) {
  const lines = output
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);

  const accounts = lines
    .filter(line => /^\d+[\.\s]/.test(line) && !/UID/.test(line))
    .map(line => {
      const active = /\(active\)/i.test(line);
      const cleaned = line
        .replace(/^\d+[\.\s]+/, "")
        .replace(/\s*\(active\)\s*/gi, "")
        .trim();
      return {
        label: cleaned,
        active
      };
    });

  return {
    loggedIn: accounts.length > 0,
    activeUser: accounts.find(item => item.active) || accounts[0] || null,
    accounts
  };
}

function parseTableRows(output) {
  const lines = output.split("\n").map(line => line.replace(/\r/g, ""));
  const currentDirLine = lines.find(line => line.includes("当前目录:")) || "";
  const currentPathMatch = currentDirLine.match(/当前目录:\s*(.*)$/);
  const currentPath = currentPathMatch && currentPathMatch[1] ? currentPathMatch[1].trim() : "/";

  const items = lines
    .filter(line => /^\s*\d+\s+\d+\s+\d+\s+/.test(line))
    .filter(line => !line.includes("文件总数"))
    .map(line => {
      const headMatch = line.match(
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(.*)$/
      );
      if (!headMatch) {
        return null;
      }

      const tail = (headMatch[7] || "").trim();
      if (!tail) {
        return null;
      }

      let md5 = "";
      let name = tail;

      if (!tail.endsWith("/")) {
        const fileMatch = tail.match(/^(.+?)\s{2,}(.+?)$/);
        if (fileMatch) {
          md5 = fileMatch[1].trim();
          name = fileMatch[2].trim();
        }
      }

      const isDir = name.endsWith("/");

      return {
        index: Number(headMatch[1]),
        fsId: headMatch[2],
        appId: headMatch[3],
        sizeText: headMatch[4].trim(),
        createdAt: headMatch[5],
        updatedAt: headMatch[6],
        md5,
        name,
        isDir,
        path: normalizePanPath(currentPath, name, isDir)
      };
    })
    .filter(Boolean);

  return {
    currentPath,
    items
  };
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) {
    return "0B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size >= 10 || index === 0 ? 0 : 2)}${units[index]}`;
}

function getLocalDownloadPath(job) {
  return path.join(job.saveDir, job.fileName);
}

async function fetchRemoteMeta(targetPath) {
  const result = await execPCS(["meta", targetPath]);
  if (result.code !== 0) {
    return null;
  }
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  const sizeLine = lines.find(line => /^文件大小/.test(line));
  if (!sizeLine) {
    return null;
  }
  const match = sizeLine.match(/文件大小\s+(\d+)/);
  if (!match) {
    return null;
  }
  return {
    size: Number(match[1])
  };
}

function createDownloadJob(targetPath, saveDir) {
  const id = `job-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const job = {
    id,
    path: targetPath,
    fileName: path.posix.basename(targetPath),
    saveDir,
    status: "queued",
    progress: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    command: "",
    output: "",
    error: "",
    totalBytes: 0,
    downloadedBytes: 0,
    speedText: "0B/s",
    mode: "pcs",
    maxParallel: "",
    retry: "",
    threads: "",
    localPath: ""
  };
  downloadJobs.set(id, job);
  return job;
}

function appendJobOutput(job, chunk) {
  if (!chunk) return;
  const next = `${job.output}${chunk}`;
  if (next.length <= MAX_JOB_OUTPUT_LENGTH) {
    job.output = next;
    return;
  }
  job.output = next.slice(next.length - MAX_JOB_OUTPUT_LENGTH);
}

function stopDownloadWatcher(jobId) {
  const timer = downloadWatchers.get(jobId);
  if (timer) {
    clearInterval(timer);
    downloadWatchers.delete(jobId);
  }
}

function startDownloadWatcher(job) {
  let lastBytes = 0;
  let lastTime = Date.now();

  const timer = setInterval(() => {
    const localFile = getLocalDownloadPath(job);
    if (!fs.existsSync(localFile)) {
      return;
    }

    try {
      const stats = fs.statSync(localFile);
      const currentBytes = stats.size;
      const now = Date.now();
      const seconds = Math.max((now - lastTime) / 1000, 0.001);
      const delta = Math.max(currentBytes - lastBytes, 0);

      job.downloadedBytes = currentBytes;
      job.speedText = `${formatBytes(delta / seconds)}/s`;

      if (job.totalBytes > 0) {
        job.progress = Math.min(100, Number(((currentBytes / job.totalBytes) * 100).toFixed(2)));
      }

      lastBytes = currentBytes;
      lastTime = now;
    } catch (error) {}
  }, 1000);

  downloadWatchers.set(job.id, timer);
}

function getRunningDownloadCount() {
  let count = 0;
  for (const item of downloadJobs.values()) {
    if (item.status === "running") {
      count += 1;
    }
  }
  return count;
}

function schedulePendingDownloads() {
  while (getRunningDownloadCount() < MAX_CONCURRENT_DOWNLOADS) {
    const nextJob = Array.from(downloadJobs.values()).find(item => item.status === "queued");
    if (!nextJob) {
      return;
    }
    nextJob.status = "starting";
    runDownloadJob(nextJob).catch(error => {
      finalizeFailedDownload(nextJob, error);
    });
  }
}

function finalizeFailedDownload(job, error) {
  stopDownloadWatcher(job.id);
  job.child = null;
  job.pid = null;
  job.finishedAt = new Date().toISOString();
  job.status = job.status === "cancelled" ? "cancelled" : "failed";
  const message = error && error.stack ? error.stack : String(error || "download failed");
  job.error = message;
  appendJobOutput(job, `\n[download-error] ${message}\n`);
  job.speedText = "0B/s";
  schedulePendingDownloads();
}

async function runDownloadJob(job) {
  const saveDir = job.saveDir;
  fs.mkdirSync(saveDir, { recursive: true });
  const remoteMeta = await fetchRemoteMeta(job.path);
  if (remoteMeta && remoteMeta.size > 0) {
    job.totalBytes = remoteMeta.size;
  }

  const args = ["download", "--saveto", saveDir, "--mode", job.mode || "pcs", "--ow"];
  if (job.maxParallel) {
    args.push("-l", String(job.maxParallel));
  }
  if (job.retry) {
    args.push("--retry", String(job.retry));
  }
  if (job.threads) {
    args.push("-p", String(job.threads));
  }
  args.push(job.path);
  const command = `${binary} ${joinCommand(args)}`;
  job.command = command;
  job.status = "running";
  startDownloadWatcher(job);
  job.localPath = getLocalDownloadPath(job);

  const child = spawn(path.resolve(__dirname, binary), args, {
    cwd: __dirname,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  job.child = child;
  job.pid = child.pid || null;

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => appendJobOutput(job, chunk));
  }
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => appendJobOutput(job, chunk));
  }
  child.once("error", error => {
    finalizeFailedDownload(job, error);
  });
  child.once("exit", code => {
    stopDownloadWatcher(job.id);
    job.child = null;
    job.pid = null;
    const localFile = getLocalDownloadPath(job);
    if (fs.existsSync(localFile)) {
      try {
        const finalStats = fs.statSync(localFile);
        job.downloadedBytes = finalStats.size;
      } catch (error) {}
    }
    job.finishedAt = new Date().toISOString();
    if (job.status === "cancelled") {
      job.speedText = "0B/s";
    } else if (code === 0) {
      job.status = "completed";
      job.progress = 100;
      job.speedText = "0B/s";
    } else {
      job.status = "failed";
      job.error = job.output || `exit code ${code}`;
      job.speedText = "0B/s";
    }
    schedulePendingDownloads();
  });
}

function cancelDownloadJob(job) {
  stopDownloadWatcher(job.id);
  if (job.child) {
    try {
      job.child.kill();
    } catch (error) {}
    job.child = null;
  } else if (job.pid) {
    try {
      process.kill(job.pid);
    } catch (error) {}
  }
  if (job.localPath) {
    removePathSafe(job.localPath);
  }
  job.status = "cancelled";
  job.finishedAt = new Date().toISOString();
  job.speedText = "0B/s";
  job.pid = null;
  schedulePendingDownloads();
}

function renderHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BaiduPCS-Go 网盘管理台</title>
  <style>
    :root {
      --bg: #f4efe6;
      --bg2: #e7dccb;
      --panel: rgba(255, 251, 245, 0.94);
      --line: rgba(45, 34, 22, 0.12);
      --text: #17202a;
      --muted: #6d7278;
      --brand: #17364b;
      --brand2: #a05f2a;
      --danger: #a63a2f;
      --soft: #efe1cf;
      --shadow: 0 18px 44px rgba(44, 31, 20, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      color: var(--text);
      font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background:
        radial-gradient(circle at top left, rgba(209, 166, 98, 0.35), transparent 26%),
        radial-gradient(circle at top right, rgba(40, 91, 128, 0.14), transparent 24%),
        linear-gradient(180deg, var(--bg) 0%, var(--bg2) 100%);
    }
    .page {
      width: min(1380px, calc(100vw - 28px));
      margin: 0 auto;
      padding: 18px 0 28px;
    }
    .hero, .panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 22px;
      box-shadow: var(--shadow);
      backdrop-filter: blur(10px);
    }
    .hero {
      display: grid;
      grid-template-columns: 1.15fr 0.85fr;
      gap: 18px;
      padding: 24px;
    }
    .eyebrow {
      margin: 0 0 10px;
      color: var(--brand2);
      font-size: 12px;
      font-weight: 800;
      letter-spacing: .08em;
      text-transform: uppercase;
    }
    h1 {
      margin: 0;
      font-size: 40px;
      line-height: 1.05;
    }
    .subtitle {
      margin: 14px 0 0;
      color: var(--muted);
      line-height: 1.7;
      max-width: 760px;
    }
    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 18px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      min-height: 34px;
      padding: 0 14px;
      border-radius: 999px;
      background: var(--brand);
      color: #fff;
      font-size: 13px;
    }
    .pill.soft {
      background: var(--soft);
      color: #5a3d1f;
    }
    .panel {
      padding: 18px;
    }
    .login-box, .summary-box {
      background: linear-gradient(180deg, #fffaf2 0%, #f6eada 100%);
      border-radius: 18px;
      padding: 20px;
      min-height: 100%;
    }
    h2 {
      margin: 0 0 14px;
      font-size: 22px;
    }
    .field { margin-bottom: 12px; }
    input, textarea, select {
      width: 100%;
      border: 1px solid rgba(33, 28, 24, 0.14);
      border-radius: 14px;
      padding: 11px 13px;
      background: rgba(255,255,255,.92);
      color: var(--text);
      font: inherit;
    }
    textarea { min-height: 108px; resize: vertical; }
    button {
      border: 0;
      border-radius: 14px;
      padding: 11px 15px;
      background: var(--brand);
      color: #fff;
      cursor: pointer;
      font: inherit;
    }
    button.secondary {
      background: var(--soft);
      color: #53381e;
    }
    button.danger {
      background: var(--danger);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .summary-line {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 0;
      border-bottom: 1px solid var(--line);
    }
    .summary-line:last-child { border-bottom: 0; }
    .top-grid {
      display: grid;
      grid-template-columns: 2fr 1fr;
      gap: 18px;
      margin-top: 18px;
    }
    .side-stack {
      display: grid;
      gap: 18px;
    }
    .toolbar {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      align-items: center;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .left, .right {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
    .crumb {
      display: inline-flex;
      align-items: center;
      min-height: 34px;
      padding: 0 12px;
      border-radius: 999px;
      background: var(--soft);
      color: #53381e;
      font-size: 13px;
    }
    .files {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 12px;
    }
    .file-card {
      border: 1px solid var(--line);
      border-radius: 18px;
      background: #fffaf3;
      padding: 14px;
    }
    .file-tag {
      display: inline-block;
      padding: 4px 8px;
      border-radius: 999px;
      background: #eedcc4;
      color: #7d5625;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: .08em;
      margin-bottom: 10px;
    }
    .file-name {
      font-weight: 700;
      line-height: 1.5;
      word-break: break-all;
    }
    .file-meta {
      margin-top: 8px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.5;
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 12px;
    }
    .card-actions button {
      padding: 8px 10px;
      font-size: 13px;
    }
    .section-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 18px;
      margin-top: 18px;
    }
    .section-grid.wide {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .job-list {
      display: grid;
      gap: 10px;
    }
    .job-card {
      border: 1px solid var(--line);
      border-radius: 16px;
      background: #fffaf3;
      padding: 12px;
    }
    .bar {
      height: 10px;
      background: #eadfce;
      border-radius: 999px;
      overflow: hidden;
      margin-top: 10px;
    }
    .bar > span {
      display: block;
      height: 100%;
      background: linear-gradient(90deg, var(--brand), var(--brand2));
      width: 0%;
    }
    pre {
      margin: 0;
      min-height: 220px;
      max-height: 420px;
      overflow: auto;
      padding: 16px;
      border-radius: 16px;
      background: #141a1f;
      color: #d6e2ee;
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.6;
    }
    .muted { color: var(--muted); }
    .hidden { display: none !important; }
    @media (max-width: 1180px) {
      .hero, .top-grid, .section-grid, .section-grid.wide {
        grid-template-columns: 1fr;
      }
    }
    @media (max-width: 760px) {
      .page {
        width: min(100vw - 18px, 100%);
      }
      h1 {
        font-size: 32px;
      }
    }
  </style>
</head>
<body>
  <div class="page">
    <section class="hero">
      <div>
        <p class="eyebrow">BaiduPCS-Go Web Console</p>
        <h1>百度网盘网页版管理台</h1>
        <p class="subtitle">支持 BDUSS 登录、文件浏览、上传、下载任务、目录管理、复制、移动、搜索、高级命令，以及独立的离线下载任务管理。下载任务和离线下载任务分开显示，不混在一起。</p>
        <div class="pill-row">
          <span id="status-pill" class="pill">正在检查登录状态</span>
          <span id="user-pill" class="pill soft hidden"></span>
        </div>
      </div>
      <div class="login-box" id="login-box">
        <h2>BDUSS 登录</h2>
        <div class="field">
          <textarea id="bduss" placeholder="粘贴 BDUSS"></textarea>
        </div>
        <div class="actions">
          <button id="login-btn">登录</button>
          <button id="refresh-status-btn" class="secondary">刷新状态</button>
        </div>
      </div>
      <div class="summary-box hidden" id="summary-box">
        <h2>当前状态</h2>
        <div class="summary-line"><span>当前账号</span><strong id="active-user">-</strong></div>
        <div class="summary-line"><span>工作目录</span><strong id="current-path">/</strong></div>
        <div class="summary-line"><span>已登录账号数</span><strong id="account-count">0</strong></div>
        <div class="summary-line"><span>下载保存目录</span><strong id="download-dir-text">-</strong></div>
        <div class="actions" style="margin-top: 14px;">
          <button id="refresh-files-btn" class="secondary">刷新文件</button>
        </div>
      </div>
    </section>

    <section class="top-grid">
      <div class="panel">
        <div class="toolbar">
          <div class="left">
            <button id="back-btn" class="secondary">返回上一级</button>
            <span class="crumb" id="crumb">/</span>
          </div>
          <div class="right">
            <button id="refresh-btn" class="secondary">刷新</button>
          </div>
        </div>
        <div id="files" class="files"></div>
      </div>

      <div class="side-stack">
        <div class="panel">
          <h2>下载设置</h2>
          <div class="field">
            <input id="download-dir-input" placeholder="例如 /home/downloads 或 /data/baidu-downloads" />
          </div>
          <div class="field">
            <select id="download-mode">
              <option value="locate">locate</option>
              <option value="stream">stream</option>
              <option value="pcs">pcs</option>
            </select>
          </div>
          <div class="field">
            <input id="download-max-parallel" placeholder="-l 同时进行下载文件数量，留空走默认" />
          </div>
          <div class="field">
            <input id="download-retry" placeholder="--retry 最大重试次数，留空走默认" />
          </div>
          <div class="field">
            <label><input id="download-svip" type="checkbox" style="width:auto;margin-right:8px;" />SVIP</label>
          </div>
          <div class="field">
            <input id="download-threads" placeholder="-p 下载线程数，留空走默认" />
          </div>
          <div class="actions">
            <button id="save-download-dir-btn">保存下载目录</button>
            <button id="load-download-dir-btn" class="secondary">读取当前设置</button>
          </div>
        </div>

        <div class="panel">
          <h2>上传文件</h2>
          <div class="field">
            <input id="upload-files" type="file" multiple />
          </div>
          <div class="actions">
            <button id="upload-btn">上传到当前目录</button>
          </div>
        </div>

        <div class="panel">
          <h2>目录操作</h2>
          <div class="field">
            <input id="mkdir-name" placeholder="新目录名称" />
          </div>
          <div class="actions">
            <button id="mkdir-btn">创建目录</button>
          </div>
        </div>
      </div>
    </section>

    <section class="section-grid wide">
      <div class="panel">
        <h2>文件搜索</h2>
        <div class="field">
          <input id="search-keyword" placeholder="输入文件名关键字" />
        </div>
        <div class="field">
          <label><input id="search-recursive" type="checkbox" style="width:auto;margin-right:8px;" />递归搜索当前目录</label>
        </div>
        <div class="actions">
          <button id="search-btn">搜索</button>
        </div>
      </div>

      <div class="panel">
        <h2>复制/移动</h2>
        <div class="field">
          <input id="source-path" placeholder="源路径，例如 /测试/a.txt" />
        </div>
        <div class="field">
          <input id="target-path" placeholder="目标路径，例如 /备份 或 /测试/b.txt" />
        </div>
        <div class="actions">
          <button id="copy-btn">复制</button>
          <button id="move-btn" class="secondary">移动</button>
        </div>
      </div>

      <div class="panel">
        <h2>离线下载</h2>
        <div class="field">
          <input id="offline-url" placeholder="支持 http/https/ftp/磁力链/eMule" />
        </div>
        <div class="field">
          <input id="offline-save-path" placeholder="保存到网盘目录，默认当前目录" />
        </div>
        <div class="actions">
          <button id="offline-add-btn">添加离线任务</button>
        </div>
      </div>
    </section>

    <section class="section-grid">
      <div class="panel">
        <h2>下载任务</h2>
        <div class="actions" style="margin-bottom:12px;">
          <button id="refresh-download-jobs-btn" class="secondary">刷新任务</button>
        </div>
        <div id="download-jobs" class="job-list"></div>
      </div>

      <div class="panel">
        <h2>离线下载任务</h2>
        <div class="field">
          <input id="offline-task-id" placeholder="任务 ID，用于精确查询/取消/删除" />
        </div>
        <div class="actions">
          <button id="offline-query-btn" class="secondary">精确查询</button>
          <button id="offline-list-btn" class="secondary">任务列表</button>
          <button id="offline-cancel-btn" class="secondary">取消任务</button>
          <button id="offline-delete-btn" class="danger">删除任务</button>
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:18px;">
      <h2>高级命令</h2>
      <div class="field">
        <input id="command-input" placeholder="例如: ls -l /我的资源" />
      </div>
      <div class="actions">
        <button id="command-btn" class="secondary">执行</button>
      </div>
    </section>

    <section class="panel" style="margin-top:18px;">
      <div class="toolbar">
        <div class="left"><h2 style="margin:0;">运行输出</h2></div>
        <div class="right"><button id="clear-log-btn" class="secondary">清空</button></div>
      </div>
      <pre id="log-output">暂无输出</pre>
    </section>
  </div>

  <script>
    const state = {
      currentPath: "/",
      loggedIn: false,
      items: []
    };

    const els = {
      statusPill: document.getElementById("status-pill"),
      userPill: document.getElementById("user-pill"),
      loginBox: document.getElementById("login-box"),
      summaryBox: document.getElementById("summary-box"),
      activeUser: document.getElementById("active-user"),
      accountCount: document.getElementById("account-count"),
      currentPath: document.getElementById("current-path"),
      crumb: document.getElementById("crumb"),
      bduss: document.getElementById("bduss"),
      files: document.getElementById("files"),
      logOutput: document.getElementById("log-output"),
      uploadFiles: document.getElementById("upload-files"),
      mkdirName: document.getElementById("mkdir-name"),
      commandInput: document.getElementById("command-input"),
      searchKeyword: document.getElementById("search-keyword"),
      searchRecursive: document.getElementById("search-recursive"),
      sourcePath: document.getElementById("source-path"),
      targetPath: document.getElementById("target-path"),
      downloadDirInput: document.getElementById("download-dir-input"),
      downloadMode: document.getElementById("download-mode"),
      downloadMaxParallel: document.getElementById("download-max-parallel"),
      downloadRetry: document.getElementById("download-retry"),
      downloadThreads: document.getElementById("download-threads"),
      downloadSvip: document.getElementById("download-svip"),
      downloadDirText: document.getElementById("download-dir-text"),
      downloadJobs: document.getElementById("download-jobs"),
      offlineUrl: document.getElementById("offline-url"),
      offlineSavePath: document.getElementById("offline-save-path"),
      offlineTaskId: document.getElementById("offline-task-id")
    };

    function setLog(text, append = true) {
      if (!text) return;
      const current = els.logOutput.textContent === "暂无输出" ? "" : els.logOutput.textContent;
      els.logOutput.textContent = append ? [text, current].filter(Boolean).join("\\n\\n") : text;
    }

    function formatOutput(data, fallback) {
      return [data.command, data.output || data.message || fallback].filter(Boolean).join("\\n");
    }

    function setStatus(text, user = "") {
      els.statusPill.textContent = text;
      if (user) {
        els.userPill.textContent = user;
        els.userPill.classList.remove("hidden");
      } else {
        els.userPill.classList.add("hidden");
      }
    }

    async function api(url, options = {}) {
      const response = await fetch(url, options);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw data;
      }
      return data;
    }

    function renderDownloadJobs(items) {
      els.downloadJobs.innerHTML = "";
      if (!items.length) {
        els.downloadJobs.innerHTML = '<div class="muted">暂无下载任务</div>';
        return;
      }

      items.forEach(job => {
        const card = document.createElement("div");
        card.className = "job-card";
        card.innerHTML = \`
          <div><strong>\${job.fileName}</strong></div>
          <div class="file-meta">状态: \${job.status} | 进度: \${job.progress || 0}%</div>
          <div class="file-meta">模式: \${job.mode || "pcs"} | 线程: \${job.threads || "默认"} | 并发: \${job.maxParallel || "默认"} | 重试: \${job.retry || "默认"}</div>
          <div class="file-meta">保存目录: \${job.saveDir}</div>
          <div class="file-meta">大小: \${job.downloadedBytesText || "0B"} / \${job.totalBytesText || "未知"} | 速度: \${job.speedText || "0B/s"}</div>
          <div class="bar"><span style="width:\${job.progress || 0}%"></span></div>
        \`;
        if (job.status === "queued" || job.status === "running") {
          const cancelBtn = document.createElement("button");
          cancelBtn.className = "danger";
          cancelBtn.textContent = "取消下载";
          cancelBtn.onclick = async () => {
            try {
              const data = await api("/api/downloads/" + encodeURIComponent(job.id) + "/cancel", {
                method: "POST"
              });
              setLog(formatOutput(data, "下载任务已取消"));
              await refreshDownloadJobs();
            } catch (error) {
              setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
            }
          };
          card.appendChild(cancelBtn);
        }
        els.downloadJobs.appendChild(card);
      });
    }

    function renderFiles(items) {
      els.files.innerHTML = "";
      if (!items.length) {
        els.files.innerHTML = '<div class="muted">当前目录暂无文件</div>';
        return;
      }

      items.forEach(item => {
        const card = document.createElement("div");
        card.className = "file-card";
        card.innerHTML = \`
          <div class="file-tag">\${item.isDir ? "DIR" : "FILE"}</div>
          <div class="file-name">\${item.name}</div>
          <div class="file-meta">\${item.sizeText} | \${item.updatedAt}</div>
          <div class="card-actions"></div>
        \`;

        const actions = card.querySelector(".card-actions");
        if (item.isDir) {
          const openBtn = document.createElement("button");
          openBtn.className = "secondary";
          openBtn.textContent = "进入";
          openBtn.onclick = () => listFiles(item.path);
          actions.appendChild(openBtn);

          const dirDownloadBtn = document.createElement("button");
          dirDownloadBtn.textContent = "下载目录";
          dirDownloadBtn.onclick = () => createDownload(item.path);
          actions.appendChild(dirDownloadBtn);
        } else {
          const downloadBtn = document.createElement("button");
          downloadBtn.textContent = "下载";
          downloadBtn.onclick = () => createDownload(item.path);
          actions.appendChild(downloadBtn);
        }

        const renameBtn = document.createElement("button");
        renameBtn.className = "secondary";
        renameBtn.textContent = "重命名";
        renameBtn.onclick = () => renameItem(item.path);
        actions.appendChild(renameBtn);

        const deleteBtn = document.createElement("button");
        deleteBtn.className = "danger";
        deleteBtn.textContent = "删除";
        deleteBtn.onclick = () => deleteItem(item.path);
        actions.appendChild(deleteBtn);

        const copyBtn = document.createElement("button");
        copyBtn.className = "secondary";
        copyBtn.textContent = "填入复制";
        copyBtn.onclick = () => {
          els.sourcePath.value = item.path;
        };
        actions.appendChild(copyBtn);

        const moveBtn = document.createElement("button");
        moveBtn.className = "secondary";
        moveBtn.textContent = "填入移动";
        moveBtn.onclick = () => {
          els.sourcePath.value = item.path;
        };
        actions.appendChild(moveBtn);

        els.files.appendChild(card);
      });
    }

    async function fetchStatus() {
      try {
        const data = await api("/api/status");
        state.loggedIn = !!data.loggedIn;
        els.loginBox.classList.toggle("hidden", state.loggedIn);
        els.summaryBox.classList.toggle("hidden", !state.loggedIn);
        if (state.loggedIn) {
          const user = data.activeUser ? data.activeUser.label : "";
          setStatus("已登录，可直接管理文件", user);
          els.activeUser.textContent = user || "-";
          els.accountCount.textContent = String((data.accounts || []).length);
          await listFiles(state.currentPath || "/");
          await loadDownloadDir();
          await refreshDownloadJobs();
        } else {
          setStatus("未登录，请先提交 BDUSS");
        }
      } catch (error) {
        setStatus("状态检查失败");
        setLog(error.message || JSON.stringify(error));
      }
    }

    async function login() {
      const bduss = els.bduss.value.trim();
      if (!bduss) {
        alert("请先填写 BDUSS");
        return;
      }
      try {
        const data = await api("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bduss })
        });
        setLog(formatOutput(data, "登录成功"));
        els.bduss.value = "";
        await fetchStatus();
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
        alert(error.message || "登录失败");
      }
    }

    async function listFiles(targetPath) {
      try {
        const data = await api("/api/files?path=" + encodeURIComponent(targetPath || "/"));
        state.currentPath = data.currentPath || "/";
        state.items = data.items || [];
        els.currentPath.textContent = state.currentPath;
        els.crumb.textContent = state.currentPath;
        renderFiles(state.items);
        if (data.command) {
          setLog(formatOutput(data, "列目录完成"));
        }
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function createDownload(filePath) {
      try {
        let threads = els.downloadThreads.value.trim();
        if (els.downloadSvip.checked) {
          threads = "10";
          els.downloadThreads.value = "10";
        }
        const data = await api("/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: filePath,
            mode: els.downloadMode.value,
            maxParallel: els.downloadMaxParallel.value.trim(),
            retry: els.downloadRetry.value.trim(),
            threads
          })
        });
        setLog(formatOutput(data, "已创建下载任务"));
        await refreshDownloadJobs();
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function refreshDownloadJobs() {
      try {
        const data = await api("/api/downloads");
        renderDownloadJobs(data.items || []);
      } catch (error) {
        setLog(error.message || JSON.stringify(error));
      }
    }

    async function loadDownloadDir() {
      try {
        const data = await api("/api/download-config");
        els.downloadDirInput.value = data.saveDir || "";
        els.downloadDirText.textContent = data.saveDir || "-";
      } catch (error) {
        setLog(error.message || JSON.stringify(error));
      }
    }

    async function saveDownloadDir() {
      const saveDir = els.downloadDirInput.value.trim();
      if (!saveDir) {
        alert("请输入下载保存目录");
        return;
      }
      try {
        const data = await api("/api/download-config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ saveDir })
        });
        els.downloadDirText.textContent = data.saveDir || saveDir;
        setLog(formatOutput(data, "下载目录已保存"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function uploadFiles() {
      const files = els.uploadFiles.files;
      if (!files.length) {
        alert("请选择文件");
        return;
      }
      const form = new FormData();
      Array.from(files).forEach(file => form.append("files", file));
      form.append("targetPath", state.currentPath);
      try {
        const data = await api("/api/upload", {
          method: "POST",
          body: form
        });
        setLog(formatOutput(data, "上传完成"));
        els.uploadFiles.value = "";
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function mkdir() {
      const name = els.mkdirName.value.trim();
      if (!name) {
        alert("请输入新目录名称");
        return;
      }
      try {
        const data = await api("/api/mkdir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: state.currentPath, name })
        });
        setLog(formatOutput(data, "创建目录完成"));
        els.mkdirName.value = "";
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function renameItem(oldPath) {
      const newName = window.prompt("新的名称");
      if (!newName) return;
      try {
        const data = await api("/api/rename", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ oldPath, newName })
        });
        setLog(formatOutput(data, "重命名完成"));
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function deleteItem(targetPath) {
      if (!window.confirm("确认删除?")) return;
      try {
        const data = await api("/api/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: targetPath })
        });
        setLog(formatOutput(data, "删除完成"));
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function copyItem() {
      const sourcePath = els.sourcePath.value.trim();
      const targetPath = els.targetPath.value.trim();
      if (!sourcePath || !targetPath) {
        alert("请输入源路径和目标路径");
        return;
      }
      try {
        const data = await api("/api/copy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourcePath, targetPath })
        });
        setLog(formatOutput(data, "复制完成"));
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function moveItem() {
      const sourcePath = els.sourcePath.value.trim();
      const targetPath = els.targetPath.value.trim();
      if (!sourcePath || !targetPath) {
        alert("请输入源路径和目标路径");
        return;
      }
      try {
        const data = await api("/api/move", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourcePath, targetPath })
        });
        setLog(formatOutput(data, "移动完成"));
        await listFiles(state.currentPath);
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function searchFiles() {
      const keyword = els.searchKeyword.value.trim();
      if (!keyword) {
        alert("请输入搜索关键字");
        return;
      }
      try {
        const data = await api("/api/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            keyword,
            path: state.currentPath,
            recursive: !!els.searchRecursive.checked
          })
        });
        setLog(formatOutput(data, "搜索完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function addOfflineTask() {
      const url = els.offlineUrl.value.trim();
      const savePath = els.offlineSavePath.value.trim() || state.currentPath;
      if (!url) {
        alert("请输入离线下载地址");
        return;
      }
      try {
        const data = await api("/api/offline/add", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, savePath })
        });
        setLog(formatOutput(data, "已添加离线任务"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function queryOfflineTask() {
      const taskId = els.offlineTaskId.value.trim();
      if (!taskId) {
        alert("请输入任务 ID");
        return;
      }
      try {
        const data = await api("/api/offline/query", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ taskId })
        });
        setLog(formatOutput(data, "查询完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function listOfflineTasks() {
      try {
        const data = await api("/api/offline/list");
        setLog(formatOutput(data, "查询完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function cancelOfflineTask() {
      const taskId = els.offlineTaskId.value.trim();
      if (!taskId) {
        alert("请输入任务 ID");
        return;
      }
      try {
        const data = await api("/api/offline/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ taskId })
        });
        setLog(formatOutput(data, "取消完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function deleteOfflineTask() {
      const taskId = els.offlineTaskId.value.trim();
      if (!taskId) {
        alert("请输入任务 ID");
        return;
      }
      try {
        const data = await api("/api/offline/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ taskId })
        });
        setLog(formatOutput(data, "删除完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    async function runCommand() {
      const cmd = els.commandInput.value.trim();
      if (!cmd) return;
      try {
        const data = await api("/api/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cmd })
        });
        setLog(formatOutput(data, "命令执行完成"));
      } catch (error) {
        setLog(error.command ? [error.command, error.message].join("\\n") : (error.message || JSON.stringify(error)));
      }
    }

    function goBack() {
      if (state.currentPath === "/") return;
      const parts = state.currentPath.split("/").filter(Boolean);
      parts.pop();
      const next = "/" + parts.join("/");
      listFiles(next === "/" ? "/" : next);
    }

    document.getElementById("login-btn").addEventListener("click", login);
    document.getElementById("refresh-status-btn").addEventListener("click", fetchStatus);
    document.getElementById("refresh-files-btn").addEventListener("click", () => listFiles(state.currentPath));
    document.getElementById("refresh-btn").addEventListener("click", () => listFiles(state.currentPath));
    document.getElementById("back-btn").addEventListener("click", goBack);
    document.getElementById("upload-btn").addEventListener("click", uploadFiles);
    document.getElementById("mkdir-btn").addEventListener("click", mkdir);
    document.getElementById("search-btn").addEventListener("click", searchFiles);
    document.getElementById("copy-btn").addEventListener("click", copyItem);
    document.getElementById("move-btn").addEventListener("click", moveItem);
    document.getElementById("save-download-dir-btn").addEventListener("click", saveDownloadDir);
    document.getElementById("load-download-dir-btn").addEventListener("click", loadDownloadDir);
    document.getElementById("refresh-download-jobs-btn").addEventListener("click", refreshDownloadJobs);
    document.getElementById("download-svip").addEventListener("change", event => {
      if (event.target.checked) {
        els.downloadThreads.value = "10";
      }
    });
    document.getElementById("offline-add-btn").addEventListener("click", addOfflineTask);
    document.getElementById("offline-query-btn").addEventListener("click", queryOfflineTask);
    document.getElementById("offline-list-btn").addEventListener("click", listOfflineTasks);
    document.getElementById("offline-cancel-btn").addEventListener("click", cancelOfflineTask);
    document.getElementById("offline-delete-btn").addEventListener("click", deleteOfflineTask);
    document.getElementById("command-btn").addEventListener("click", runCommand);
    document.getElementById("clear-log-btn").addEventListener("click", () => {
      els.logOutput.textContent = "暂无输出";
    });

    fetchStatus();
    setInterval(refreshDownloadJobs, 3000);
  </script>
</body>
</html>`;
}

app.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderHtml());
});

app.get("/api/status", async (req, res) => {
  const result = await execPCS(["loglist"]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  const parsed = parseLogList(result.stdout);
  res.send({ code: 0, ...parsed, raw: result.stdout, command: result.command });
});

app.post("/api/login", async (req, res) => {
  const bduss = (req.body.bduss || "").trim();
  if (!bduss) {
    res.status(400).send({ code: 1, message: "bduss is required" });
    return;
  }
  const result = await execPCS(["login", `-bduss=${bduss}`]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.get("/api/files", async (req, res) => {
  const targetPath = req.query.path || "/";
  const result = await execPCS(["ls", "-l", targetPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  const parsed = parseTableRows(result.stdout);
  res.send({
    code: 0,
    currentPath: parsed.currentPath,
    items: parsed.items,
    output: result.stdout,
    command: result.command
  });
});

app.get("/api/download-config", (req, res) => {
  res.send({ code: 0, saveDir: getDownloadSaveDir() });
});

app.post("/api/download-config", (req, res) => {
  const saveDir = String(req.body.saveDir || "").trim();
  if (!saveDir) {
    res.status(400).send({ code: 1, message: "saveDir is required" });
    return;
  }
  const finalDir = setDownloadSaveDir(saveDir);
  res.send({ code: 0, saveDir: finalDir, output: `下载目录已设置为 ${finalDir}` });
});

app.post("/api/downloads", async (req, res) => {
  const targetPath = String(req.body.path || "").trim();
  if (!targetPath) {
    res.status(400).send({ code: 1, message: "path is required" });
    return;
  }
  const mode = String(req.body.mode || "pcs").trim();
  if (!["pcs", "stream", "locate"].includes(mode)) {
    res.status(400).send({ code: 1, message: "invalid mode" });
    return;
  }
  const job = createDownloadJob(targetPath, getDownloadSaveDir());
  job.mode = mode;
  job.maxParallel = String(req.body.maxParallel || "").trim();
  job.retry = String(req.body.retry || "").trim();
  job.threads = String(req.body.threads || "").trim();
  schedulePendingDownloads();
  res.send({
    code: 0,
    job,
    output: `已创建下载任务 ${job.id}`,
    command: job.command
  });
});

app.get("/api/downloads", (req, res) => {
  const items = Array.from(downloadJobs.values())
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    .map(item => ({
      ...item,
      downloadedBytesText: formatBytes(item.downloadedBytes),
      totalBytesText: item.totalBytes > 0 ? formatBytes(item.totalBytes) : "未知"
    }));

  res.send({
    code: 0,
    items
  });
});

app.post("/api/downloads/:id/cancel", (req, res) => {
  const job = downloadJobs.get(String(req.params.id || ""));
  if (!job) {
    res.status(404).send({ code: 1, message: "download job not found" });
    return;
  }
  if (!["queued", "starting", "running"].includes(job.status)) {
    res.status(400).send({ code: 1, message: "download job is not running" });
    return;
  }
  cancelDownloadJob(job);
  res.send({
    code: 0,
    output: `已取消下载任务 ${job.id}，并尝试删除本地文件`,
    command: job.command
  });
});

app.post("/api/upload", upload.array("files"), async (req, res) => {
  const targetPath = req.body.targetPath || "/";
  const files = req.files || [];
  if (!files.length) {
    res.status(400).send({ code: 1, message: "no file uploaded" });
    return;
  }

  const messages = [];
  for (const file of files) {
    const finalPath = path.join(uploadDir, `${Date.now()}-${file.originalname}`);
    fs.renameSync(file.path, finalPath);
    const result = await execPCS(["upload", finalPath, targetPath]);
    messages.push([result.command, result.output || "ok"].filter(Boolean).join("\n"));
    try {
      fs.unlinkSync(finalPath);
    } catch (error) {}
    if (result.code !== 0) {
      res.status(500).send({
        code: result.code,
        message: messages.join("\n\n"),
        command: result.command
      });
      return;
    }
  }

  res.send({ code: 0, output: messages.join("\n\n") });
});

app.post("/api/mkdir", async (req, res) => {
  const basePath = req.body.path || "/";
  const name = String(req.body.name || "").trim();
  if (!name) {
    res.status(400).send({ code: 1, message: "name is required" });
    return;
  }
  const targetPath = normalizePanPath(basePath, name, true);
  const result = await execPCS(["mkdir", targetPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/rename", async (req, res) => {
  const oldPath = String(req.body.oldPath || "").trim();
  const newName = String(req.body.newName || "").trim();
  if (!oldPath || !newName) {
    res.status(400).send({ code: 1, message: "oldPath and newName are required" });
    return;
  }
  const dir = path.posix.dirname(oldPath);
  const newPath = dir === "/" ? `/${newName}` : `${dir}/${newName}`;
  const result = await execPCS(["mv", oldPath, newPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/delete", async (req, res) => {
  const targetPath = String(req.body.path || "").trim();
  if (!targetPath) {
    res.status(400).send({ code: 1, message: "path is required" });
    return;
  }
  const result = await execPCS(["rm", targetPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/copy", async (req, res) => {
  const sourcePath = String(req.body.sourcePath || "").trim();
  const targetPath = String(req.body.targetPath || "").trim();
  if (!sourcePath || !targetPath) {
    res.status(400).send({ code: 1, message: "sourcePath and targetPath are required" });
    return;
  }
  const result = await execPCS(["cp", sourcePath, targetPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/move", async (req, res) => {
  const sourcePath = String(req.body.sourcePath || "").trim();
  const targetPath = String(req.body.targetPath || "").trim();
  if (!sourcePath || !targetPath) {
    res.status(400).send({ code: 1, message: "sourcePath and targetPath are required" });
    return;
  }
  const result = await execPCS(["mv", sourcePath, targetPath]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/search", async (req, res) => {
  const keyword = String(req.body.keyword || "").trim();
  const targetPath = String(req.body.path || ".").trim() || ".";
  const recursive = !!req.body.recursive;
  if (!keyword) {
    res.status(400).send({ code: 1, message: "keyword is required" });
    return;
  }
  const args = ["search", `-path=${targetPath}`];
  if (recursive) {
    args.push("-r");
  }
  args.push(keyword);
  const result = await execPCS(args);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/offline/add", async (req, res) => {
  const url = String(req.body.url || "").trim();
  const savePath = String(req.body.savePath || ".").trim() || ".";
  if (!url) {
    res.status(400).send({ code: 1, message: "url is required" });
    return;
  }
  const result = await execPCS(["offlinedl", "add", `-path=${savePath}`, url]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/offline/query", async (req, res) => {
  const taskId = String(req.body.taskId || "").trim();
  if (!taskId) {
    res.status(400).send({ code: 1, message: "taskId is required" });
    return;
  }
  const result = await execPCS(["offlinedl", "query", taskId]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.get("/api/offline/list", async (req, res) => {
  const result = await execPCS(["offlinedl", "list"]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/offline/cancel", async (req, res) => {
  const taskId = String(req.body.taskId || "").trim();
  if (!taskId) {
    res.status(400).send({ code: 1, message: "taskId is required" });
    return;
  }
  const result = await execPCS(["offlinedl", "cancel", taskId]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/offline/delete", async (req, res) => {
  const taskId = String(req.body.taskId || "").trim();
  if (!taskId) {
    res.status(400).send({ code: 1, message: "taskId is required" });
    return;
  }
  const result = await execPCS(["offlinedl", "delete", taskId]);
  if (result.code !== 0) {
    fail(res, result);
    return;
  }
  res.send({ code: 0, output: result.stdout, command: result.command });
});

app.post("/api/command", async (req, res) => {
  const cmd = String(req.body.cmd || "").trim();
  if (!cmd) {
    res.status(400).send({ code: 1, message: "cmd is required" });
    return;
  }
  const command = `${binary} ${cmd}`;
  shell.exec(command, { silent: true }, (code, stdout, stderr) => {
    res.status(code === 0 ? 200 : 500).send({
      code,
      output: code === 0 ? stdout : stderr || stdout,
      command
    });
  });
});

console.log("Listening on port: " + port);
process.on("uncaughtException", error => {
  console.error("[uncaughtException]", error);
});

process.on("unhandledRejection", error => {
  console.error("[unhandledRejection]", error);
});

app.listen(port);
