"use strict";

const fs = require("fs");
const path = require("path");
const { Worker } = require("worker_threads");
const vscode = require("vscode");
const { RuntimeMonitor, probeUrl } = require("./src/runtime");
const { createRouteMatcher } = require("./src/routematch");
const { sanitizePath } = require("./src/stack");
const { detectProfile, isReactProject } = require("./src/project");

const VIEW_TYPE = "srcMap.dashboard";

let panel = null;
let worker = null;
let requestId = 0;
let lastIndex = null;
let watcher = null;
let watchTimer = null;

// Runtime (fases 2 e 3): tudo em memória. Nada vai para disco.
const MAX_ERRORS = 50;
const MAX_TRAIL = 10;
const MAX_CLICKS = 10;
let monitor = null;
let monitorContext = null;
let matcher = null;
let dirToCard = new Map();
let fileToCard = new Map();
let rtStatus = { status: "disconnected", tabs: 0, message: "" };
let trail = [];
let errors = [];
let errorSeq = 0;
let clicks = [];
let clickSeq = 0;
const currentByTab = new Map(); // tabId -> { pattern, cardIds }
const mountedByTab = new Map(); // tabId -> Set(cardId)
let mountedInfo = { hasDebugSource: null, fibers: 0 };

const hasPackageJson = (dir) => Boolean(dir) && fs.existsSync(path.join(dir, "package.json"));

const CHOSEN_KEY = "srcMap.chosenProjectRoot";
let extContext = null;

// package.json mais próximo subindo a partir de um arquivo (fora de node_modules).
function packageRootOf(file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 30; i++) {
    if (/[\\/]node_modules([\\/]|$)/.test(dir)) return null;
    if (hasPackageJson(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function candidateRoots() {
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath).filter(hasPackageJson);
  return [...folders.filter(isReactProject), ...folders.filter((f) => !isReactProject(f))];
}

// Ordem: srcMap.projectRoot > SRC_MAP_PROJECT_ROOT > projeto escolhido em "src-map: Escolher projeto" (por janela)
// > projeto do arquivo aberto no editor > primeira pasta do workspace com package.json (preferindo React).
function detectProjectRoot() {
  const configured = vscode.workspace.getConfiguration("srcMap").get("projectRoot");
  if (configured && hasPackageJson(configured)) return configured;
  if (process.env.SRC_MAP_PROJECT_ROOT && hasPackageJson(process.env.SRC_MAP_PROJECT_ROOT)) return process.env.SRC_MAP_PROJECT_ROOT;
  const chosen = extContext?.workspaceState.get(CHOSEN_KEY);
  if (chosen && hasPackageJson(chosen)) return chosen;
  const active = vscode.window.activeTextEditor?.document;
  if (active && active.uri.scheme === "file") {
    const fromEditor = packageRootOf(active.uri.fsPath);
    if (fromEditor) return fromEditor;
  }
  return candidateRoots()[0] || null;
}

function resetRuntimeState() {
  monitor?.stop();
  monitor?.removeAllListeners();
  monitor = null;
  trail = [];
  errors = [];
  clicks = [];
  currentByTab.clear();
  mountedByTab.clear();
  post(runtimeSnapshot());
}

async function selectProject(context) {
  const current = lastIndex?.root;
  const items = candidateRoots().map((root) => ({ label: path.basename(root), description: root, root, picked: root === current }));
  items.push({ label: "$(folder-opened) Escolher outra pasta…", description: "qualquer pasta com package.json", browse: true });
  const pick = await vscode.window.showQuickPick(items, { title: "src-map: qual projeto mapear?", placeHolder: current ? `atual: ${current}` : "" });
  if (!pick) return;
  let root = pick.root;
  if (pick.browse) {
    const uris = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Mapear esta pasta" });
    if (!uris || !uris.length) return;
    root = uris[0].fsPath;
  }
  if (!hasPackageJson(root)) {
    vscode.window.showWarningMessage(`src-map: ${root} não tem package.json.`);
    return;
  }
  if (vscode.workspace.getConfiguration("srcMap").get("projectRoot")) {
    vscode.window.showWarningMessage("src-map: a configuração srcMap.projectRoot está definida e tem prioridade; apague-a para usar o projeto escolhido.");
  }
  await context.workspaceState.update(CHOSEN_KEY, root);
  if (root !== current) {
    resetRuntimeState();
    lastIndex = null;
  }
  if (panel) reindex(context);
  else openPanel(context);
}

function settingsOverrides() {
  const config = vscode.workspace.getConfiguration("srcMap");
  const list = (key) => (Array.isArray(config.get(key)) ? config.get(key) : []);
  return {
    srcDir: config.get("srcDir") || "",
    appUrl: config.get("appUrl") || "",
    devCommand: config.get("devCommand") || "",
    aliases: config.get("aliases") || {},
    sharedDirs: list("sharedDirs"),
    infraPaths: list("infraPaths"),
    laneOrder: list("laneOrder"),
  };
}

function getWorker(context) {
  if (worker) return worker;
  worker = new Worker(path.join(context.extensionPath, "src", "worker.js"));
  worker.on("error", (error) => {
    console.error(`[src-map] ${error.message}`);
    worker = null;
  });
  worker.on("exit", () => {
    worker = null;
  });
  return worker;
}

function runIndex(context, srcDir, profile) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const w = getWorker(context);
    const onMessage = (message) => {
      if (message.id !== id) return;
      w.off("message", onMessage);
      w.off("error", onError);
      if (message.type === "index") resolve(message.index);
      else reject(new Error(message.message || "falha ao indexar"));
    };
    const onError = (error) => {
      w.off("message", onMessage);
      reject(error);
    };
    w.on("message", onMessage);
    w.once("error", onError);
    w.postMessage({ type: "index", id, srcDir, profile });
  });
}

