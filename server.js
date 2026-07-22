const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const CONFIG_FILE = path.join(__dirname, "WeReadConfig.json");
const CACHE_FILE = path.join(__dirname, "WeReadCache.json");
const FINISHED_FILE = path.join(__dirname, "WeReadFinished.json");
const READING_FILE = path.join(__dirname, "WeReadReading.json");

// ─── 读取配置 ───
function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
    // 去除注释行（简易处理）
    const cleaned = raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

// ─── 调用 WeRead 网关的帮助函数 ───
function callAPI(config, apiName, params = {}) {
  const urlStr = config && config.gateway ? config.gateway : null;
  if (!urlStr) return Promise.reject(new Error("no gateway in config"));
  const urlObj = new URL(urlStr);
  const lib = urlObj.protocol === "https:" ? require("https") : require("http");
  // gateway expects params to be at top-level (see /_list request_format)
  const payloadObj = Object.assign({ api_name: apiName, skill_version: config.skillVersion || "1.0.3" }, params || {});
  const payload = JSON.stringify(payloadObj);

  return new Promise((resolve, reject) => {
    const req = lib.request(
      urlObj,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve(data);
          }
        });
      }
    );

    req.on("error", (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

// ─── MIME 类型 ───
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// ─── 路由处理 ───
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // CORS 头
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // ─── API: 检查配置状态 ───
  if (url.pathname === "/api/config-status") {
    const config = loadConfig();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ configured: !!(config && config.apiKey && !config.apiKey.includes("在这里填入")) }));
    return;
  }

  // ─── API: 同步数据 ───
  if (url.pathname === "/api/sync" && req.method === "POST") {
    const config = loadConfig();
    if (!config || !config.apiKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "未配置 API Key，请在 WeReadConfig.json 中填入" }));
      return;
    }

    try {
      // 1. 获取书架
      const shelf = await callAPI(config, "/shelf/sync");
      const books = shelf.books || [];

      // 2. 已读完的书
      const finishedBooks = books.filter((b) => b.finishReading === 1);

      // 3. 候选（finishReading === 0）——后续根据 readingTime 区分在读/未读
      const candidateBooks = books.filter((b) => b.finishReading === 0);

      // 4. 批量获取进度（每次5本）
      const BATCH = 5;
      const progressMap = {};
      const progressRaw = {};

      // helper: 为一组书拉取进度并填充 progressMap
      const fetchBatches = async (list) => {
        for (let i = 0; i < list.length; i += BATCH) {
          const batch = list.slice(i, i + BATCH);
          const results = await Promise.allSettled(batch.map((b) => callAPI(config, "/book/getprogress", { bookId: b.bookId })));
          results.forEach((r, idx) => {
            const id = batch[idx].bookId;
            if (r.status === "fulfilled") {
              // store raw response for debugging
              progressRaw[id] = r.value;
              if (r.value && r.value.book) {
                progressMap[id] = r.value.book;
              } else if (r.value && r.value.progress) {
                // sometimes payload might be under 'progress'
                progressMap[id] = r.value.progress;
              }
            } else {
              progressRaw[id] = { error: String(r.reason) };
            }
          });
        }
      };

      await fetchBatches(finishedBooks);
      await fetchBatches(candidateBooks);

      // 5. 根据 progressMap 将候选分为在读（readingTime>0）和未读（readingTime===0）
      const readingBooks = candidateBooks.filter((b) => (progressMap[b.bookId] && (progressMap[b.bookId].readingTime || 0) > 0));
      const unreadBooks = candidateBooks.filter((b) => !((progressMap[b.bookId] && (progressMap[b.bookId].readingTime || 0) > 0)));

      // 6. 组装完整数据（包含已读、在读、未读）
      // 辅助：从 progress 响应中兼容多种可能的笔记/评论字段名
      const normalizeCounts = (prog) => {
        if (!prog) return { markCount: 0, reviewCount: 0 };
        const markCount = prog.markCount ?? prog.markCnt ?? prog.noteCount ?? prog.noteCnt ?? prog.annotations ?? prog.annotCount ?? prog.mark_num ?? prog.note_num ?? 0;
        const reviewCount = prog.reviewCount ?? prog.reviewCnt ?? prog.commentCount ?? prog.commentCnt ?? prog.replyCount ?? 0;
        // 尝试把非数字值转换为数字
        const mc = Number(markCount) || 0;
        const rc = Number(reviewCount) || 0;
        return { markCount: mc, reviewCount: rc };
      };

      const allBooks = [...finishedBooks, ...readingBooks, ...unreadBooks].map((book) => {
        const prog = progressMap[book.bookId] || {};
        const counts = normalizeCounts(prog);
        return {
          bookId: book.bookId,
          title: book.title,
          author: book.author,
          cover: book.cover,
          category: book.category || "",
          finishReading: book.finishReading,
          progress: book.progress || 0,
          readingTime: prog.readingTime || 0,
          finishTime: prog.finishTime || 0,
          markCount: counts.markCount,
          reviewCount: counts.reviewCount,
        };
      });

      const result = {
        syncedAt: Date.now(),
        totalBooks: books.length,
        finishedCount: finishedBooks.length,
        readingCount: readingBooks.length,
        unreadCount: unreadBooks.length,
        books: allBooks,
      };

      // 写入缓存
      fs.writeFileSync(CACHE_FILE, JSON.stringify(result, null, 2), "utf-8");

      // 分别导出已读 / 在读 / 未读 到独立文件
      const finishedOnly = { syncedAt: result.syncedAt, total: finishedBooks.length, books: result.books.filter(b => b.finishReading === 1) };
      const readingOnly = { syncedAt: result.syncedAt, total: readingBooks.length, books: result.books.filter(b => b.finishReading === 0 && (b.readingTime || 0) > 0) };
      const unreadOnly = { syncedAt: result.syncedAt, total: unreadBooks.length, books: result.books.filter(b => b.finishReading === 0 && (b.readingTime || 0) === 0) };

      try { fs.writeFileSync(FINISHED_FILE, JSON.stringify(finishedOnly, null, 2), "utf-8"); } catch (e) { console.warn("写入已读文件失败", e.message); }
      try { fs.writeFileSync(READING_FILE, JSON.stringify(readingOnly, null, 2), "utf-8"); } catch (e) { console.warn("写入在读文件失败", e.message); }
      try { fs.writeFileSync(path.join(__dirname, "WeReadUnread.json"), JSON.stringify(unreadOnly, null, 2), "utf-8"); } catch (e) { console.warn("写入未读文件失败", e.message); }

        // 保存原始 progress 响应供调试（如果需要可以删除或注释）
        try { fs.writeFileSync(path.join(__dirname, "WeReadProgressRaw.json"), JSON.stringify(progressRaw, null, 2), "utf-8"); } catch (e) { console.warn("写入 progress raw 失败", e.message); }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `同步失败: ${err.message}` }));
    }
    return;
  }

  // ─── API: 获取缓存数据 ───
  if (url.pathname === "/api/cache") {
    try {
      const raw = fs.readFileSync(CACHE_FILE, "utf-8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(raw);
    } catch {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(null));
    }
    return;
  }

  // ─── API: 下载已读 / 在读 文件 ───
  if (url.pathname === "/api/download/finished") {
    try {
      const raw = fs.readFileSync(FINISHED_FILE, "utf-8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": "attachment; filename=WeReadFinished.json",
      });
      res.end(raw);
    } catch {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "已读文件不存在" }));
    }
    return;
  }

  if (url.pathname === "/api/download/reading") {
    try {
      const raw = fs.readFileSync(READING_FILE, "utf-8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": "attachment; filename=WeReadReading.json",
      });
      res.end(raw);
    } catch {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "在读文件不存在" }));
    }
    return;
  }

  if (url.pathname === "/api/download/unread") {
    try {
      const raw = fs.readFileSync(path.join(__dirname, "WeReadUnread.json"), "utf-8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": "attachment; filename=WeReadUnread.json",
      });
      res.end(raw);
    } catch {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "未读文件不存在" }));
    }
    return;
  }

  // ─── 静态文件服务 ───
  let filePath = url.pathname === "/" ? "/index.html" : url.pathname;
  filePath = path.join(__dirname, "public", filePath);

  // 安全：防止路径穿越
  if (!filePath.startsWith(path.join(__dirname, "public"))) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const data = fs.readFileSync(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not Found");
  }
});

server.listen(PORT, () => {
  console.log(`📚 微信读书统计服务已启动: http://localhost:${PORT}`);
  console.log(`   配置文件: ${CONFIG_FILE}`);
});
