// UI 冒烟测试:无头 Chrome + CDP,在真实构建产物上跑交互断言(mock 掉 Tauri IPC)。
// 覆盖 Codex 可见模型上限(8):超限弹选择框、上限内勾选、写盘可见性、主动改选、ESC 取消、
// 不超限不打扰、新增模型再次触发。用法:npm run smoke:ui(先构建 dist)。
//
// 只依赖 Node 20+(内置 WebSocket)与系统 Chrome/Chromium(可用 CHROME_BIN 指定路径)。

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, cp, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const DIST = join(ROOT, "dist");
// 截图里的版本号取 package.json(不再写死),发版后重截即显示当前版本
const APP_VERSION = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version;

/**
 * Playwright 自带的 Chromium(开发机常见,免系统安装)。
 * headless shell 排前面:容器/无显示环境下完整版 chrome 常卡死在 headless 初始化
 * (进程起来、DevTools 端口在听,但不发起任何导航),headless shell 稳定。
 */
function playwrightChromeCandidates() {
  const base = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(base)) return [];
  const shells = [];
  const full = [];
  for (const dir of readdirSync(base).sort()) {
    if (dir.startsWith("chromium_headless_shell-")) {
      shells.push(join(base, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"));
    } else if (dir.startsWith("chromium-")) {
      full.push(join(base, dir, "chrome-linux64", "chrome"));
    }
  }
  // headless shell 永远排在完整版 chrome 之前(见上方注释)
  return [...shells, ...full].filter((p) => existsSync(p));
}

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ...playwrightChromeCandidates(),
].filter(Boolean);

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const found = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!found) {
    console.error("✗ 未找到 Chrome/Chromium。用 CHROME_BIN=/path/to/chrome npm run smoke:ui 指定。");
    process.exit(1);
  }
  return found;
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
};

async function freePort() {
  return await new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

/** 把 dist 拷到临时目录并注入 mock.js(module 之前,普通脚本同步执行)。 */
async function prepareWebRoot(tmp) {
  const webRoot = join(tmp, "web");
  await mkdir(webRoot, { recursive: true });
  await cp(DIST, webRoot, { recursive: true });
  const html = await readFile(join(webRoot, "index.html"), "utf8");
  if (!html.includes('<script type="module"')) throw new Error("dist/index.html 结构变化:找不到 module 脚本");
  await writeFile(join(webRoot, "index.html"), html.replace('<script type="module"', '<script src="/mock.js"></script>\n    <script type="module"'));
  await cp(join(HERE, "mock.js"), join(webRoot, "mock.js"));
  return webRoot;
}

function serve(webRoot, port) {
  const server = createServer(async (req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const file = join(webRoot, urlPath === "/" ? "index.html" : urlPath);
    if (!file.startsWith(webRoot)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": MIME[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((res) => server.listen(port, "127.0.0.1", () => res(server)));
}

/** 启动浏览器并连上 CDP;失败(导航不就绪)时杀掉进程并抛错,由调用方换 profile 重试。 */
async function launchAndConnect(chromeBin, pageUrl, profileArgs) {
  const cdpPort = await freePort();
  const proc = spawn(chromeBin, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1440,920",
    ...profileArgs,
    `--remote-debugging-port=${cdpPort}`, pageUrl,
  ], { stdio: "ignore" });
  try {
    const cdp = await connectCdp(cdpPort, pageUrl);
    return { proc, cdp };
  } catch (e) {
    proc.kill("SIGKILL");
    throw e;
  }
}

async function connectCdp(cdpPort, pageUrl) {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      // 不按 URL 过滤:chrome-headless-shell 不认命令行位置参数 URL(永远 about:blank),
      // 统一由 CDP 导航,这样任何 Chromium 变体都能用。
      const page = list.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) {
        const cdp = await wsConnect(page.webSocketDebuggerUrl);
        // 已经由命令行位置参数加载好时不重复导航:对同 URL 再发 Page.navigate
        // 在 chrome-headless-shell 上会永久不返回。需要导航时也不等它返回,
        // 直接以「#app 就绪」为成功条件。
        if (!(page.url || "").startsWith(pageUrl)) {
          void cdp.send("Page.enable", {}).catch(() => {});
          void cdp.send("Page.navigate", { url: pageUrl }).catch(() => {});
        }
        const ready = await cdp.waitFor(`document.readyState === 'complete' && !!document.getElementById('app')`, 20000);
        if (!ready) throw new Error(`页面未在 20 秒内就绪: ${pageUrl}`);
        return cdp;
      }
    } catch (e) {
      // Chrome 还没起来(或本次尝试的导航还没完成):继续等
      if (e instanceof Error && e.message.includes("页面未在")) throw e;
    }
    await sleep(100);
  }
  throw new Error("无法连接到 Chrome 调试端口");
}

async function wsConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  // 单次 CDP 调用超时:浏览器卡死(容器里完整版 chrome 会)时尽快报错,而不是永久挂住
  const send = (method, params) =>
    new Promise((res, rej) => {
      const i = ++id;
      const timer = setTimeout(() => {
        pending.delete(i);
        rej(new Error(`CDP ${method} 超时(15 秒)`));
      }, 15000);
      pending.set(i, (m) => {
        clearTimeout(timer);
        res(m);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error("页面异常: " + (r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails)));
    return r.result?.result?.value;
  };
  const waitFor = async (expression, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await evaluate(expression)) return true;
      } catch {
        // reload 期间执行上下文销毁:重试
      }
      await sleep(80);
    }
    return false;
  };
  return { send, evaluate, waitFor, close: () => ws.close() };
}

// ---------------------------------------------------------------------------
// 页面内断言片段
// ---------------------------------------------------------------------------