async function reindex(context) {
  const root = detectProjectRoot();
  if (!root) {
    panel?.webview.postMessage({
      type: "failed",
      message: "projeto não encontrado: abra no VS Code a pasta do projeto (com package.json) ou defina srcMap.projectRoot",
    });
    return;
  }
  panel?.webview.postMessage({ type: "indexing" });
  try {
    const profile = detectProfile(root, settingsOverrides());
    const srcRel = path.relative(root, profile.srcDir).split(path.sep).join("/");
    const index = await runIndex(context, profile.srcDir, profile);
    lastIndex = {
      root,
      srcDir: profile.srcDir,
      srcLabel: srcRel ? `${srcRel}/` : "",
      project: { name: profile.name, framework: profile.framework, appUrl: profile.appUrl, devCommand: profile.devCommand },
      appUrlCandidates: profile.appUrlCandidates,
      ...index,
    };
    rebuildLookups();
    panel?.webview.postMessage({ type: "index", payload: lastIndex });
    watchSources(context, profile.srcDir);
  } catch (error) {
    panel?.webview.postMessage({ type: "failed", message: `falha ao indexar: ${error.message}` });
  }
}

const IGNORED_CHANGE = /[\\/](node_modules|\.git|build|dist|out|coverage|\.next|\.expo)[\\/]/;

function watchSources(context, srcDir) {
  if (watcher && watcher.srcDir === srcDir) return;
  watcher?.dispose();
  watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(srcDir, "**/*"));
  watcher.srcDir = srcDir;
  const schedule = (uri) => {
    if (uri && IGNORED_CHANGE.test(uri.fsPath)) return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      if (panel) reindex(context);
    }, 1500);
  };
  watcher.onDidCreate(schedule);
  watcher.onDidDelete(schedule);
  watcher.onDidChange(schedule);
  context.subscriptions.push(watcher);
}

// Só abre arquivos dentro da pasta de código do projeto: a mensagem vem do webview.
function resolveInsideSrc(rel) {
  if (!lastIndex || typeof rel !== "string") return null;
  const srcDir = lastIndex.srcDir;
  const abs = path.resolve(srcDir, rel);
  if (abs !== srcDir && !abs.startsWith(srcDir + path.sep)) return null;
  return fs.existsSync(abs) ? abs : null;
}

async function openFile(rel, line) {
  const abs = resolveInsideSrc(rel);
  if (!abs) {
    vscode.window.showWarningMessage(`src-map: arquivo não encontrado (${rel}).`);
    return;
  }
  const uri = vscode.Uri.file(abs);
  const column = vscode.window.visibleTextEditors.find((e) => e.viewColumn)?.viewColumn ?? vscode.ViewColumn.One;
  const options = { preview: false, viewColumn: column };
  if (Number.isInteger(line) && line > 0) {
    const pos = new vscode.Position(line - 1, 0);
    options.selection = new vscode.Range(pos, pos);
  }
  await vscode.window.showTextDocument(uri, options);
}

/* ── Runtime: rota atual, componentes montados e erros (fases 2 e 3) ───────── */

function post(message) {
  panel?.webview.postMessage(message);
}

function rebuildLookups() {
  matcher = createRouteMatcher(lastIndex.cards);
  dirToCard = new Map(lastIndex.cards.filter((card) => !card.file).map((card) => [card.dir, card.id]));
  fileToCard = new Map();
  for (const card of lastIndex.cards) {
    if (!card.file) continue;
    for (const node of card.tree) if (node.type === "file") fileToCard.set(node.path, card.id);
  }
}

function cardIdOfFile(rel) {
  if (fileToCard.has(rel)) return fileToCard.get(rel);
  let dir = path.posix.dirname(rel);
  while (dir && dir !== ".") {
    if (dirToCard.has(dir)) return dirToCard.get(dir);
    dir = path.posix.dirname(dir);
  }
  return null;
}

const unionOf = (map) => [...new Set([...map.values()].flatMap((v) => (v instanceof Set ? [...v] : v.cardIds)))];

function runtimeSnapshot() {
  return {
    type: "runtimeSnapshot",
    status: rtStatus,
    trail,
    current: unionOf(currentByTab),
    mounted: unionOf(mountedByTab),
    mountedInfo,
    errors,
    clicks,
  };
}

function appConfig() {
  const config = vscode.workspace.getConfiguration("srcMap");
  return {
    appUrl: config.get("appUrl") || lastIndex?.project?.appUrl || "http://localhost:3000",
    debugPort: config.get("debugPort") || 9222,
    chromePath: config.get("chromePath") || "",
  };
}

// Sem srcMap.appUrl: a primeira URL candidata (porta do .env, do script, do vite.config ou padrão do framework)
// que responder; se nenhuma responder, a primeira.
async function resolveAppUrl() {
  const configured = vscode.workspace.getConfiguration("srcMap").get("appUrl");
  if (configured) return configured;
  const candidates = lastIndex?.appUrlCandidates?.length ? lastIndex.appUrlCandidates : [appConfig().appUrl];
  for (const url of candidates) if (await probeUrl(url, 800)) return url;
  return candidates[0];
}