const PICKER_ROWS = `[...document.querySelectorAll('.picker-row')].map(r => ({
  id: r.querySelector('.picker-id').textContent,
  checked: r.querySelector('input').checked,
  disabled: r.querySelector('input').disabled,
  isDefault: !!r.querySelector('.model-row-owner'),
}))`;
const PICKER_STATE = `(() => {
  const ov = [...document.querySelectorAll('.modal-overlay')].pop();
  return ov ? {
    title: ov.querySelector('h3')?.textContent ?? '',
    counter: ov.querySelector('.picker-counter')?.textContent ?? '',
    buttons: [...ov.querySelectorAll('.modal-footer button')].map(b => ({ text: b.textContent, disabled: b.hasAttribute('disabled') })),
  } : null;
})()`;
const CLICK_MODAL_BTN = (prefix) => `(() => {
  const ov = [...document.querySelectorAll('.modal-overlay')].pop();
  const btn = [...ov.querySelectorAll('.modal-footer button')].find(b => b.textContent.startsWith(${JSON.stringify(prefix)}));
  btn.click();
  return btn.textContent;
})()`;
const LOGS = `[...document.querySelectorAll('#output .log-block div')].map(d => d.textContent)`;
const MODELS_JSON = `(() => {
  const c = JSON.parse(window.__MOCK__.fs['/mock/home/.codex/models.json']);
  return {
    total: c.models.length,
    listed: c.models.filter(m => m.visibility === 'list').map(m => m.slug),
    hidden: c.models.filter(m => m.visibility === 'hide').map(m => m.slug),
    hiddenHasMeta: c.models.filter(m => m.visibility === 'hide').every(m => typeof m.context_window === 'number' && !!m.description),
    providers: [...new Set(c.models.map(m => (m.description || '').split(':')[0]))],
  };
})()`;
const TOGGLE_ROW = (slug, on) => `(() => {
  const r = [...document.querySelectorAll('.picker-row')].find(x => x.querySelector('.picker-id').textContent === ${JSON.stringify(slug)});
  const box = r.querySelector('input'); box.checked = ${on}; box.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;
const SET_FILTER = (value) => `(() => {
  const f = document.querySelector('.picker-filter'); f.value = ${JSON.stringify(value)};
  f.dispatchEvent(new Event('input', { bubbles: true })); return true;
})()`;

const EXPECTED_SEED = ["deepseek-v4-flash", "glm-5.3", "kimi-k3", "qwen3.8-max", "gemini-3.7-flash", "claude-sonnet-5", "grok-4.6", "deepseek-v4-pro"];
const eqSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

async function runScenarios(cdp) {
  const { evaluate, waitFor } = cdp;
  // 可选:AXON_SHOTS=<dir> 时在关键状态截图(用于 README/文档),不影响断言
  const SHOT_DIR = process.env.AXON_SHOTS;
  const shot = async (name) => {
    if (!SHOT_DIR) return;
    await evaluate(`(() => {
      document.getElementById('toast-container')?.replaceChildren();
      const o = document.getElementById('output');
      if (o) o.innerHTML = '<div class="log-block log-info">连接成功,拉取到 16 个模型(展示 15)</div>';
      const v = document.getElementById('app-version');
      if (v) v.textContent = ${JSON.stringify(`v${APP_VERSION}`)};
      return true;
    })()`);
    const s = await cdp.send("Page.captureScreenshot", { format: "png" });
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(join(SHOT_DIR, name), Buffer.from(s.result.data, "base64"));
  };
  await evaluate(`location.reload()`).catch(() => {});
  await sleep(1200);

  // 启动:自动拉取模型 + Doubao 过滤
  check("启动:自动拉取网关模型并过滤 doubao", await waitFor(`document.getElementById('model-count')?.textContent === '15 个模型'`), await evaluate(`document.getElementById('model-count')?.textContent`));
  check(
    "底部日志面板已移除:节点在 hidden host 里,主界面不再常驻",
    await evaluate(`!document.getElementById('footer') && !!document.getElementById('log-host') && document.getElementById('log-host').hidden === true && !!document.getElementById('output')`),
  );

  // 右侧 Agent 行点击无动作:左侧始终是网关模型列表(配置详情改在「详情」弹窗里)
  await evaluate(`document.querySelector('#tool-claude .tool-name').click()`);
  await sleep(250);
  check(
    "点右侧 Agent 行无动作:左侧仍是全量模型列表",
    await evaluate(`document.getElementById('model-count')?.textContent === '15 个模型' && document.getElementById('models-title-text')?.textContent === '模型列表' && document.querySelectorAll('#models-list .model-row').length === 15`),
  );
  await shot("main.png");
  await evaluate(`document.getElementById('btn-fetch').click()`);
  check(
    "重新拉取仍是全量模型",
    await waitFor(`document.getElementById('model-count')?.textContent === '15 个模型' && document.getElementById('models-title-text')?.textContent === '模型列表'`),
  );

  // ---- 模型搜索:按 id / ownedBy 过滤,计数显示「匹配 / 总数」,清空恢复 ----
  check("模型搜索:输入框存在于模型列表卡片", await evaluate(`!!document.getElementById('model-search')`));
  await evaluate(`(() => { const s = document.getElementById('model-search'); s.value = 'kimi'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  check(
    "模型搜索:按 id 过滤模型列表",
    await waitFor(`document.querySelectorAll('#models-list .model-row').length === 1 && document.querySelector('#models-list .model-row-id')?.textContent === 'kimi-k3' && document.getElementById('model-count').textContent === '1 / 15 个模型'`),
  );
  await evaluate(`(() => { const s = document.getElementById('model-search'); s.value = 'zzz-nope'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  check("模型搜索:无匹配时给出提示", await waitFor(`document.querySelector('#models-list .log-empty')?.textContent?.includes('没有匹配')`));
  await evaluate(`(() => { const s = document.getElementById('model-search'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  check(
    "模型搜索:清空后恢复全量",
    await waitFor(`document.querySelectorAll('#models-list .model-row').length === 15 && document.getElementById('model-count').textContent === '15 个模型'`),
  );

  // ---- 模型勾选:全量列表 + checkbox 多选 + 全选/全不选 + 持久化 ----
  const pickInfo = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#models-list .model-pick-row')];
    return {
      rows: rows.length,
      checks: rows.filter((r) => r.querySelector('.model-row-check')).length,
      checked: rows.filter((r) => r.querySelector('.model-row-check').checked).length,
      selectedInfo: document.getElementById('model-selected-info')?.textContent,
      allDisabled: document.getElementById('btn-models-all')?.disabled,
      noneDisabled: document.getElementById('btn-models-none')?.disabled,
      del: document.querySelectorAll('#models-list .model-row-del').length,
      ctx: document.querySelector('#models-list .mrow-ctx')?.textContent,
      price: document.querySelector('#models-list .mrow-price')?.textContent,
      overflowY: getComputedStyle(document.getElementById('models-list')).overflowY,
    };
  })()`);
  check(
    "模型列表:全量展示 + 勾选框(不再有删除按钮),默认全选",
    pickInfo.rows === 15 && pickInfo.checks === 15 && pickInfo.checked === 15 && pickInfo.selectedInfo === "已选 15 / 15" &&
      pickInfo.allDisabled === true && pickInfo.noneDisabled === false && pickInfo.del === 0,
    JSON.stringify(pickInfo),
  );
  check("模型列表:显示上下文/输出参数与输入/输出单价", pickInfo.ctx === "1M/384K" && pickInfo.price === "$0.14/$0.28", `${pickInfo.ctx} ${pickInfo.price}`);
  check("模型列表:始终显示滚动条(overflow-y: scroll)", pickInfo.overflowY === "scroll", pickInfo.overflowY);

  await evaluate(`document.getElementById('btn-models-none').click()`);
  check(
    "全不选:取消全部勾选、计数 0/15、按钮态正确",
    await waitFor(`(() => { const r = [...document.querySelectorAll('#models-list .model-row-check')]; return r.length === 15 && r.every((b) => !b.checked) && document.getElementById('model-selected-info').textContent === '已选 0 / 15' && document.getElementById('btn-models-none').disabled === true && document.getElementById('btn-models-all').disabled === false; })()`),
  );
  check(
    "全不选:selectedModels=[] 落盘(空数组 ≠ 未设置)",
    await waitFor(`(() => { const c = JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']); return Array.isArray(c.profiles[0].selectedModels) && c.profiles[0].selectedModels.length === 0; })()`),
  );
  // 未勾选时点「配置」:提示而不是写入
  await evaluate(`document.getElementById('btn-codex-config').click()`);
  check(
    "未勾选任何模型时点「配置」:toast 提示先勾选",
    await waitFor(`(() => [...document.querySelectorAll('#toast-container .toast')].some((t) => t.textContent.includes('尚未勾选任何模型')))()`),
  );

  await evaluate(`document.getElementById('btn-models-all').click()`);
  check(
    "全选:恢复 15/15",
    await waitFor(`document.getElementById('model-selected-info').textContent === '已选 15 / 15' && [...document.querySelectorAll('#models-list .model-row-check')].every((b) => b.checked)`),
  );
  // 点行取消勾选单个模型;再点勾选框恢复
  await evaluate(`document.querySelector('#models-list .model-pick-row[data-model-id="kimi-k3"] .model-row-id').click()`);
  check(
    "点行取消勾选单个模型:计数 14/15、行置灰",
    await waitFor(`(() => { const row = document.querySelector('#models-list .model-pick-row[data-model-id="kimi-k3"]'); return !row.querySelector('.model-row-check').checked && row.classList.contains('is-unchecked') && document.getElementById('model-selected-info').textContent === '已选 14 / 15'; })()`),
  );
  check(
    "单个取消勾选:selectedModels 落盘(不含 kimi-k3,共 14 个)",
    await waitFor(`(() => { const c = JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']); const s = c.profiles[0].selectedModels; return Array.isArray(s) && s.length === 14 && !s.includes('kimi-k3') && s.includes('deepseek-v4-flash'); })()`),
  );
  await evaluate(`document.querySelector('#models-list .model-pick-row[data-model-id="kimi-k3"] .model-row-check').click()`);
  check("再点勾选框恢复勾选:15/15", await waitFor(`document.getElementById('model-selected-info').textContent === '已选 15 / 15'`));

  // 重新拉取:新模型自动勾选;消失的模型自动清理
  await evaluate(`(() => { window.__MOCK__.gatewayModels.push('tmp-new-model'); document.getElementById('btn-fetch').click(); return true; })()`);
  check(
    "重新拉取:新模型自动勾选(16/16)",
    await waitFor(`document.getElementById('model-count')?.textContent === '16 个模型' && document.getElementById('model-selected-info')?.textContent === '已选 16 / 16' && document.querySelector('#models-list .model-pick-row[data-model-id="tmp-new-model"] .model-row-check')?.checked === true`),
  );
  await evaluate(`(() => { window.__MOCK__.gatewayModels.pop(); document.getElementById('btn-fetch').click(); return true; })()`);
  check(
    "重新拉取:消失的模型从勾选里自动清理(回到 15/15 且 selectedModels 不含它)",
    await waitFor(`(() => { const c = JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']); const s = c.profiles[0].selectedModels; return document.getElementById('model-count')?.textContent === '15 个模型' && document.getElementById('model-selected-info')?.textContent === '已选 15 / 15' && Array.isArray(s) && s.length === 15 && !s.includes('tmp-new-model'); })()`),
  );

  // 回归:模型多(40+)时 .models-list 是 flex column,行高不能被压缩成一条线
  await evaluate(`(() => { for (let i = 0; i < 30; i++) window.__MOCK__.gatewayModels.push('extra-model-' + i); document.getElementById('btn-fetch').click(); return true; })()`);
  check(
    "重新拉取 45 个模型:全部渲染、列表可滚动",
    await waitFor(`document.querySelectorAll('#models-list .model-pick-row').length === 45 && document.getElementById('model-count')?.textContent === '45 个模型' && document.getElementById('model-selected-info')?.textContent === '已选 45 / 45'`),
  );
  const denseInfo = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#models-list .model-pick-row')];
    const hs = rows.map((r) => Math.round(r.getBoundingClientRect().height));
    const list = document.getElementById('models-list');
    return { min: Math.min(...hs), max: Math.max(...hs), scrollable: list.scrollHeight > list.clientHeight };
  })()`);
  check(
    "模型多时行高保持 34px(不被 flex 压缩)且列表可滚动",
    denseInfo.min === 34 && denseInfo.max === 34 && denseInfo.scrollable,
    JSON.stringify(denseInfo),
  );
  await evaluate(`(() => { window.__MOCK__.gatewayModels.splice(window.__MOCK__.gatewayModels.length - 30); document.getElementById('btn-fetch').click(); return true; })()`);
  check(
    "移除 30 个模型再拉取:恢复 15 个、行高仍 34px",
    await waitFor(`document.querySelectorAll('#models-list .model-pick-row').length === 15 && document.getElementById('model-count')?.textContent === '15 个模型' && [...document.querySelectorAll('#models-list .model-pick-row')].every((r) => Math.round(r.getBoundingClientRect().height) === 34)`),
  );

  // 「⋯」悬浮:展示完整模型详情(上下文 / 最大输出 / 单价 / 缓存 / 能力)
  await evaluate(`document.querySelector('#models-list .model-pick-row[data-model-id="deepseek-v4-pro"] .model-row-more').dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))`);
  check(
    "模型行「⋯」悬浮:展示完整元数据(上下文/最大输出/单价/缓存/能力)",
    await waitFor(`(() => { const t = document.querySelector('.tip-popup')?.textContent ?? ''; return t.includes('deepseek-v4-pro') && t.includes('1,000,000') && t.includes('384,000') && t.includes('$1.74') && t.includes('$0.145') && t.includes('支持推理'); })()`),
  );
  await evaluate(`document.querySelector('#models-list .model-pick-row[data-model-id="deepseek-v4-pro"] .model-row-more').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);

  // ---- 多归属方 + 窄侧边栏:元数据按「供应商 → 单价 → 上下文」顺序自动折叠,id 完整 ----
  await evaluate(`(() => { window.__MOCK__.modelOwners = { 'deepseek-v4-pro': 'DeepSeek' }; document.getElementById('btn-fetch').click(); return true; })()`);
  check("多归属方:owner 标签出现", await waitFor(`document.querySelectorAll('#models-list .model-row-owner').length === 15`));

  // 拖动列边界到最窄(最小=默认 540px)
  const dragResizer = (x) => `(() => {
    const rz = document.getElementById('col-resizer');
    const r = rz.getBoundingClientRect();
    const ev = (cx) => ({ bubbles: true, pointerId: 1, clientX: cx, clientY: Math.round(r.top + 20) });
    rz.dispatchEvent(new PointerEvent('pointerdown', ev(r.left + 4)));
    rz.dispatchEvent(new PointerEvent('pointermove', ev(${x})));
    rz.dispatchEvent(new PointerEvent('pointerup', ev(${x})));
    return Math.round(document.getElementById('col-models').getBoundingClientRect().width);
  })()`;
  const leftEdge = await evaluate(`Math.round(document.getElementById('col-models').getBoundingClientRect().left)`);
  check("拖动列边界到最左:宽度被钳制在最小 540px(与默认一致,不再压窄)", (await evaluate(dragResizer(leftEdge + 20))) === 540);
  check(
    "侧边栏宽度落盘 modelsPaneWidth=540",
    await waitFor(`JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']).modelsPaneWidth === 540`),
  );
  // 折叠机制:临时把侧栏压到 420(绕过拖拽下限)验证「供应商 → 单价 → 上下文」折叠顺序与 id 不截断
  await evaluate(`(() => { const c = document.getElementById('col-models'); c.style.flex = '0 0 420px'; c.style.width = '420px'; return true; })()`);
  await sleep(300);
  const collapseInfo = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#models-list .model-pick-row')];
    const hidden = (el) => !!el && getComputedStyle(el).display === 'none';
    const pro = document.querySelector('#models-list .model-pick-row[data-model-id="deepseek-v4-pro"]');
    const idEl = pro.querySelector('.model-row-id');
    return {
      overflowRows: rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length,
      proOwnerHidden: hidden(pro.querySelector('.model-row-owner')),
      proCtxVisible: !hidden(pro.querySelector('.mrow-ctx')),
      idFits: idEl.scrollWidth <= idEl.clientWidth + 1,
      idTextOverflow: getComputedStyle(idEl).textOverflow,
      proId: idEl.textContent,
    };
  })()`);
  check(
    "窄侧边栏:元数据自动折叠(先隐藏供应商,上下文保留),模型 id 完整不截断",
    collapseInfo.overflowRows === 0 && collapseInfo.proOwnerHidden && collapseInfo.proCtxVisible && collapseInfo.idFits && collapseInfo.idTextOverflow === "clip" && collapseInfo.proId === "deepseek-v4-pro",
    JSON.stringify(collapseInfo),
  );

  // 再往右拖过头 → 钳制到最大 680px;再拖回默认 520
  check("拖动列边界到最右:宽度被钳制在最大 680px", (await evaluate(dragResizer(leftEdge + 2000))) === 680);
  check("侧边栏宽度落盘 modelsPaneWidth=680", await waitFor(`JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']).modelsPaneWidth === 680`));
  // 键盘 ← 收窄 16px
  await evaluate(`(() => { const rz = document.getElementById('col-resizer'); rz.focus(); rz.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); return true; })()`);
  check("方向键 ← 收窄 16px(680 → 664)", await waitFor(`Math.round(document.getElementById('col-models').getBoundingClientRect().width) === 664`));
  // 还原:拖回默认 540 + 归属方恢复一致
  await evaluate(dragResizer(leftEdge + 540));
  await evaluate(`(() => { window.__MOCK__.modelOwners = {}; document.getElementById('btn-fetch').click(); return true; })()`);
  check(
    "还原:宽度 540 且宽度落盘完成;供应商列始终显示(表格对齐)",
    await waitFor(`Math.round(document.getElementById('col-models').getBoundingClientRect().width) === 540 && document.querySelectorAll('#models-list .model-row-owner').length === 15 && JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']).modelsPaneWidth === 540`),
  );
  // 模型行:行高 ≥30px;元数据三列(上下文/输出、单价、供应商)定宽跨行对齐
  const tableInfo = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#models-list .model-pick-row')];
    const xs = (sel) => [...new Set(rows.map((r) => { const el = r.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().x) : null; }))];
    const rs = (sel) => [...new Set(rows.map((r) => { const el = r.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().right) : null; }))];
    const widths = (sel) => [...new Set(rows.map((r) => { const el = r.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().width) : null; }))];
    return {
      rowHeights: [...new Set(rows.map((r) => Math.round(r.getBoundingClientRect().height)))],
      ctxX: xs('.mrow-ctx'), priceX: xs('.mrow-price'), ownerX: xs('.mrow-owner'),
      ctxW: widths('.mrow-ctx'), priceW: widths('.mrow-price'), ownerW: widths('.mrow-owner'),
      ctxR: rs('.mrow-ctx'), priceR: rs('.mrow-price'), ownerR: rs('.mrow-owner'),
    };
  })()`);
  check(
    "模型列表:行高≥30px,元数据/供应商三列定宽、跨行 x/右缘对齐(类似 table)",
    tableInfo.rowHeights.length === 1 && tableInfo.rowHeights[0] >= 30 &&
      tableInfo.ctxX.length === 1 && tableInfo.priceX.length === 1 && tableInfo.ownerX.length === 1 &&
      tableInfo.ctxW.length === 1 && tableInfo.priceW.length === 1 && tableInfo.ownerW.length === 1 &&
      tableInfo.ctxR.length === 1 && tableInfo.priceR.length === 1 && tableInfo.ownerR.length === 1,
    JSON.stringify(tableInfo),
  );
  await sleep(350); // 等勾选/宽度的防抖落盘结束,后续「不写盘」断言不受干扰

  // 详情弹窗:点每个 Agent 的「详情」打开配置详情(状态 + 已配置模型);Pi 按 baseUrl 识别 provider
  await evaluate(`document.getElementById('btn-pi-detail').click()`);
  check(
    "详情弹窗:Pi 按 baseUrl 识别 pi-agent-dispenser 的 provider(名字不同也算已接入)",
    await waitFor(`document.querySelector('.agent-detail-modal .status-badge')?.textContent === '已接入当前网关'`),
  );
  check(
    "详情弹窗:标题带 Agent 品牌图标",
    await evaluate(`!!document.querySelector('.agent-detail-modal .agent-detail-title-logo svg')`),
  );
  check(
    "详情弹窗:有已配置模型区(Pi 为插件托管时显示说明)",
    await waitFor(`(() => { const m = document.querySelector('.agent-detail-modal'); return !!m && !!m.querySelector('#agent-detail-models') && (m.querySelectorAll('#agent-detail-models .model-row').length > 0 || !!m.querySelector('.agent-locked-note')); })()`),
  );
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check("ESC 关闭详情弹窗", await waitFor(`!document.querySelector('.agent-detail-modal')`));

  // 布局(窗口 1440x920,同 tauri.conf.json 默认尺寸):每行列网格对齐(图标/名字/状态/特殊/额外/操作),
  // 缺失项留空白占位,不折行、不溢出卡片
  const layout = await evaluate(`(() => [...document.querySelectorAll('.tool')].map((t) => {
    const b = (sel) => { const el = t.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), r: Math.round(r.right), w: Math.round(r.width), y: Math.round(r.y), h: Math.round(r.height) }; };
    const body = t.closest('.card-body').getBoundingClientRect();
    const name = b('.tool-name'), status = b('.tool-status'), special = b('.tool-special'), account = b('.tool-account-cell'), proxy = b('.tool-proxy-cell'), act = b('.tool-actions'), cfg = b('[id$="-config"]'), more = b('.btn-more');
    return {
      id: t.id, row: Math.round(t.getBoundingClientRect().height),
      name, status, special, account, proxy, act, cfg, more,
      sameLine: Math.abs(status.y - name.y) < 16 && Math.abs(act.y - name.y) < 16,
      overflow: Math.round(act.r - body.right), vw: innerWidth,
    };
  }))()`);
  check(
    "布局:工具行 7 列跨行对齐且右对齐(接入状态紧贴操作左侧;角标/账号/代理排在最后)+ 不溢出卡片",
    layout.length > 0 && layout.every((r) => r.sameLine && r.overflow <= 0) &&
      new Set(layout.map((r) => r.name.x)).size === 1 &&
      new Set(layout.map((r) => r.status.r)).size === 1 &&
      new Set(layout.map((r) => r.special.r)).size === 1 &&
      new Set(layout.map((r) => r.account.r)).size === 1 &&
      new Set(layout.map((r) => r.proxy.r)).size === 1 &&
      new Set(layout.map((r) => r.cfg.x)).size === 1 &&
      new Set(layout.map((r) => r.more.x)).size === 1 &&
      new Set(layout.map((r) => r.row)).size === 1 &&
      // 列序:接入状态 → 操作(配置/⋯) → 角标 → 账号模式 → 代理
      layout.every((r) => r.status.r <= r.act.x && r.act.r <= r.special.x && r.special.r <= r.account.x && r.account.r <= r.proxy.x),
    `${layout.length} 行: name.x=${[...new Set(layout.map((r) => r.name.x))]} status.r=${[...new Set(layout.map((r) => r.status.r))]} act.x=${[...new Set(layout.map((r) => r.act.x))]} special.r=${[...new Set(layout.map((r) => r.special.r))]} account.r=${[...new Set(layout.map((r) => r.account.r))]} proxy.r=${[...new Set(layout.map((r) => r.proxy.r))]} rowH=${[...new Set(layout.map((r) => r.row))]}`,
  );
  // 工具接入:表头行 = 对应列名(与数据列同一套网格严格对齐);全局操作在标题行,不再占表头位置
  const headInfo = await evaluate(`(() => {
    const R = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), r: Math.round(b.right), y: Math.round(b.y) }; };
    const head = document.querySelector('.tools-head');
    const ths = [...head.querySelectorAll('.th')].map((el) => ({ ...R(el), text: el.textContent.trim() }));
    const row = document.querySelector('#tool-claude');
    const cells = ['.agent-install', '.tool-name', '.tool-status', '.tool-actions', '.tool-special', '.tool-account-cell', '.tool-proxy-cell'].map((s) => R(row.querySelector(s)));
    return {
      ths,
      cells,
      // 右对齐列(接入状态/操作/角标/账号/代理)比右缘;图标与 Agent 列比整列盒
      sameGrid: ths.every((t, i) => t.r === cells[i].r && (i >= 2 || t.x === cells[i].x)),
      toolbarGone: !document.querySelector('.tools-toolbar'),
      invInTitle: !!document.getElementById('btn-agent-inventory')?.closest('.tools-title-right'),
      refreshInTitle: !!document.getElementById('btn-refresh-all-models')?.closest('.tools-title-right'),
      upgradeInTitle: !!document.getElementById('btn-upgrade-all')?.closest('.tools-title-right'),
      headInBody: head.parentElement.classList.contains('card-body'),
    };
  })()`);
  check(
    "模型列表:默认侧边栏宽度 540px",
    await evaluate(`Math.round(document.getElementById('col-models').getBoundingClientRect().width) === 540`),
  );
  check(
    "工具接入:表头 7 列与数据列严格对齐(Agent/接入状态/操作/角标/账号模式/代理),旧工具栏已移除",
    headInfo.sameGrid && headInfo.toolbarGone && headInfo.invInTitle && headInfo.refreshInTitle && headInfo.upgradeInTitle && headInfo.headInBody &&
      headInfo.ths.map((t) => t.text).join('|') === '|Agent|接入状态|操作|角标|账号模式|代理',
    JSON.stringify(headInfo.ths.map((t) => `${t.text}@${t.x}-${t.r}`)),
  );
  // 表头 sticky:滚动工具列表后仍贴在容器顶部
  const stickyInfo = await evaluate(`(async () => {
    const body = document.querySelector('#tool-claude').closest('.card-body');
    const head = document.querySelector('.tools-head');
    const top0 = Math.round(head.getBoundingClientRect().top - body.getBoundingClientRect().top);
    body.style.maxHeight = '160px'; // 临时压矮,让工具列表可滚动
    await new Promise((r) => requestAnimationFrame(r));
    body.scrollTop = 80;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const top1 = Math.round(head.getBoundingClientRect().top - body.getBoundingClientRect().top);
    const scrolled = body.scrollTop;
    body.scrollTop = 0;
    body.style.maxHeight = '';
    await new Promise((r) => requestAnimationFrame(r));
    return { top0, top1, scrolled, sticky: getComputedStyle(head).position };
  })()`);
  check(
    "工具接入:表头在滚动容器内 sticky 吸顶",
    stickyInfo.sticky === "sticky" && stickyInfo.scrolled > 0 && stickyInfo.top1 === stickyInfo.top0,
    JSON.stringify(stickyInfo),
  );
  const ctrlAlign = await evaluate(`(() => {
    const right = (el) => el ? Math.round(el.getBoundingClientRect().right) : null;
    const c = document.querySelector('#tool-claude');
    const x = document.querySelector('#tool-codex');
    const cellR = (row, sel) => Math.round(row.querySelector(sel).getBoundingClientRect().right);
    return {
      claudeProxy: right(c.querySelector('.proxy-toggle')), codexProxy: right(x.querySelector('.proxy-toggle')),
      claudeProxyCell: cellR(c, '.tool-proxy-cell'), codexProxyCell: cellR(x, '.tool-proxy-cell'),
      seg: right(x.querySelector('#codex-account-seg')), codexAccountCell: cellR(x, '.tool-account-cell'),
      claudeAccEmpty: c.querySelector('.tool-account-cell').childElementCount,
      dshProxyEmpty: document.querySelector('#tool-dsh .tool-proxy-cell').childElementCount,
    };
  })()`);
  const badgeAlign = await evaluate(`(() => {
    const right = (el) => Math.round(el.getBoundingClientRect().right);
    const cellR = (rowSel) => Math.round(document.querySelector(rowSel + ' .tool-special').getBoundingClientRect().right);
    const ext = document.getElementById('agent-ext-pi');
    const rb = document.getElementById('codex-restart-badge');
    ext.style.display = ''; rb.style.display = '';
    const res = { ext: right(ext), extCell: cellR('#tool-pi'), restart: right(rb), restartCell: cellR('#tool-codex') };
    ext.style.display = 'none'; rb.style.display = 'none';
    return res;
  })()`);
  check(
    "工具行:pi ext / codex 待重启角标在特殊列右对齐",
    badgeAlign.ext === badgeAlign.extCell && badgeAlign.restart === badgeAlign.restartCell,
    JSON.stringify(badgeAlign),
  );
  check(
    "工具行:代理开关/账号模式各自独立一列并右对齐(空单元格占位)",
    ctrlAlign.claudeProxy === ctrlAlign.claudeProxyCell && ctrlAlign.codexProxy === ctrlAlign.codexProxyCell &&
      ctrlAlign.claudeProxy === ctrlAlign.codexProxy && ctrlAlign.seg === ctrlAlign.codexAccountCell &&
      ctrlAlign.claudeAccEmpty === 0 && ctrlAlign.dshProxyEmpty === 0,
    JSON.stringify(ctrlAlign),
  );

  check("工具列表不再有独立的「状态」列(状态改为行内小标签)", await evaluate(`!document.querySelector('#tool-codex .state-pill') && !document.getElementById('agent-cfg-dot-codex') && !!document.getElementById('tool-status-codex')`));
  const glyphInfo = await evaluate(`(() => {
    const ids = [...document.querySelectorAll('.tool')].map((t) => t.id.replace(/^tool-/, ''));
    const htmls = ids.map((id) => document.getElementById('agent-dot-' + id)?.innerHTML ?? '');
    return { n: ids.length, distinct: new Set(htmls).size, empty: htmls.filter((h) => !h).length };
  })()`);
  check(
    "工具行:每个 Agent 有各自的品牌图标(互不相同、非空)",
    glyphInfo.n >= 11 && glyphInfo.empty === 0 && glyphInfo.distinct === glyphInfo.n,
    JSON.stringify(glyphInfo),
  );
  const logoInfo = await evaluate(`(() => [...document.querySelectorAll('.tool')].map((t) => {
    const id = t.id.replace(/^tool-/, '');
    const logo = document.getElementById('agent-dot-' + id);
    const svg = logo?.querySelector('svg');
    const badge = logo?.nextElementSibling;
    return {
      id,
      viewBox: svg?.getAttribute('viewBox') ?? '',
      badge: !!badge && badge.classList.contains('agent-badge'),
      state: ['installed', 'missing', 'desktop', 'checking', 'update-available'].filter((c) => logo?.classList.contains(c)),
    };
  }))()`);
  check(
    "工具行:品牌图标是内联 SVG + 右下角状态角标(已判定 installed/missing/desktop)",
    logoInfo.length >= 11 && logoInfo.every((r) => r.viewBox && r.badge && r.state.length > 0),
    JSON.stringify(logoInfo.slice(0, 3)),
  );
  check(
    "工具接入:Agent 按名称顺序排序",
    await evaluate(`[...document.querySelectorAll('.tool')].map((t) => t.querySelector('.tool-name')?.textContent).join('|') === 'Claude Code|CodeBuddy|Codex|DeepSeek Harness (dsh)|Grok|Hermes|Oh My Pi|OpenCode|Pi agent|Reasonix|WorkBuddy'`),
  );
  check(
    "工具行:未安装的 Agent 图标置灰(grayscale)",
    await waitFor(`(() => { const l = document.getElementById('agent-dot-claude'); return l?.classList.contains('missing') && getComputedStyle(l).filter.includes('grayscale'); })()`),
  );
  const badgeVisual = await evaluate(`(() => {
    const logo = document.getElementById('agent-dot-claude');
    const badge = logo.nextElementSibling;
    const arrow = badge.querySelector('svg');
    const dot = getComputedStyle(badge);
    const before = { display: dot.display, bg: dot.backgroundColor };
    logo.classList.add('update-available');
    const after = { display: getComputedStyle(badge).display, bg: getComputedStyle(badge).backgroundColor, arrow: getComputedStyle(arrow).display };
    logo.classList.remove('update-available');
    return { before, after };
  })()`);
  const fitInfo = await evaluate(`(() => {
    const cb = document.querySelector('#tool-claude').closest('.card-body').getBoundingClientRect();
    const bad = [];
    let minLeftGap = Infinity, rowH = 0;
    for (const t of document.querySelectorAll('.tool')) {
      const logo = t.querySelector('.agent-logo').getBoundingClientRect();
      const row = t.getBoundingClientRect();
      minLeftGap = Math.min(minLeftGap, logo.left - cb.left);
      rowH = Math.round(row.height);
      if (logo.left < cb.left || logo.right > cb.right || logo.top < t.top || logo.bottom > t.bottom) bad.push(t.id);
    }
    return { bad, minLeftGap: Math.round(minLeftGap * 10) / 10, rowH, logoSize: Math.round(document.querySelector('.agent-logo').getBoundingClientRect().width) };
  })()`);
  check(
    "工具行:24px 品牌图标完整落在卡片内容区内(不被 overflow 裁切),行高 ≥36px",
    fitInfo.bad.length === 0 && fitInfo.minLeftGap >= 0 && fitInfo.logoSize === 24 && fitInfo.rowH >= 36,
    JSON.stringify(fitInfo),
  );
  check(
    "工具行:可升级时右下角变成橙色 ↑ 角标",
    badgeVisual.after.display === 'flex' && badgeVisual.after.arrow === 'block' && badgeVisual.after.bg !== badgeVisual.before.bg,
    JSON.stringify(badgeVisual),
  );
  check(
    "工具行:只保留「配置」一个行内主按钮,其余动作(同步/状态/详情/选模)收进「⋯」",
    await evaluate(`(() => {
      const g = document.querySelector('#tool-codex .action-grid');
      const inline = [...g.querySelectorAll('.btn')].filter((b) => !b.classList.contains('btn-more')).map((b) => b.textContent.trim());
      const menu = document.getElementById('menu-codex');
      const labels = [...menu.querySelectorAll('button')].map((b) => b.textContent.trim());
      return inline.length === 1 && inline[0] === '配置' && labels.includes('详情') && labels.includes('同步模型列表') && labels.includes('编辑配置文件') && labels.includes('选择可见模型');
    })()`),
  );
  check(
    "工具行:状态小标签反映配置一致性(检测完成后不是「检测中」)",
    await waitFor(`(() => { const p = document.getElementById('tool-status-codex'); return !!p && p.textContent !== '检测中' && (p.classList.contains('ok') || p.classList.contains('stale') || p.classList.contains('missing') || p.classList.contains('official')); })()`),
  );
  // 「?」悬浮说明分节展示(标题 + 短行,不再是一整段罗列)
  await evaluate(`(() => { const t = document.querySelector('.tools-title-right .help-tip'); t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); return true; })()`);
  check(
    "工具说明悬浮窗:分节展示(≥3 个小节标题 + 要点行)",
    await waitFor(`(() => { const p = document.querySelector('.tip-popup'); return !!p && p.querySelectorAll('.tip-sec-title').length >= 3 && p.textContent.includes('已接入') && p.textContent.includes('待更新'); })()`),
  );
  if (SHOT_DIR) await shot("tools-tip.png");
  await evaluate(`document.querySelector('.tools-title-right .help-tip').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
  await evaluate(`document.getElementById('btn-reasonix-more').click()`);
  check(
    "Reasonix「生成」收进更多菜单",
    await evaluate(`(() => {
      const m = document.getElementById('menu-reasonix');
      return m.classList.contains('open') && [...m.querySelectorAll('button')].some((b) => b.textContent === '生成鉴权 Token');
    })()`),
  );
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  // 信息密度:Codex 账号模式并入行内操作区;模型归属方一致时不重复打标签
  check("布局:Codex 账号模式在独立账号列", await evaluate(`!!document.querySelector('#codex-account-seg')?.closest('.tool-account-cell')`));
  check(
    "Codex 账号模式:radio 语义且选中项与配置一致",
    await evaluate(`(() => {
      const g = document.getElementById('codex-account-seg');
      return g?.getAttribute('role') === 'radiogroup' && g.querySelector('input[type=radio]:checked')?.value === 'custom';
    })()`),
  );
  check("模型列表:供应商列始终显示(table 对齐,值一致时也保留)", await evaluate(`document.querySelectorAll('#models-list .model-row-owner').length === 15`));

  // 「配置」超上限 → 自动弹选择框
  await evaluate(`document.getElementById('btn-codex-config').click()`);
  check("配置超上限:弹出可见模型选择框", await waitFor(`!!document.querySelector('.picker-row')`));
  const st = await evaluate(PICKER_STATE);
  check("标题与计数:x/8", st.title.includes("最多 8 个") && st.counter === "已选 8/8", `${st.title} / ${st.counter}`);
  const rows = await evaluate(PICKER_ROWS);
  check("候选=网关模型(已过滤 doubao)", rows.length === 15 && !rows.some((r) => r.id.includes("doubao")), `${rows.length} 行`);
  check("预选=既有可见集合,默认模型置首进入预选", eqSet(rows.filter((r) => r.checked).map((r) => r.id), EXPECTED_SEED) && rows.find((r) => r.id === "deepseek-v4-flash").isDefault);
  check("达上限后未勾选行禁用", rows.filter((r) => !r.checked).every((r) => r.disabled));
  check("确认按钮带计数", st.buttons.some((b) => b.text === "确认(8/8)" && !b.disabled));

  // 勾选交互
  await evaluate(TOGGLE_ROW("glm-5.3", false));
  const st2 = await evaluate(PICKER_STATE);
  const rows2 = await evaluate(PICKER_ROWS);
  check("取消勾选 → 7/8 且其余解禁", st2.counter === "已选 7/8" && rows2.filter((r) => !r.checked).every((r) => !r.disabled), st2.counter);
  await evaluate(TOGGLE_ROW("glm-5.3", true));
  check("勾回 → 8/8 且重新禁用", (await evaluate(PICKER_STATE)).counter === "已选 8/8" && (await evaluate(PICKER_ROWS)).filter((r) => !r.checked).every((r) => r.disabled));

  // 搜索过滤
  await evaluate(SET_FILTER("glm"));
  const rows3 = await evaluate(PICKER_ROWS);
  check("搜索过滤", rows3.length === 2 && rows3.every((r) => r.id.includes("glm")), rows3.map((r) => r.id).join(","));
  await evaluate(SET_FILTER(""));
  check("清空搜索恢复全部行", (await evaluate(PICKER_ROWS)).length === 15);

  // 确认 → 配置确认 → 写盘
  const writesBefore = await evaluate(`window.__MOCK__.writes.length`);
  await evaluate(CLICK_MODAL_BTN("确认("));
  await waitFor(`!document.querySelector('.picker-row')`);
  check("选择框关闭后接原确认框", (await evaluate(PICKER_STATE))?.buttons.some((b) => b.text === "确认"));
  await shot("confirm.png");
  await evaluate(CLICK_MODAL_BTN("确认"));
  await waitFor(`window.__MOCK__.writes.length > ${writesBefore}`);
  const written = await evaluate(MODELS_JSON);
  check("写盘:条目全保留,可见 8 / 隐藏 7", written.total === 15 && written.listed.length === 8 && written.hidden.length === 7);
  check("可见集合=用户选择", eqSet(written.listed, EXPECTED_SEED));
  check("隐藏条目保留完整元数据", written.hiddenHasMeta);
  check("旧工具/改名前的条目被接管(单一 description 前缀)", written.providers.length === 1 && written.providers[0] === "axon", JSON.stringify(written.providers));
  const cfgToml = await evaluate(`(() => {
    const t = window.__MOCK__.writes.filter(w => w.path.endsWith('.codex/config.toml')).map(w => w.content).pop() ?? '';
    return { hasProvider: t.includes('[model_providers.axon]'), model: (t.match(/^model = "(.*)"$/m) || [])[1] ?? '' };
  })()`);
  check("config.toml 一并写入(配置流程)", cfgToml.hasProvider);
  check("model 跟随 provider:旧网关模型不在新列表 → 改写为默认模型", cfgToml.model === "deepseek-v4-flash", cfgToml.model);
  check("日志说明 model 改写原因", (await evaluate(LOGS)).some((l) => l.includes("旧模型不在新网关模型列表")));
  const modelsLine = (await evaluate(LOGS)).find((l) => l.startsWith("models.json:")) ?? "";
  check("日志显示可见/隐藏与上限", modelsLine.includes("可见 8 / 隐藏 7") && modelsLine.includes("上限 8"), modelsLine);

  // 「选模型」主动改选 + ESC 取消
  await evaluate(`document.getElementById('btn-codex-models').click()`);
  check("「选模型」打开选择框", await waitFor(`!!document.querySelector('.picker-row')`));
  const rows5 = await evaluate(PICKER_ROWS);
  check("预选=当前 models.json 的可见集合", rows5.length === 15 && eqSet(rows5.filter((r) => r.checked).map((r) => r.id), EXPECTED_SEED));
  const writesBeforeEsc = await evaluate(`window.__MOCK__.writes.length`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  const writesAfterEsc = await evaluate(`window.__MOCK__.writes.slice(${writesBeforeEsc}).map((w) => w.path)`);
  check("ESC 关闭且不写盘", (await evaluate(`!document.querySelector('.picker-row')`)) && writesAfterEsc.length === 0, writesAfterEsc.join(" | "));
  await evaluate(`document.getElementById('btn-codex-detail').click()`);
  check(
    "详情弹窗:配置状态字段化展示(含状态行)",
    await waitFor(`[...document.querySelectorAll('.agent-detail-modal .status-row-val')].some(e => e.textContent.includes('条'))`),
  );
  check("详情弹窗:带结论徽标与原始输出折叠", await evaluate(`!!document.querySelector('.agent-detail-modal .status-badge') && !!document.querySelector('.agent-detail-modal details.status-raw pre')`));
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check("ESC 关闭详情弹窗", await waitFor(`!document.querySelector('.agent-detail-modal')`));

  // 不超上限:刷新不打扰
  const writesBeforeRefresh = await evaluate(`window.__MOCK__.writes.length`);
  await evaluate(`document.getElementById('btn-codex-refresh').click()`);
  await waitFor(`[...document.querySelectorAll('#output .log-block div')].some(d => d.textContent.includes('模型列表已是最新'))`);
  check("不超上限:刷新不弹框、不写盘", !(await evaluate(`!!document.querySelector('.picker-row')`)) && (await evaluate(`window.__MOCK__.writes.length`)) === writesBeforeRefresh);

  // 批量刷新
  await evaluate(`document.getElementById('btn-refresh-all-models').click()`);
  await waitFor(`[...document.querySelectorAll('#output .log-block div')].some(d => d.textContent.startsWith('- Codex:'))`);
  const batchLines = (await evaluate(LOGS)).filter((l) => l.startsWith("- "));
  check("批量刷新:Codex 无变化,其余各自跳过", batchLines.includes("- Codex: 无变化") && batchLines.length >= 6, batchLines.join(" | "));

  // 网关新增模型 → 再次触发
  await evaluate(`(() => { window.__MOCK__.gatewayModels.push('grok-5'); document.getElementById('btn-fetch').click(); return true; })()`);
  await waitFor(`document.getElementById('model-count')?.textContent === '16 个模型'`);
  await evaluate(`document.getElementById('btn-codex-refresh').click()`);
  check("新增模型导致超限:再次弹出", await waitFor(`!!document.querySelector('.picker-row')`));
  const rows8 = await evaluate(PICKER_ROWS);
  check("新模型未勾选且被上限禁用,既有 8 个保持预选",
    (await evaluate(PICKER_STATE)).counter === "已选 8/8" && eqSet(rows8.filter((r) => r.checked).map((r) => r.id), EXPECTED_SEED) && rows8.find((r) => r.id === "grok-5").disabled);
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(200);

  const F = (path) => `(window.__MOCK__.fs[${JSON.stringify(path)}] ?? '')`;

  // ---- 旧 provider 残留清理(目录条目 + config.toml 段) ----
  check("残留清理:旧 provider 的死模型条目已从目录移除", await evaluate(`!${F("/mock/home/.codex/models.json")}.includes('legacy-gw-model')`));
  check("残留清理:config.toml 里的残留 provider 段已移除", await evaluate(`!${F("/mock/home/.codex/config.toml")}.includes('[model_providers.gw-b]')`));
  check("残留清理:在售模型的旧前缀条目被接管而非删除", await evaluate(`(() => { const c = JSON.parse(${F("/mock/home/.codex/models.json")}); return c.models.some(m => m.slug === 'qwen3.7-plus' && (m.description || '').startsWith('axon: ')); })()`));
  check("残留清理:日志写明清理了哪些条目", (await evaluate(LOGS)).some((l) => l.includes("旧 provider 残留") && l.includes("gw-b")));

  // ---- Claude 卡片「配置」+ 备份去重(外部改过的文件才备份) ----
  const bakDelta = async () => ({
    codex: await evaluate(`window.__MOCK__.writes.filter(w => w.path.includes('config.toml.bak-')).length`),
    claude: await evaluate(`window.__MOCK__.writes.filter(w => w.path.includes('settings.json.bak-')).length`),
  });
  const bakBefore = await bakDelta();
  await evaluate(`document.getElementById('btn-claude-config').click()`);
  check("Claude「配置」打开模型映射弹窗", await waitFor(`!!document.querySelector('.claude-role-row')`));
  await shot("claude-mapping.png");
  await evaluate(CLICK_MODAL_BTN("生成配置"));
  await waitFor(`window.__MOCK__.writes.some(w => w.path.endsWith('/.claude/settings.json'))`);
  const bakAfter = await bakDelta();
  check(
    "备份去重:外部改过的文件才备份(Claude +1,Codex 不变)",
    bakAfter.claude === bakBefore.claude + 1 && bakAfter.codex === bakBefore.codex,
    JSON.stringify({ before: bakBefore, after: bakAfter }),
  );
  const bakAfterApply = await evaluate(`window.__MOCK__.backupWrites()`);

  // 截图:Claude 的还原弹窗(此时只有 1–2 条备份,比 Codex 的多条更像文档示例)
  if (SHOT_DIR) {
    await evaluate(`document.getElementById('btn-claude-restore').click()`);
    await waitFor(`[...document.querySelectorAll('.modal-row .modal-name')].some((x) => x.textContent.includes('.bak-'))`);
    await shot("restore.png");
    await evaluate(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); [...o.querySelectorAll('.modal-footer button')].find((b) => b.textContent === '关闭')?.click(); return true; })()`);
    await waitFor(`!document.querySelector('.modal-overlay')`);
  }

  // ---- 多 profile 配置:逐条保留,顶层字段投影激活项 ----
  check(
    "迁移:config.json 保留 profiles/activeProfileId,顶层字段投影激活项",
    await evaluate(`(() => {
      const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
      return Array.isArray(c.profiles) && c.profiles.length === 2
        && typeof c.activeProfileId === 'string'
        && c.provider === 'axon' && c.baseUrl === 'https://gw.example/v1' && c.apiKey === 'sk-test'
        && Array.isArray(c.knownProviders) && c.knownProviders.includes('axon')
        && c.codexAccount === 'custom';
    })()`),
  );

  // ---- Codex 账号模式:官方账号 / 自建网关(一键切换并应用 + 重启引导) ----
  const modelsBeforeOfficial = await evaluate(`JSON.parse(${F("/mock/home/.codex/models.json")}).models.length`);
  await evaluate(`(() => {
    window.__MOCK__.desktopClients = [{ kind: "chatgpt", name: "ChatGPT", pid: 1234, executable: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" }];
    window.__MOCK__.restarts = [];
    return true;
  })()`);
  await evaluate(`document.querySelector('#codex-account-seg .seg-item[data-mode="official"]').click()`);
  check("切换到官方账号:直接弹出简洁确认弹窗", await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.querySelector('h3')?.textContent === '切换到官方账号'; })()`));
  const officialSwitch = await evaluate(`(() => {
    const o = [...document.querySelectorAll('.modal-overlay')].pop();
    const warn = o.querySelector('.restart-required');
    return {
      text: o.textContent,
      warn: warn?.textContent ?? '',
      color: warn ? getComputedStyle(warn).color : '',
      weight: warn ? getComputedStyle(warn).fontWeight : '',
      facts: [...o.querySelectorAll('.mode-fact')].map((r) => r.textContent),
    };
  })()`);
  check(
    "切换弹窗:说明登录保留与模型保留,不堆配置细节",
    officialSwitch.facts.some((f) => f.includes('官方登录') && f.includes('保留，无需重新登录'))
      && officialSwitch.facts.some((f) => f.includes('自建模型列表') && f.includes('保留'))
      && !officialSwitch.text.includes('model_provider')
      && !officialSwitch.text.includes('model_catalog_json'),
    JSON.stringify(officialSwitch.facts),
  );
  check(
    "重启提示:红色加粗",
    /rgb\(220, 38, 38\)/.test(officialSwitch.color) && Number(officialSwitch.weight) >= 700,
    `${officialSwitch.color} / ${officialSwitch.weight}`,
  );
  if (SHOT_DIR) await shot("codex-switch.png");
  await evaluate(CLICK_MODAL_BTN("确认切换"));
  check("官方账号:代理开关隐藏", await waitFor(`document.getElementById('codex-proxy-wrap')?.hidden === true`));
  check(
    "切到官方账号:撤掉指向自建网关的 model_provider / 顶层 model / 目录",
    await waitFor(`(() => { const t = ${F("/mock/home/.codex/config.toml")}; return t.includes('model_provider = "openai"') && !t.includes('model_catalog_json') && !/^model = /m.test(t); })()`),
  );
  check("官方账号:provider 段保留(便于切回)", await evaluate(`${F("/mock/home/.codex/config.toml")}.includes('[model_providers.axon]')`));
  check(
    "官方账号:models.json 保留自建网关模型列表",
    await evaluate(`JSON.parse(${F("/mock/home/.codex/models.json")}).models.length === ${modelsBeforeOfficial}`),
  );
  check("官方账号:落盘记录模式", await evaluate(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).codexAccount === 'official'`));
  check("切换后直接弹出重启客户端弹窗", await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && !!o.querySelector('.restart-modal') && o.textContent.includes('检测到 ChatGPT 正在运行，需重启后生效'); })()`));
  const restartModal = await evaluate(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); const w = o.querySelector('.restart-required'); return { text: o.textContent, warn: w?.textContent ?? '', color: w ? getComputedStyle(w).color : '', weight: w ? getComputedStyle(w).fontWeight : '' }; })()`);
  check("重启弹窗:单行红字提示并引导立即重启", restartModal.warn === '检测到 ChatGPT 正在运行，需重启后生效' && restartModal.text.includes('立即重启') && /rgb\(220, 38, 38\)/.test(restartModal.color) && Number(restartModal.weight) >= 700, JSON.stringify(restartModal));
  if (SHOT_DIR) await shot("codex-restart.png");
  await evaluate(`document.getElementById('btn-restart-client').click()`);
  check("点击立即重启:调用桌面客户端重启命令", await waitFor(`window.__MOCK__.restarts.length === 1`));
  check("重启成功后弹窗关闭且无待重启角标", await waitFor(`!document.querySelector('.restart-modal') && document.getElementById('codex-restart-badge').style.display === 'none'`));
  await evaluate(`document.getElementById('btn-codex-detail').click()`);
  check("官方账号状态:详情弹窗徽标显示官方账号", await waitFor(`document.querySelector('.agent-detail-modal .status-badge')?.textContent === '官方账号'`));
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`!document.querySelector('.agent-detail-modal')`);

  await evaluate(`document.querySelector('#codex-account-seg .seg-item[data-mode="custom"]').click()`);
  check("切回自建网关:弹窗只说明官方登录保留", await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.querySelector('h3')?.textContent === '切换到自建网关' && o.textContent.includes('官方登录') && o.textContent.includes('保留，无需重新登录'); })()`));
  await evaluate(CLICK_MODAL_BTN("确认切换"));
  await sleep(700); // 切回要拉模型 + 可能弹可见集合选择
  if (await evaluate(`!!document.querySelector('.picker-row')`)) {
    await evaluate(CLICK_MODAL_BTN("确认("));
    await sleep(300);
  }
  check(
    "切回自建网关:provider 指向 / model / 目录全部写回(无需再点配置)",
    await waitFor(`(() => { const t = ${F("/mock/home/.codex/config.toml")}; return t.includes('model_provider = "axon"') && /^model = "/m.test(t) && t.includes('model_catalog_json'); })()`),
  );
  check("切回自建网关后直接弹出重启弹窗", await waitFor(`!!document.querySelector('.restart-modal')`));
  await evaluate(CLICK_MODAL_BTN("稍后"));
  check("选择稍后:保留待重启角标", await waitFor(`document.getElementById('codex-restart-badge').style.display !== 'none'`));
  await evaluate(`document.getElementById('codex-restart-badge').click()`);
  check("点击待重启角标:再次弹出重启弹窗", await waitFor(`!!document.querySelector('.restart-modal')`));
  await evaluate(`document.getElementById('btn-restart-client').click()`);
  check("再次立即重启:调用重启且角标消失", await waitFor(`window.__MOCK__.restarts.length === 2 && document.getElementById('codex-restart-badge').style.display === 'none'`));
  check("配置一致性:切回自建网关后「配置」不再高亮", await waitFor(`!document.getElementById('btn-codex-config').classList.contains('primary')`));
  check("自建网关:代理开关显示", await evaluate(`document.getElementById('codex-proxy-wrap')?.hidden === false`));
  await evaluate(`window.__MOCK__.desktopClients = []; true`);

  // ---- 行内代理开关:Codex(开关即改写已写入的端点) ----
  check(
    "Codex 代理开着时端点指向本机",
    await evaluate(`document.getElementById('chk-codex-proxy').checked && ${F("/mock/home/.codex/config.toml")}.includes('base_url = "http://localhost:17321/api/v1"')`),
  );
  await evaluate(`(() => { const c = document.getElementById('chk-codex-proxy'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check("关闭 Codex 代理需二次确认", await waitFor(`[...document.querySelectorAll('.modal-overlay')].some(o => o.textContent.includes('关闭 Codex 转换代理'))`));
  await evaluate(CLICK_MODAL_BTN("关闭"));
  check(
    "Codex 代理关闭:base_url 自动改回网关",
    await waitFor(`(() => { const t = ${F("/mock/home/.codex/config.toml")}; return t.includes('base_url = "https://gw.example/v1"') && !t.includes('localhost:17321'); })()`),
  );
  check("Codex 代理关闭:开关落盘", await evaluate(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).codexProxy.enabled === false`));
  await evaluate(`(() => { const c = document.getElementById('chk-codex-proxy'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check(
    "Codex 代理开启:base_url 自动改回本机",
    await waitFor(`(() => { const t = ${F("/mock/home/.codex/config.toml")}; return t.includes('base_url = "http://localhost:17321/api/v1"') && !t.includes('https://gw.example/v1'); })()`),
  );
  check("Codex 端点同步后「配置」不再高亮", await waitFor(`!document.getElementById('btn-codex-config').classList.contains('primary')`));

  // ---- 行内代理开关:Claude ----
  check("Claude 行有代理开关", await evaluate(`!!document.querySelector('#claude-proxy-wrap #chk-claude-proxy')`));
  await evaluate(`(() => { const c = document.getElementById('chk-claude-proxy'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check(
    "Claude 代理开启:ANTHROPIC_BASE_URL 指向本机",
    await waitFor(`JSON.parse(${F("/mock/home/.claude/settings.json")}).env.ANTHROPIC_BASE_URL === 'http://localhost:17322'`),
  );
  check("Claude 代理开启:开关落盘", await evaluate(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).claudeProxy.enabled === true`));
  await evaluate(`(() => { const c = document.getElementById('chk-claude-proxy'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check(
    "Claude 代理关闭:ANTHROPIC_BASE_URL 回到网关",
    await waitFor(`JSON.parse(${F("/mock/home/.claude/settings.json")}).env.ANTHROPIC_BASE_URL.startsWith('https://gw.example/api/anthropic')`),
  );

  // ---- 备份清理:自动备份保留最近 10 个,手动重命名的保留 ----
  await evaluate(`(() => {
    const fs = window.__MOCK__.fs;
    for (let i = 1; i <= 12; i++) fs['/mock/home/.codex/config.toml.bak-202608010000' + String(i).padStart(2, '0')] = 'old-' + i;
    fs['/mock/home/.codex/config.toml.bak-manual-keep'] = 'manual';
    return true;
  })()`);
  const autosBefore = await evaluate(`Object.keys(window.__MOCK__.fs).filter(p => p.startsWith('/mock/home/.codex/config.toml.bak-') && !p.endsWith('manual-keep')).length`);
  await evaluate(`document.getElementById('btn-codex-restore').click()`);
  check("还原弹窗列出备份", await waitFor(`[...document.querySelectorAll('.modal-row .modal-name')].some(x => x.textContent.includes('.bak-'))`));
  await evaluate(`[...document.querySelectorAll('.modal-footer button')].find(b => b.textContent === '清理自动备份').click()`);
  check(
    "清理确认框:只算超额自动备份",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('删除 ${autosBefore - 10} 个自动备份'); })()`),
    `autosBefore=${autosBefore}`,
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach(b => { if (b.textContent === '删除') b.click(); })`);
  await waitFor(`Object.keys(window.__MOCK__.fs).filter(p => p.startsWith('/mock/home/.codex/config.toml.bak-') && !p.endsWith('manual-keep')).length === 10`);
  check(
    "清理后:自动备份保留 10 个(删掉最旧的),手动重命名的备份保留",
    await evaluate(`!('/mock/home/.codex/config.toml.bak-20260801000001' in window.__MOCK__.fs) && ('/mock/home/.codex/config.toml.bak-manual-keep' in window.__MOCK__.fs)`),
  );

  // ---- 接入详情弹窗 ----
  await evaluate(`document.getElementById('btn-agent-inventory').click()`);
  check("接入详情弹窗打开", await waitFor(`[...document.querySelectorAll('.modal-overlay')].some(o => o.textContent.includes('接入详情'))`));
  check(
    "接入详情:每个 Agent 卡片带品牌图标",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); const cards = [...o.querySelectorAll('.inventory-agent')]; return cards.length > 0 && cards.every((c) => !!c.querySelector('.inventory-title-logo svg')); })()`),
  );
  check(
    "接入详情列出 Codex / Claude 与实际+期望 baseUrl",
    await waitFor(`(() => {
      const t = [...document.querySelectorAll('.modal-overlay')].pop()?.textContent || '';
      return t.includes('Codex') && t.includes('Claude Code') && t.includes('期望 baseUrl') && t.includes('.codex/config.toml');
    })()`),
  );
  await evaluate(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); [...o.querySelectorAll('.modal-footer button')].find(b => b.textContent === '关闭')?.click(); return true; })()`);
  check("接入详情关闭", await waitFor(`![...document.querySelectorAll('.modal-overlay')].some(o => o.textContent.includes('接入详情'))`));

  // ---- Agent 详情:配置文件编辑器(行号 + 保存前格式校验) ----
  await evaluate(`document.getElementById('btn-pi-edit').click()`);
  check(
    "详情:打开配置编辑器并显示行号",
    await waitFor(`!!document.querySelector('.cfg-editor-modal') && document.querySelector('.cfg-editor-gutter')`),
  );
  const writesBeforeBad = await evaluate(`window.__MOCK__.writes.length`);
  await evaluate(`(() => { const ta = document.querySelector('.cfg-editor-modal .cfg-code-editor'); ta.value = '{ broken: '; ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`[...document.querySelectorAll('.cfg-editor-modal .modal-footer .btn')].find((b) => b.textContent === '保存').click()`);
  check(
    "详情:非法 JSON 标红提示且不写盘",
    (await waitFor(`document.querySelector('.cfg-editor-modal .cfg-code-editor')?.classList.contains('invalid') && !document.querySelector('.cfg-editor-modal .cfg-editor-error')?.hidden`)) &&
      (await evaluate(`window.__MOCK__.writes.length`)) === writesBeforeBad,
  );
  await evaluate(`(() => { const ta = document.querySelector('.cfg-editor-modal .cfg-code-editor'); ta.value = '{"providers":{},"smoke":"ok"}'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`[...document.querySelectorAll('.cfg-editor-modal .modal-footer .btn')].find((b) => b.textContent === '保存').click()`);
  check("详情:合法内容保存成功", await waitFor(`${F("/mock/home/.pi/agent/models.json")}.includes('smoke')`));
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  // 截图:Codex 的 config.toml 编辑器(有真实内容与行号;Pi 的空文件不适合做文档示例)
  if (SHOT_DIR) {
    await evaluate(`document.getElementById('btn-codex-edit').click()`);
    await waitFor(`!!document.querySelector('.cfg-editor-modal') && document.querySelector('.cfg-editor-gutter')`);
    await shot("cfg-editor.png");
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`!document.querySelector('.cfg-editor-modal')`);
  }

  // ---- 调试模式:开关落盘 ----
  await evaluate(`(() => { const c = document.getElementById('chk-debug'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check("调试模式:开启并落盘", await waitFor(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).debug.enabled === true`));
  await evaluate(`(() => { const c = document.getElementById('chk-debug'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check("调试模式:关闭并落盘", await waitFor(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).debug.enabled === false`));

  // ---- 连接管理:多 profile 列表 + 切换 ----
  await evaluate(`document.getElementById('gw-chip').click()`);
  check("连接管理列出全部 profile", await waitFor(`document.querySelectorAll('.profile-row').length === 2`));
  await evaluate(`document.querySelectorAll('.profile-row')[1].click()`);
  await sleep(250);
  check("选中 profile 后详情表单切换", await evaluate(`document.getElementById('input-base').value === 'https://gw2.example/v1'`));
  await evaluate(`document.getElementById('btn-save').click()`);
  check("保存并验证连接:切换当前连接", await waitFor(`document.getElementById('gw-name').textContent === '测试网关 B'`));
  const cfgProfiles = await evaluate(`(() => { const c = JSON.parse(${F("/mock/home/.config/axon/config.json")}); return { active: c.activeProfileId, n: c.profiles.length }; })()`);
  check("activeProfileId 落盘且 profile 全保留", cfgProfiles.active === "p2" && cfgProfiles.n === 2, JSON.stringify(cfgProfiles));
  await evaluate(`document.getElementById('btn-profile-close').click()`);
  check("关闭后表单回到 hidden host", await waitFor(`document.getElementById('conn-panel').hidden && document.getElementById('conn-panel').parentElement.id === 'conn-host'`));

  // ---- 「详情」弹窗:配置状态 + 已配置模型增删改(删除/保存二次确认) ----
  await evaluate(`document.getElementById('btn-codex-detail').click()`);
  check(
    "详情弹窗:显示配置状态(结论 + 端点,详细字段折叠)",
    await waitFor(`(() => {
      const m = document.querySelector('.agent-detail-modal');
      if (!m) return false;
      const detail = m.querySelector('details.agent-status-detail');
      const t = m.textContent;
      return !!m.querySelector('.status-badge') && !!detail && !!detail.querySelector('.status-rows') && !detail.open && t.includes('配置状态') && t.includes('接口');
    })()`),
  );
  check("详情弹窗:状态区有分割线与模型工具条", await evaluate(`!!document.querySelector('.agent-detail-modal .agent-divider') && !!document.querySelector('.agent-detail-modal .agent-models-head')`));
  await evaluate(`document.querySelector('.agent-detail-modal details.agent-status-detail > summary').click()`);
  check("详细状态可展开", await evaluate(`document.querySelector('.agent-detail-modal details.agent-status-detail')?.open === true`));
  await evaluate(`document.querySelector('.agent-detail-modal details.agent-status-detail > summary').click()`);
  check(
    "模型工具条固定在详情弹窗的模型列表上方(不在滚动容器内)",
    await evaluate(`(() => {
      const h = document.querySelector('.agent-detail-modal .agent-models-head');
      const l = document.getElementById('agent-detail-models');
      return !!h && !!l && !l.contains(h) && (h.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    })()`),
  );
  if (SHOT_DIR) await shot("agent-detail.png");
  const detailRowsBefore = await evaluate(`document.querySelectorAll('#agent-detail-models .model-row').length`);
  await evaluate(`(() => {
    const i = document.querySelector('.model-add-input'); i.value = 'smoke-added-model';
    [...document.querySelectorAll('.agent-models-tools .btn')].find((b) => b.textContent === '添加').click();
    return true;
  })()`);
  const addState = await evaluate(`(() => ({
    rows: document.querySelectorAll('#agent-detail-models .model-row').length,
    tools: !!document.querySelector('.agent-models-tools'),
    modal: !!document.querySelector('.agent-detail-modal'),
    fsHas: ${F("/mock/home/.codex/models.json")}.includes('smoke-added-model'),
  }))()`);
  check(
    "模型:添加进入草稿(未写盘)",
    addState.rows === detailRowsBefore + 1 && !addState.fsHas,
    JSON.stringify({ detailRowsBefore, ...addState }),
  );
  await evaluate(`[...document.querySelectorAll('.agent-models-tools .btn')].find((b) => b.textContent === '保存').click()`);
  check(
    "模型:保存前二次确认",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('保存 Codex 的模型列表'); })()`),
  );
  check(
    "确认弹窗结构化:标题 + 要点列表",
    await evaluate(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o.querySelector('.confirm-title') && o.querySelectorAll('.confirm-list li').length > 0; })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '保存') b.click(); })`);
  check("模型:确认后写入配置", await waitFor(`${F("/mock/home/.codex/models.json")}.includes('smoke-added-model')`));
  // Codex 有可见上限:新条目可能以 visibility=hide 写入(不在详情列表),删一条可见模型来验证删除/保存
  const delId = await evaluate(`document.querySelector('#agent-detail-models .model-row-id')?.textContent`);
  await evaluate(`(() => {
    const r = [...document.querySelectorAll('#agent-detail-models .model-row')].find((x) => x.querySelector('.model-row-id')?.textContent === ${JSON.stringify(delId)});
    r.querySelector('.model-row-del').click();
    return true;
  })()`);
  check(
    "模型:删除前二次确认",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('移除「${delId}」'); })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '移除') b.click(); })`);
  check(
    "模型:删除只改草稿",
    (await evaluate(`![...document.querySelectorAll('#agent-detail-models .model-row-id')].some((x) => x.textContent === ${JSON.stringify(delId)})`)) &&
      (await evaluate(`${F("/mock/home/.codex/models.json")}.includes(${JSON.stringify(delId)})`)),
  );
  await evaluate(`[...document.querySelectorAll('.agent-models-tools .btn')].find((b) => b.textContent === '保存').click()`);
  await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('保存 Codex 的模型列表'); })()`);
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '保存') b.click(); })`);
  check(
    "模型:再次保存后从配置移除",
    await waitFor(`(() => { const c = JSON.parse(${F("/mock/home/.codex/models.json")}); return !c.models.some((m) => m.slug === ${JSON.stringify(delId)}); })()`),
  );
  // 详情弹窗底部「编辑配置文件」:关闭详情、打开配置文件编辑器
  await evaluate(`[...document.querySelectorAll('.agent-detail-modal .modal-footer button')].find((b) => b.textContent === '编辑配置文件')?.click()`);
  check("详情弹窗「编辑配置文件」打开配置文件编辑器", await waitFor(`!!document.querySelector('.cfg-editor-modal')`));
  await evaluate(`[...document.querySelectorAll('.cfg-editor-modal .modal-footer button')].find((b) => b.textContent === '关闭')?.click()`);
  await waitFor(`!document.querySelector('.cfg-editor-modal')`);
  check("打开编辑器后详情弹窗已关闭", await evaluate(`!document.querySelector('.agent-detail-modal')`));

  // ---- MCP 工具:内置搜索服务(无需 npm/Node)+ 写入/移除 + 悬停说明 ----
  check("MCP 卡片:列出 10 个可写入的客户端", await waitFor(`document.querySelectorAll('#mcp-agents .mcp-chip').length === 10`));
  check(
    "MCP:内置服务不再有 npm 安装按钮与包状态",
    await evaluate(`!document.getElementById('btn-mcp-install') && !document.getElementById('mcp-pkg-state') && document.getElementById('mcp-server').textContent.includes('内置搜索服务')`),
  );
  await evaluate(`(() => { const t = document.querySelector('#mcp-card .help-tip'); t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); return true; })()`);
  check(
    "MCP 悬停提示:说明用途与动机(含 web_search / 网关 422)",
    await waitFor(`(() => { const p = document.querySelector('.tip-popup.tip-wide'); return !!p && p.textContent.includes('web_search') && p.textContent.includes('422'); })()`),
  );
  if (SHOT_DIR) await shot("mcp-tip.png");
  await evaluate(`document.querySelector('#mcp-card .help-tip').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
  if (SHOT_DIR) await shot("mcp.png");

  // 直接写入:command 指向 app 自身,args 为 --mcp-search(不经过任何安装确认)
  await evaluate(`document.getElementById('mcp-chip-codex').click()`);
  check(
    "MCP 写入 Codex:出现 mcp_servers 条目、app 路径与 --mcp-search",
    await waitFor(
      `${F("/mock/home/.codex/config.toml")}.includes('[mcp_servers.deepseek-search]') && ${F("/mock/home/.codex/config.toml")}.includes('command = "/mock/Axon.app/Contents/MacOS/Axon"') && ${F("/mock/home/.codex/config.toml")}.includes('args = ["--mcp-search"]') && ${F("/mock/home/.codex/config.toml")}.includes('DEEPSEEK_FETCH_API_BASE_URL')`,
    ),
  );
  check("MCP 写入 Codex:芯片变为已接入", await waitFor(`document.getElementById('mcp-chip-codex').classList.contains('ok')`));
  if (SHOT_DIR) await shot("mcp-written.png");
  check("MCP 写入 Codex:既有 provider 配置未被破坏", await evaluate(`${F("/mock/home/.codex/config.toml")}.includes('[model_providers.axon]')`));

  // dsh:MCP 走 cordis.patch.yml 的 insert 补丁(模型配置仍走 settings.yaml)
  await evaluate(`document.getElementById('mcp-chip-dsh').click()`);
  check(
    "MCP 写入 dsh:patch 层出现 dsh-mcp-client 实例",
    await waitFor(`${F("/mock/home/.dsh/cordis.patch.yml")}.includes('deepseek-search-mcp') && ${F("/mock/home/.dsh/cordis.patch.yml")}.includes('@deepseek-ai/dsh-mcp-client')`),
  );
  check("MCP 写入 dsh:芯片变为已接入", await waitFor(`document.getElementById('mcp-chip-dsh').classList.contains('ok')`));

  // WorkBuddy / CodeBuddy:WorkBuddy 桌面端读 ~/.workbuddy/mcp.json,CodeBuddy CLI 读带点的 ~/.codebuddy/.mcp.json
  await evaluate(`document.getElementById('mcp-chip-codebuddy').click()`);
  check(
    "MCP 写入 CodeBuddy:~/.codebuddy/.mcp.json 出现条目(type=stdio)",
    await waitFor(`(() => { const t = ${F("/mock/home/.codebuddy/.mcp.json")}; if (!t) return false; const d = JSON.parse(t); return d.mcpServers?.['deepseek-search']?.type === 'stdio' && d.mcpServers['deepseek-search'].command === '/mock/Axon.app/Contents/MacOS/Axon' && d.mcpServers['deepseek-search'].args?.[0] === '--mcp-search' && d.mcpServers['deepseek-search'].env.DEEPSEEK_API_KEY === 'sk-backup'; })()`),
  );

  await evaluate(`document.getElementById('btn-mcp-remove').click()`);
  check(
    "MCP 移除:二次确认",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('deepseek-search'); })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '移除') b.click(); })`);
  check(
    "MCP 移除:条目消失、芯片回到未写入",
    await waitFor(`!${F("/mock/home/.codex/config.toml")}.includes('[mcp_servers.deepseek-search]') && document.getElementById('mcp-chip-codex').classList.contains('missing')`),
  );

  // ---- MCP 文生图(axon-image):与联网搜索并列的第二行 ----
  check("MCP 卡片:文生图同样列出 10 个客户端", await waitFor(`document.querySelectorAll('#mcp-image-agents .mcp-chip').length === 10`));
  check(
    "MCP 文生图:行内有内置生图服务与 generate_image 说明",
    await evaluate(`(() => { const t = document.getElementById('mcp-image-server').textContent; return t.includes('文生图') && t.includes('内置生图服务') && t.includes('generate_image'); })()`),
  );
  await evaluate(`document.getElementById('mcp-image-chip-codex').click()`);
  check(
    "MCP 文生图写入 Codex:出现 mcp_servers.axon-image、--mcp-image、tool_timeout_sec 与 env",
    await waitFor(
      `${F("/mock/home/.codex/config.toml")}.includes('[mcp_servers.axon-image]') && ${F("/mock/home/.codex/config.toml")}.includes('args = ["--mcp-image"]') && ${F("/mock/home/.codex/config.toml")}.includes('tool_timeout_sec = 300') && ${F("/mock/home/.codex/config.toml")}.includes('AXON_IMAGE_API_BASE_URL')`,
    ),
  );
  check("MCP 文生图写入 Codex:芯片变为已接入", await waitFor(`document.getElementById('mcp-image-chip-codex').classList.contains('ok')`));
  check("MCP 文生图写入 Codex:既有 provider 配置未被破坏", await evaluate(`${F("/mock/home/.codex/config.toml")}.includes('[model_providers.axon]')`));

  await evaluate(`document.getElementById('btn-mcp-image-remove').click()`);
  check(
    "MCP 文生图移除:二次确认提到 axon-image",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('axon-image'); })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '移除') b.click(); })`);
  check(
    "MCP 文生图移除:条目消失、芯片回到未写入",
    await waitFor(`!${F("/mock/home/.codex/config.toml")}.includes('[mcp_servers.axon-image]') && document.getElementById('mcp-image-chip-codex').classList.contains('missing')`),
  );

  // ---- Claude settings.json 非严格 JSON:客户端会整份跳过,状态里必须说清楚 ----
  await evaluate(`(() => { window.__MOCK__.fs['/mock/home/.claude/settings.json'] = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://localhost:17322', ANTHROPIC_AUTH_TOKEN: 'sk-test' } }).replace(/}$/, ',\\n}'); return true; })()`);
  await evaluate(`document.getElementById('btn-claude-detail').click()`);
  check(
    "Claude:settings.json 含尾逗号时详情弹窗里提示「整份跳过」",
    await waitFor(`(() => { const p = document.querySelector('.agent-detail-modal'); return !!p && p.textContent.includes('整份跳过') && !!p.querySelector('.status-summary-warn'); })()`),
  );
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`!document.querySelector('.agent-detail-modal')`);

  // ---- 日志视图:普通(人话)/ 原始(终端),选择落盘 ----
  await evaluate(`document.querySelectorAll('#log-view .log-view-btn')[0].click()`);
  check(
    "日志视图:切到「普通」后为翻译视图",
    await waitFor(`!document.getElementById('output').classList.contains('raw') && !!document.querySelector('#output .log-block.log-normal')`),
  );
  check(
    "日志视图:普通模式按要求分组(标题或条目)",
    await evaluate(`(() => { const b = document.querySelector('#output .log-block.log-normal'); return !!b && (!!b.querySelector('.log-normal-title') || !!b.querySelector('.log-normal-items li')); })()`),
  );
  check(
    "日志视图:普通模式把已知日志翻译成人话(含「配置文件」或「已备份」)",
    await evaluate(`document.getElementById('output').textContent.includes('配置文件') || document.getElementById('output').textContent.includes('已备份')`),
  );
  check("日志视图:选择落盘(normal)", await waitFor(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).logView === 'normal'`));
  if (SHOT_DIR) await shot("log-normal.png");
  await evaluate(`document.querySelectorAll('#log-view .log-view-btn')[1].click()`);
  check(
    "日志视图:切回「原始」为终端样式且显示完整原文",
    await waitFor(`document.getElementById('output').classList.contains('raw') && [...document.querySelectorAll('#output .log-block.log-info div')].some((d) => d.textContent.includes('- Codex:'))`),
  );
  check("日志视图:选择落盘(raw)", await waitFor(`JSON.parse(${F("/mock/home/.config/axon/config.json")}).logView === 'raw'`));

  // ---- 运行日志弹窗:设置菜单「运行日志」打开;节点从 hidden host 移入弹窗,关闭时移回 ----
  check(
    "运行日志:关闭状态下节点在 hidden host(主界面不常驻)",
    await evaluate(`!document.querySelector('.log-modal') && document.getElementById('log-host').hidden === true && document.getElementById('output').parentElement.id === 'log-host'`),
  );
  await evaluate(`document.getElementById('btn-settings').click()`);
  await waitFor(`document.getElementById('settings-pop').classList.contains('open')`);
  await evaluate(`document.getElementById('btn-open-log').click()`);
  check(
    "运行日志弹窗:点设置菜单「运行日志」打开,日志节点移入弹窗",
    await waitFor(`(() => { const m = document.querySelector('.log-modal'); return !!m && m.contains(document.getElementById('output')) && m.contains(document.getElementById('log-view')) && document.querySelectorAll('.log-modal #output .log-block').length > 0; })()`),
  );
  check("运行日志弹窗:设置菜单打开日志后自动收起", await evaluate(`!document.getElementById('settings-pop').classList.contains('open')`));
  if (SHOT_DIR) await shot("log-modal.png");
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check(
    "ESC 关闭运行日志弹窗:节点移回 hidden host,日志内容保留",
    await waitFor(`!document.querySelector('.log-modal') && document.getElementById('output').parentElement.id === 'log-host' && document.getElementById('log-host').hidden === true && document.querySelectorAll('#output .log-block').length > 0`),
  );

  // ---- 右上角设置菜单:调试开关从 header 收进设置弹层 ----
  check(
    "header:不再直接暴露调试开关(收进设置菜单)",
    await evaluate(`![...document.querySelectorAll('.header-right .proxy-title')].some((t) => t.textContent === '调试') && !!document.getElementById('btn-settings')`),
  );
  await evaluate(`document.getElementById('btn-settings').click()`);
  check(
    "设置菜单:点开后显示调试接口开关",
    await waitFor(`document.getElementById('settings-pop').classList.contains('open') && !!document.querySelector('#settings-pop #chk-debug')`),
  );
  if (SHOT_DIR) await shot("settings.png");
  await evaluate(`document.body.click()`);
  check("设置菜单:点外部关闭", await waitFor(`!document.getElementById('settings-pop').classList.contains('open')`));

  // ---- 顶部连接管理按钮外观 + 端点折叠区/显示名/ChatGPT 兼容端点 ----
  const chipShape = await evaluate(`(() => {
    const b = document.getElementById('gw-chip');
    const st = getComputedStyle(b);
    return {
      border: parseFloat(st.borderTopWidth),
      background: st.backgroundColor,
      cursor: st.cursor,
      caret: !!b.querySelector('.gw-chip-caret'),
    };
  })()`);
  check(
    "顶部连接管理按钮:有边框/背景/可点击指针与下拉标记",
    chipShape.border >= 1 && chipShape.background !== 'rgba(0, 0, 0, 0)' && chipShape.cursor === 'pointer' && chipShape.caret,
    JSON.stringify(chipShape),
  );

  await evaluate(`document.getElementById('gw-chip').click()`);
  check("连接管理弹窗打开", await waitFor(`document.querySelectorAll('.profile-row').length === 2`));
  const endpointDefaults = await evaluate(`[...document.querySelectorAll('#conn-panel details.endpoint-section')].map(d => ({
    title: d.querySelector('.endpoint-summary-title')?.textContent ?? '',
    open: d.open,
    dotHidden: d.querySelector('.endpoint-dot')?.hidden,
  }))`);
  check(
    "连接管理:Anthropic / ChatGPT 兼容端点默认折叠,无值不显示绿点",
    endpointDefaults.length === 2
      && endpointDefaults.every(d => d.open === false && d.dotHidden === true)
      && endpointDefaults[0].title === "Anthropic 端点"
      && endpointDefaults[1].title === "ChatGPT 兼容端点",
    JSON.stringify(endpointDefaults),
  );

  await evaluate(`document.getElementById('btn-profile-new').click()`);
  const displayDefaults = await evaluate(`(() => {
    const d = document.getElementById('input-display');
    const p = document.getElementById('input-provider');
    return {
      label: d.closest('label')?.querySelector('.field-label')?.textContent ?? '',
      value: d.value,
      placeholder: d.placeholder,
      provider: p.value,
    };
  })()`);
  check(
    "新建连接:显示名默认留空,placeholder 继承 Provider 名,label 为「显示名」",
    displayDefaults.label === "显示名" && displayDefaults.value === "" && displayDefaults.placeholder === displayDefaults.provider,
    JSON.stringify(displayDefaults),
  );
  await evaluate(`(() => {
    const p = document.getElementById('input-provider');
    p.value = 'gptgw';
    p.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  check(
    "显示名 placeholder 随 Provider 名同步",
    await evaluate(`document.getElementById('input-display').placeholder === 'gptgw'`),
  );

  await evaluate(`(() => {
    document.getElementById('input-base').value = 'https://base.example/v1';
    document.getElementById('input-key').value = 'sk-new';
    document.querySelector('details[data-endpoint="input-anthropic"] summary').click();
    document.querySelector('details[data-endpoint="input-chatgpt"] summary').click();
    const a = document.getElementById('input-anthropic');
    a.value = 'https://base.example/api/anthropic';
    a.dispatchEvent(new Event('input', { bubbles: true }));
    const c = document.getElementById('input-chatgpt');
    c.value = 'https://chatgpt.example/v1';
    c.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const endpointTyped = await evaluate(`(() => ({
    open: [...document.querySelectorAll('#conn-panel details.endpoint-section')].every(d => d.open),
    dots: [...document.querySelectorAll('#conn-panel .endpoint-dot')].map(d => d.hidden),
  }))()`);
  check(
    "端点折叠区可点击展开,有值后显示绿点",
    endpointTyped.open && endpointTyped.dots.length === 2 && endpointTyped.dots.every(v => v === false),
    JSON.stringify(endpointTyped),
  );

  await evaluate(`document.getElementById('btn-save').click()`);
  check(
    "显示名留空时:顶部显示名回落到 Provider 名",
    await waitFor(`document.getElementById('gw-name').textContent === 'gptgw'`),
    await evaluate(`document.getElementById('gw-name').textContent`),
  );
  const savedNewProfile = await evaluate(`(() => {
    const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
    const p = c.profiles.find(x => x.id === c.activeProfileId);
    return { displayName: p?.displayName, chatgptBaseUrl: p?.chatgptBaseUrl, anthropicBaseUrl: p?.anthropicBaseUrl };
  })()`);
  check(
    "连接管理:显示名留空落盘,两个端点的值写入 profile",
    savedNewProfile.displayName === ""
      && savedNewProfile.chatgptBaseUrl === "https://chatgpt.example/v1"
      && savedNewProfile.anthropicBaseUrl === "https://base.example/api/anthropic",
    JSON.stringify(savedNewProfile),
  );
  await evaluate(`document.getElementById('btn-profile-close').click()`);
  await waitFor(`document.getElementById('conn-panel').hidden`);

  // ---- 配置 Codex:端点选择弹窗,默认优先 ChatGPT 兼容端点;也可切回 Base URL ----
  await evaluate(`document.getElementById('btn-codex-config').click()`);
  check("配置 Codex:超上限先弹可见模型选择框", await waitFor(`!!document.querySelector('.picker-row')`));
  await evaluate(CLICK_MODAL_BTN("确认("));
  check("配置 Codex:随后弹出端点选择弹窗", await waitFor(`!!document.querySelector('.codex-config-modal')`));
  const endpointChoice = await evaluate(`(() => ({
    title: document.querySelector('.codex-config-modal h3')?.textContent ?? '',
    options: [...document.querySelectorAll('.codex-endpoint-option')].map(o => ({
      value: o.querySelector('input')?.value,
      checked: o.querySelector('input')?.checked,
      disabled: o.querySelector('input')?.disabled,
      selected: o.classList.contains('selected'),
      title: o.querySelector('.codex-endpoint-title')?.textContent,
      url: o.querySelector('.codex-endpoint-url')?.textContent,
    })),
  }))()`);
  check(
    "Codex 端点弹窗:有 ChatGPT 兼容端点时默认选中它",
    endpointChoice.title === "配置 Codex"
      && endpointChoice.options.length === 2
      && endpointChoice.options[0].value === "chatgpt"
      && endpointChoice.options[0].checked === true
      && endpointChoice.options[0].selected === true
      && endpointChoice.options[0].url === "https://chatgpt.example/v1"
      && endpointChoice.options[1].value === "base"
      && endpointChoice.options[1].checked === false,
    JSON.stringify(endpointChoice),
  );
  await evaluate(`document.getElementById('btn-codex-endpoint-ok').click()`);
  check(
    "选择 ChatGPT 兼容端点:Codex config.toml 的 base_url 写入该端点(未经本机代理)",
    await waitFor(`(() => {
      const t = ${F("/mock/home/.codex/config.toml")};
      return t.includes('base_url = "https://chatgpt.example/v1"') && !t.includes('http://localhost:17321/api/v1');
    })()`),
  );
  const afterChatgpt = await evaluate(`(() => {
    const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
    const p = c.profiles.find(x => x.id === c.activeProfileId);
    return {
      source: p?.codexBaseUrlSource,
      proxyHidden: document.getElementById('codex-proxy-wrap')?.hidden,
      chatgptBaseUrl: p?.chatgptBaseUrl,
    };
  })()`);
  check(
    "ChatGPT 兼容端点:来源落盘,Codex 代理开关隐藏",
    afterChatgpt.source === "chatgpt" && afterChatgpt.chatgptBaseUrl === "https://chatgpt.example/v1" && afterChatgpt.proxyHidden === true,
    JSON.stringify(afterChatgpt),
  );
  check("日志说明 Codex 走 ChatGPT 兼容端点直连", (await evaluate(LOGS)).some((l) => l.includes("ChatGPT 兼容端点") && l.includes("直连")));

  // 再次配置:切回 Base URL,沿用本机转换代理
  await evaluate(`document.getElementById('btn-codex-config').click()`);
  check("再次配置 Codex:直接进入端点选择弹窗", await waitFor(`!!document.querySelector('.codex-config-modal')`));
  await evaluate(`(() => { const r = document.querySelector('input[name="codex-base-source"][value="base"]'); r.click(); return true; })()`);
  check(
    "Codex 端点弹窗:可改选 Base URL",
    await evaluate(`document.querySelector('input[name="codex-base-source"][value="base"]').checked === true && document.querySelector('input[name="codex-base-source"][value="base"]').closest('.codex-endpoint-option').classList.contains('selected')`),
  );
  await evaluate(`document.getElementById('btn-codex-endpoint-ok').click()`);
  check(
    "选择 Base URL:Codex 端点恢复本机转换代理",
    await waitFor(`(() => {
      const t = ${F("/mock/home/.codex/config.toml")};
      return t.includes('base_url = "http://localhost:17321/api/v1"') && !t.includes('https://chatgpt.example/v1');
    })()`),
  );
  const afterBase = await evaluate(`(() => {
    const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
    const p = c.profiles.find(x => x.id === c.activeProfileId);
    return { source: p?.codexBaseUrlSource, proxyHidden: document.getElementById('codex-proxy-wrap')?.hidden };
  })()`);
  check(
    "选择 Base URL:来源落盘且 Codex 代理开关恢复显示",
    afterBase.source === "base" && afterBase.proxyHidden === false,
    JSON.stringify(afterBase),
  );

  // ---- 连接管理:「连接并保存」+「保存」合并为单个「保存」;重复配置提示合并;读取已安装 Agent 配置 ----
  await evaluate(`document.getElementById('gw-chip').click()`);
  check("连接管理弹窗打开(3 套配置)", await waitFor(`document.querySelectorAll('.profile-row').length === 3`));
  const connButtons = await evaluate(`[...document.querySelectorAll('#conn-panel .conn-actions button')].map(b => ({ id: b.id, text: b.textContent }))`);
  check(
    "连接管理:合并为单个「保存」按钮(不再有单独的连接并保存)",
    connButtons.length === 3 && connButtons[0].id === 'btn-save' && connButtons[0].text === '保存' && !connButtons.some(b => b.id === 'btn-test'),
    JSON.stringify(connButtons),
  );

  // 新建配置:同 Base URL + 同 API Key(与 p1 测试网关 A 相同,名称/显示名都不同;末尾斜杠也要归一) → 保存时提示重复并合并
  await evaluate(`document.getElementById('btn-profile-new').click()`);
  await evaluate(`(() => {
    document.getElementById('input-provider').value = 'dup-name';
    document.getElementById('input-display').value = '重复名';
    document.getElementById('input-base').value = 'https://gw.example/v1/';
    document.getElementById('input-key').value = 'sk-test';
    const a = document.getElementById('input-anthropic');
    a.value = 'https://gw.example/api/anthropic';
    a.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await evaluate(`document.getElementById('btn-save').click()`);
  check(
    "保存重复配置:弹出合并确认(指出与已有配置「测试网关 A」重复)",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('相同 Base URL 与 API Key') && o.textContent.includes('测试网关 A'); })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '合并') b.click(); })`);
  check(
    "合并重复配置:只保留一条,当前连接切到已有配置并补全端点",
    await waitFor(`(() => {
      const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
      const p = c.profiles.find(x => x.id === c.activeProfileId);
      return c.profiles.length === 3 && c.activeProfileId === 'p1' && p?.provider === 'axon' && p?.anthropicBaseUrl === 'https://gw.example/api/anthropic' && document.getElementById('gw-name').textContent === '测试网关 A';
    })()`),
  );

  // 读取已安装 Agent 配置:Claude 的 anthropic 端点与 Codex 的 base_url 反推端点;重复合并进 p1;新建 gw-b;跳过本机代理地址
  // 先把 mock 的 Agent 配置重置成已知形态(前面的测试改写过 claude settings / codex config)
  await evaluate(`(() => {
    const fs = window.__MOCK__.fs;
    fs['/mock/home/.claude/settings.json'] = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-test' } }, null, 2) + '\\n';
    fs['/mock/home/.codex/config.toml'] = [
      'model_provider = "gw-b"',
      '',
      '[model_providers.gw-b]',
      'name = "gw-b"',
      'base_url = "https://old.example/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'experimental_bearer_token = "sk-old"',
      '',
      '[model_providers.axon]',
      'name = "axon"',
      'base_url = "http://localhost:17321/api/v1"',
      'experimental_bearer_token = "sk-test"',
    ].join('\\n') + '\\n';
    return true;
  })()`);
  await evaluate(`document.getElementById('btn-profile-import').click()`);
  check(
    "读取已安装 Agent 配置:二次确认列出候选(gw-b 与 Claude 的 anthropic 端点)",
    await waitFor(`(() => { const o = [...document.querySelectorAll('.modal-overlay')].pop(); return !!o && o.textContent.includes('从已安装 Agent 读取到') && o.textContent.includes('gw-b') && o.textContent.includes('https://old.example/v1') && o.textContent.includes('Anthropic 端点') && o.textContent.includes('合并进该配置'); })()`),
  );
  await evaluate(`[...document.querySelectorAll('.modal-overlay')].pop().querySelectorAll('.modal-footer button').forEach((b) => { if (b.textContent === '导入并保存') b.click(); })`);
  check("导入后配置列表增加到 4", await waitFor(`document.querySelectorAll('.profile-row').length === 4`));
  const afterImport = await evaluate(`(() => {
    const c = JSON.parse(${F("/mock/home/.config/axon/config.json")});
    const gw = c.profiles.find(x => x.provider === 'gw-b');
    return {
      n: c.profiles.length,
      active: c.activeProfileId,
      hasProxyUrl: c.profiles.some(p => p.baseUrl.includes('localhost:17')),
      gw: gw ? { baseUrl: gw.baseUrl, apiKey: gw.apiKey, anthropicBaseUrl: gw.anthropicBaseUrl, chatgptBaseUrl: gw.chatgptBaseUrl, displayName: gw.displayName } : null,
    };
  })()`);
  check(
    "导入已安装 Agent 配置:新建 gw-b 并反推 Anthropic / ChatGPT 兼容端点,不切换当前连接,跳过本机代理地址",
    afterImport.n === 4
      && afterImport.active === "p1"
      && afterImport.hasProxyUrl === false
      && afterImport.gw
      && afterImport.gw.baseUrl === "https://old.example/v1"
      && afterImport.gw.apiKey === "sk-old"
      && afterImport.gw.anthropicBaseUrl === "https://old.example/api/anthropic"
      && afterImport.gw.chatgptBaseUrl === "https://old.example/v1"
      && afterImport.gw.displayName === "",
    JSON.stringify(afterImport),
  );
  await evaluate(`document.getElementById('btn-profile-close').click()`);
  await waitFor(`document.getElementById('conn-panel').hidden`);

  // 关闭弹窗放弃未保存的编辑(不再静默保存未验证的配置)
  await evaluate(`document.getElementById('gw-chip').click()`);
  await waitFor(`document.querySelectorAll('.profile-row').length === 4`);
  await evaluate(`document.getElementById('btn-profile-new').click()`);
  await evaluate(`(() => { document.getElementById('input-provider').value = 'tmp-name'; document.getElementById('input-base').value = 'https://tmp.example/v1'; document.getElementById('input-key').value = 'sk-tmp'; return true; })()`);
  await evaluate(`document.getElementById('btn-profile-close').click()`);
  await waitFor(`document.getElementById('conn-panel').hidden`);
  const afterDiscard = await evaluate(`(() => { const c = JSON.parse(${F("/mock/home/.config/axon/config.json")}); return { n: c.profiles.length, hasTmp: c.profiles.some(p => p.provider === 'tmp-name' || p.baseUrl === 'https://tmp.example/v1') }; })()`);
  check("关闭弹窗放弃未保存的新建配置(不静默落盘)", afterDiscard.n === 4 && afterDiscard.hasTmp === false, JSON.stringify(afterDiscard));

  // 新建配置后点「保存」:先走接口验证(拉取模型),成功后设为当前并初始化主界面(修复「保存后回到空状态」)
  await evaluate(`document.getElementById('gw-chip').click()`);
  await waitFor(`document.querySelectorAll('.profile-row').length === 4`);
  const fmBefore = await evaluate(`window.__MOCK__.fetchModelsCalls || 0`);
  await evaluate(`document.getElementById('btn-profile-new').click()`);
  await evaluate(`(() => {
    document.getElementById('input-provider').value = 'fresh-gw';
    document.getElementById('input-base').value = 'https://fresh.example/v1';
    document.getElementById('input-key').value = 'sk-fresh';
    return true;
  })()`);
  await evaluate(`document.getElementById('btn-save').click()`);
  check("新建配置保存:触发接口验证(拉取模型)", await waitFor(`(window.__MOCK__.fetchModelsCalls || 0) > ${fmBefore}`));
  check(
    "新建配置保存:设为当前连接并落盘",
    await waitFor(`(() => { const c = JSON.parse(${F("/mock/home/.config/axon/config.json")}); const p = c.profiles.find(x => x.id === c.activeProfileId); return c.profiles.length === 5 && p?.provider === 'fresh-gw' && document.getElementById('gw-name').textContent === 'fresh-gw'; })()`),
  );
  await evaluate(`document.getElementById('btn-profile-close').click()`);
  await waitFor(`document.getElementById('conn-panel').hidden`);
  check(
    "保存后关闭弹窗:主界面已初始化(卡片解锁、连接状态成功、模型列表非空)",
    await evaluate(`!document.querySelector('#mcp-card').classList.contains('locked') && document.getElementById('conn-status').classList.contains('status-ok') && document.getElementById('model-count').textContent !== '0 个模型' && document.getElementById('model-count').textContent !== ''`),
  );

  // ---- 「AI 应用门户」:飞书扫码取 API Key + 门户价格 ----
  await evaluate(`document.getElementById('gw-chip').click()`);
  await waitFor(`document.querySelectorAll('.profile-row').length === 5`);
  check("连接管理:有「飞书扫码获取 Key」入口", await evaluate(`!!document.getElementById('btn-profile-portal')`));
  await evaluate(`document.getElementById('btn-profile-portal').click()`);
  check(
    "门户登录弹窗:门户地址输入 + 开始登录按钮",
    await waitFor(`!!document.getElementById('portal-url-input') && !!document.getElementById('btn-portal-start')`),
  );
  await evaluate(`(() => { const i = document.getElementById('portal-url-input'); i.value = 'https://portal.example'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`document.getElementById('btn-portal-start').click()`);
  check(
    "飞书扫码登录:拿到 API Key 填入当前连接并自动保存(portalUrl 落盘)",
    await waitFor(`document.getElementById('input-key')?.value === 'user_portal_mock_key_0001' && (() => { const c = JSON.parse(window.__MOCK__.fs['/mock/home/.config/axon/config.json']); return c.portalUrl === 'https://portal.example' && c.apiKey === 'user_portal_mock_key_0001'; })()`),
  );
  check("门户登录弹窗:登录完成后自动关闭", await waitFor(`!document.getElementById('portal-url-input')`));
  check(
    "门户价格:模型列表单价改用门户 ¥ 价(deepseek-v4-flash ¥1/¥2)",
    await waitFor(`document.querySelector('#models-list .model-pick-row[data-model-id="deepseek-v4-flash"] .mrow-price')?.textContent === '¥1/¥2' && !!document.querySelector('#models-list .mrow-portal')`),
  );
  // 再次点击:有门户会话时静默刷新 Key(不再开窗口,portal_login 不再被调用)
  const loginCallsBefore = await evaluate(`window.__MOCK__.portalLoginCalls || 0`);
  await evaluate(`(() => { window.__MOCK__.portalKeyResult = 'user_portal_session_key_0002'; return true; })()`);
  await evaluate(`document.getElementById('btn-profile-portal').click()`);
  await waitFor(`!!document.getElementById('portal-url-input')`);
  await evaluate(`document.getElementById('btn-portal-start').click()`);
  check(
    "门户会话复用:静默刷新 Key,不重复扫码(portal_login 未再调用)",
    await waitFor(`document.getElementById('input-key')?.value === 'user_portal_session_key_0002' && (window.__MOCK__.portalLoginCalls || 0) === ${loginCallsBefore}`),
  );
  await evaluate(`(() => { window.__MOCK__.portalKeyResult = null; return true; })()`);
  await evaluate(`document.getElementById('btn-profile-close')?.click()`);
  await waitFor(`document.getElementById('conn-panel').hidden`);

  // ---- 门户价格:× 价占位与官方参考价并存(tooltip) ----
  check(
    "门户价格:未覆盖的模型仍显示 canonical $ 参考价",
    await evaluate(`document.querySelector('#models-list .model-pick-row[data-model-id="deepseek-v4-pro"] .mrow-price')?.textContent === '$1.74/$3.48'`),
  );
}

// ---------------------------------------------------------------------------

const tmp = join(tmpdir(), `axon-ui-smoke-${Date.now()}`);
let chrome;
let server;
try {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/ 不存在,先跑 npm run build");
  const chromeBin = findChrome();
  const webPort = await freePort();
  const webRoot = await prepareWebRoot(tmp);
  server = await serve(webRoot, webPort);
  const pageUrl = `http://127.0.0.1:${webPort}/index.html`;

  let launched;
  try {
    launched = await launchAndConnect(chromeBin, pageUrl, [`--user-data-dir=${join(tmp, "chrome-profile")}`]);
  } catch (e) {
    // 某些环境(容器/受限内核)下带自定义 --user-data-dir 的 Chrome 能起来、DevTools 也在听,
    // 但永远不发起导航;此时用浏览器默认 profile 再试一次(默认 profile 已验证可用)。
    console.error(`[smoke] 独立 profile 无法导航(${e instanceof Error ? e.message : e}),改用默认 profile 重试`);
    launched = await launchAndConnect(chromeBin, pageUrl, []);
  }
  chrome = launched.proc;
  const cdp = launched.cdp;
  await runScenarios(cdp);
  cdp.close();
} catch (e) {
  check("冒烟测试执行", false, e instanceof Error ? e.message : String(e));
} finally {
  chrome?.kill("SIGKILL");
  server?.close();
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log("失败:\n" + failed.map((f) => `- ${f.name}${f.detail ? ` (${f.detail})` : ""}`).join("\n"));
  process.exit(1);
}