async function ensureMonitor(context) {
  if (!lastIndex) await reindex(context);
  if (!lastIndex) throw new Error("índice indisponível: não foi possível localizar o projeto");
  const appUrl = await resolveAppUrl();
  if (monitor && monitor.appUrl === appUrl) return monitor;
  monitor?.stop();
  monitor?.removeAllListeners();
  const { debugPort } = appConfig();
  monitorContext = context;
  monitor = new RuntimeMonitor({ appUrl, debugPort, getSrcDir: () => lastIndex?.srcDir || null, getInfra: () => lastIndex?.infra || [] });

  monitor.on("status", (status) => {
    rtStatus = status;
    if (!status.tabs) {
      currentByTab.clear();
      mountedByTab.clear();
    }
    post({ type: "runtime", status });
  });

  monitor.on("route", ({ tabId, pathname, at }) => {
    if (!matcher) return;
    const match = matcher.match(pathname);
    const pattern = match ? match.pattern : sanitizePath(pathname); // nunca o path cru: pode conter id de pessoa
    const cardIds = match ? match.cardIds : [];
    currentByTab.set(tabId, { pattern, cardIds });
    if (!trail.length || trail[trail.length - 1].pattern !== pattern) {
      trail.push({ at, pattern, cardIds, matched: Boolean(match) });
      if (trail.length > MAX_TRAIL) trail.shift();
    }
    post({ type: "route", route: { at, pattern, cardIds, matched: Boolean(match) }, trail });
  });

  monitor.on("files", ({ tabId, files, hasDebugSource, fibers }) => {
    const ids = new Set();
    for (const file of files) {
      const id = cardIdOfFile(file);
      if (id) ids.add(id);
    }
    mountedByTab.set(tabId, ids);
    mountedInfo = { hasDebugSource, fibers };
    post({ type: "mounted", mounted: unionOf(mountedByTab), mountedInfo });
  });

  monitor.on("click", (raw) => {
    const toCard = (file) => (file ? cardIdOfFile(file) : null);
    const click = {
      id: ++clickSeq,
      at: raw.at,
      name: raw.name,
      host: raw.host,
      inner: raw.inner,
      tag: raw.tag,
      testId: raw.testId,
      file: raw.file,
      line: raw.line,
      cardId: toCard(raw.file),
      route: currentByTab.get(raw.tabId)?.pattern ?? null,
      chain: raw.chain.map((item) => ({ ...item, cardId: toCard(item.file) })),
    };
    clicks.push(click);
    if (clicks.length > MAX_CLICKS) clicks.shift();
    post({ type: "click", click });
  });

  monitor.on("error-captured", (raw) => {
    const current = currentByTab.get(raw.tabId);
    let cardIds = current ? current.cardIds : [];
    if (!cardIds.length && raw.culprit) {
      const owner = cardIdOfFile(raw.culprit.file);
      if (owner) cardIds = [owner];
    }
    const error = {
      id: ++errorSeq,
      at: raw.at,
      kind: raw.kind,
      errorClass: raw.errorClass,
      http: raw.http,
      culprit: raw.culprit,
      path: raw.path,
      route: current ? current.pattern : null,
      cardIds,
    };
    errors.unshift(error);
    if (errors.length > MAX_ERRORS) errors.length = MAX_ERRORS;
    post({ type: "runtimeError", error });
  });
  return monitor;
}

async function waitForDevServer(appUrl) {
  if (await probeUrl(appUrl)) return;
  const command = vscode.workspace.getConfiguration("srcMap").get("devCommand") || lastIndex.project?.devCommand;
  if (!command) throw new Error(`nada responde em ${appUrl} e o package.json não tem script "dev" nem "start": defina srcMap.devCommand ou suba o app e use Anexar`);
  // BROWSER=none: o CRA não abre o navegador padrão do sistema; quem abre a aba é o Chrome do launch().
  const terminal = vscode.window.createTerminal({ name: `src-map: ${command}`, cwd: lastIndex.root, env: { BROWSER: "none" } });
  terminal.show(true);
  terminal.sendText(command);
  for (let i = 0; i < 90; i++) {
    post({ type: "runtime", status: { status: "starting", tabs: 0, message: `aguardando o dev server (${command}) em ${appUrl} — ${i * 2}s` } });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (await probeUrl(appUrl)) return;
  }
  throw new Error(`o dev server não respondeu em ${appUrl} (confira o terminal "src-map: ${command}" ou ajuste srcMap.appUrl)`);
}

async function launchRuntime(context) {
  const mon = await ensureMonitor(context);
  const { chromePath } = appConfig();
  await waitForDevServer(mon.appUrl);
  await mon.launch({ chromePath, profileDir: path.join(context.globalStorageUri.fsPath, "chrome-profile") });
}

async function attachRuntime(context) {
  const mon = await ensureMonitor(context);
  await mon.attach();
}

function disconnectRuntime() {
  monitor?.stop();
}

function clearErrors(ids) {
  if (!Array.isArray(ids)) errors = [];
  else errors = errors.filter((e) => !ids.includes(e.id));
}

function removeTrailEntry(at) {
  trail = trail.filter((entry) => entry.at !== at);
}

// Mantém só a rota atual (última) — o resto do rastro é descartado.
function clearTrail() {
  trail = trail.slice(-1);
}

function removeClick(id) {
  clicks = clicks.filter((click) => click.id !== id);
}

function resetMap() {
  clearTrail();
  errors = [];
  clicks = [];
}

function runtimeFailure(error) {
  post({ type: "runtime", status: { status: "disconnected", tabs: 0, message: error.message } });
}

function openPanel(context) {
  if (panel) {
    panel.reveal(vscode.ViewColumn.Beside);
    return;
  }
  panel = vscode.window.createWebviewPanel(VIEW_TYPE, "src-map", vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "public")],
  });

  const publicDir = path.join(context.extensionPath, "public");
  const styleUri = panel.webview.asWebviewUri(vscode.Uri.file(path.join(publicDir, "style.css")));
  const scriptUri = panel.webview.asWebviewUri(vscode.Uri.file(path.join(publicDir, "app.js")));
  const csp = `default-src 'none'; img-src ${panel.webview.cspSource} data:; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src ${panel.webview.cspSource};`;
  panel.webview.html = fs
    .readFileSync(path.join(publicDir, "index.html"), "utf8")
    .replace("<head>", `<head>\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('href="/style.css"', `href="${styleUri}"`)
    .replace('src="/app.js"', `src="${scriptUri}"`);

  panel.webview.onDidReceiveMessage((message) => {
    if (message?.type === "ready") {
      if (lastIndex) panel.webview.postMessage({ type: "index", payload: lastIndex });
      else reindex(context);
      panel.webview.postMessage(runtimeSnapshot());
    } else if (message?.type === "launch") {
      launchRuntime(context).catch(runtimeFailure);
    } else if (message?.type === "attach") {
      attachRuntime(context).catch(runtimeFailure);
    } else if (message?.type === "disconnect") {
      disconnectRuntime();
    } else if (message?.type === "clearErrors") {
      clearErrors(message.ids);
    } else if (message?.type === "removeTrail") {
      removeTrailEntry(message.at);
    } else if (message?.type === "clearTrail") {
      clearTrail();
    } else if (message?.type === "removeClick") {
      removeClick(message.id);
    } else if (message?.type === "clearClicks") {
      clicks = [];
    } else if (message?.type === "resetMap") {
      resetMap();
    } else if (message?.type === "selectProject") {
      selectProject(context);
    } else if (message?.type === "reindex") {
      reindex(context);
    } else if (message?.type === "open") {
      openFile(message.file, message.line);
    } else if (message?.type === "reveal") {
      const abs = resolveInsideSrc(message.file);
      if (abs) vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(abs));
    }
  });

  panel.onDidDispose(() => {
    panel = null;
  });
}

function activate(context) {
  extContext = context;
  context.subscriptions.push(
    vscode.commands.registerCommand("srcMap.open", () => openPanel(context)),
    vscode.commands.registerCommand("srcMap.reindex", () => {
      if (panel) reindex(context);
      else openPanel(context);
    }),
    vscode.commands.registerCommand("srcMap.launch", () => {
      openPanel(context);
      launchRuntime(context).catch(runtimeFailure);
    }),
    vscode.commands.registerCommand("srcMap.selectProject", () => selectProject(context)),
    vscode.commands.registerCommand("srcMap.attach", () => {
      openPanel(context);
      attachRuntime(context).catch(runtimeFailure);
    }),
    vscode.window.registerTreeDataProvider("srcMap.dashboardView", {
      getChildren: () => [],
      getTreeItem: (item) => item,
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("srcMap")) return;
      if (event.affectsConfiguration("srcMap.appUrl") || event.affectsConfiguration("srcMap.debugPort")) {
        monitor?.stop();
        monitor = null;
      }
      if (panel) reindex(context);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (panel) reindex(context);
    }),
    new vscode.Disposable(() => {
      clearTimeout(watchTimer);
      monitor?.stop();
      worker?.terminate();
      worker = null;
    })
  );

  if (context.extensionMode === vscode.ExtensionMode.Development) openPanel(context);
}

function deactivate() {
  monitor?.stop();
  worker?.terminate();
}

module.exports = { activate, deactivate };
