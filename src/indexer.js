"use strict";

const fs = require("fs");
const path = require("path");
const { createParseCache } = require("./parse");
const { createResolver } = require("./resolve");
const { extractRoutes, fileRoutes } = require("./routes");

const JS_RE = /\.(js|jsx|ts|tsx|mjs|cjs)$/;
const SPEC_RE = /\.(spec|test)\.[jt]sx?$/;
const STORY_RE = /\.stories\.[jt]sx?$/;
const INDEX_RE = /(^|\/)index\.[jt]sx?$/;
const ATOMIC_TIERS = ["atoms", "molecules", "organisms", "templates"];
const SHARED_NAMES = new Set(["components", "shared", "common", "ui"]);
const PAGE_ROOTS = new Set(["pages", "views", "screens", "features", "modules", "routes", "app"]);
const FEATURE_ROOTS = new Set(["features", "modules", "pages", "screens", "views"]);
const SKIP_DIRS = new Set(["node_modules", "build", "dist", "out", "coverage", "android", "ios", "public", "__snapshots__", "__mocks__"]);
const SHARED_LANE = "Compartilhados";
const OTHER_LANE = "Outros";
const MAX_DEPTH = 4;
const MAX_DEPS = 150;
const MAX_FILES = 20000;
const WRAPPER_MIN_ROUTES = 3;

const parseCache = createParseCache();

function scanFiles(srcDir) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= MAX_FILES) return;
      if (entry.name.startsWith(".") || (entry.isDirectory() && SKIP_DIRS.has(entry.name))) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) files.push(path.relative(srcDir, abs).split(path.sep).join("/"));
    }
  };
  visit(srcDir);
  return files;
}

function fileKind(rel) {
  if (SPEC_RE.test(rel)) return "spec";
  if (JS_RE.test(rel)) return "code";
  if (/\.(css|scss|sass|less|styl)$/.test(rel)) return "style";
  if (/\.mdx?$/i.test(rel)) return "doc";
  return "other";
}

const segmentsOf = (rel) => rel.split("/").slice(0, -1).map((s) => s.toLowerCase());

// Categoria pela convenção de pastas mais comum em projetos React; o que estiver sob uma pasta de
// compartilhados vira "compartilhados".
function depCategory(rel, isSharedFile) {
  const segs = segmentsOf(rel);
  const base = path.posix.basename(rel);
  const has = (...names) => segs.some((s) => names.includes(s));
  if (has("hooks") || /^use[A-Z]/.test(base)) return "hooks";
  if (has("constants", "constant", "consts", "config", "configs", "enums")) return "constantes";
  if (has("api", "apis", "endpoints", "requests", "queries", "graphql")) return "api";
  if (has("helpers", "helper", "utils", "util", "lib", "libs")) return "helpers";
  if (has("services", "service") || /\.service\.[jt]sx?$/.test(base)) return "services";
  if (isSharedFile(rel)) return "compartilhados";
  if (has("store", "stores", "context", "contexts", "redux", "state", "slices", "reducers", "providers")) return "estado";
  if (has("components", "pages", "views", "screens", "features", "modules", "app") || /\.[jt]sx$/.test(base)) return "componentes";
  return "outros";
}

// Só seguimos adiante em camadas onde a falha costuma nascer (hook -> service -> http).
const EXPAND = new Set(["hooks", "api", "services", "componentes"]);

// Encanamento HTTP: não é "quem chamou" num erro HTTP. Config srcMap.infraPaths ou detecção por nome.
function detectInfra(files, configured) {
  if (configured && configured.length) return configured.map((p) => p.replace(/^\.?\//, ""));
  const out = new Set();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      if (/^(http|httpClient|http-client|apiClient|api-client|axios)$/i.test(parts[i])) out.add(`${parts.slice(0, i + 1).join("/")}/`);
    }
    if (/^(httpClient|http-client|apiClient|api-client|axios(Instance|Client|Config)?|fetcher|request)\.[jt]sx?$/i.test(parts[parts.length - 1])) out.add(file);
  }
  const prefixes = [...out].filter((p) => p.endsWith("/"));
  return [...out].filter((p) => p.endsWith("/") || !prefixes.some((pre) => p.startsWith(pre))).sort();
}

// Pastas de compartilhados: srcMap.sharedDirs; senão as camadas do Atomic Design; senão as pastas
// components/shared/common/ui mais altas.
function detectSharedRoots(dirs, configured) {
  if (configured && configured.length) return configured.map((d) => d.replace(/^\.?\/|\/$/g, "")).filter((d) => dirs.has(d));
  const atomic = [...dirs].filter((d) => ATOMIC_TIERS.includes(path.posix.basename(d)) && /(^|\/)components$/.test(path.posix.dirname(d)));
  if (atomic.length) return atomic.sort();
  const candidates = [...dirs]
    .filter((d) => SHARED_NAMES.has(path.posix.basename(d).toLowerCase()))
    .sort((a, b) => a.split("/").length - b.split("/").length);
  const roots = [];
  for (const dir of candidates) {
    if (roots.some((r) => dir.startsWith(`${r}/`))) continue;
    // components de uma feature (features/x/components) pertence à feature, não é compartilhado
    if (dir.split("/").slice(0, -1).some((s) => FEATURE_ROOTS.has(s.toLowerCase()))) continue;
    roots.push(dir);
  }
  return roots;
}

// primeira pasta de páginas do caminho: pages/Admin/Secretary/X -> "Admin · Secretary"; pages/Student/X -> "Student";
// features/users -> "features"; fora de pasta de páginas -> "Outros".
function laneFor(dirRel) {
  const parts = dirRel === "." ? [] : dirRel.split("/");
  let i = -1;
  for (let j = 0; j < parts.length; j++) {
    if (PAGE_ROOTS.has(parts[j].toLowerCase())) {
      i = j;
      break;
    }
  }
  if (i === -1) return OTHER_LANE;
  const rest = parts.slice(i + 1);
  if (rest.length <= 1) return parts[i]; // features/users, pages/Home.tsx: a faixa é a própria pasta de páginas
  return rest.length >= 3 ? `${rest[0]} · ${rest[1]}` : rest[0];
}

const laneRole = (lane) => lane.split(" · ")[0];

function buildIndex(srcDir, profile = {}) {
  const started = Date.now();
  const allFiles = scanFiles(srcDir);
  const fileSet = new Set(allFiles);
  const runInfo = new Map(); // um stat por arquivo a cada indexação
  const getInfo = (rel) => {
    if (!JS_RE.test(rel)) return null;
    if (!runInfo.has(rel)) runInfo.set(rel, parseCache.get(path.join(srcDir, rel)));
    return runInfo.get(rel);
  };
  const resolver = createResolver(fileSet, getInfo, { ...profile, srcDir });

  const filesByDir = new Map();
  for (const file of allFiles) {
    const dir = path.posix.dirname(file);
    if (!filesByDir.has(dir)) filesByDir.set(dir, []);
    filesByDir.get(dir).push(file);
  }
  const subdirs = new Map();
  const allDirs = new Set();
  for (const dir of filesByDir.keys()) {
    let child = dir;
    while (child && child !== ".") {
      allDirs.add(child);
      const parent = path.posix.dirname(child);
      if (!subdirs.has(parent)) subdirs.set(parent, new Set());
      subdirs.get(parent).add(child);
      child = parent;
    }
  }

  const sharedRoots = detectSharedRoots(allDirs, profile.sharedDirs);
  const isSharedFile = (rel) => sharedRoots.some((root) => rel.startsWith(`${root}/`));
  const infra = detectInfra(allFiles, profile.infraPaths);
  const isInfra = (rel) => infra.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));

  // ── 1. Raízes de rota ────────────────────────────────────────────────
  const routeEntries = [...extractRoutes({ srcDir, files: allFiles, resolver, getInfo }), ...fileRoutes({ files: allFiles, profile })];
  const isRoutingFile = (file) => /(^|\/)(routes|router|routing)\//i.test(file);
  const isCodeFile = (file) => JS_RE.test(file) && !SPEC_RE.test(file) && !STORY_RE.test(file);

  // Wrappers de layout/autorização (<Private><Page/></Private>, TemplatePrivate…) aparecem junto da página em
  // várias rotas: não são a tela. Uma raiz que só aparece acompanhada, em ≥ 3 rotas, é descartada.
  const usage = new Map(); // file -> { total, multi }
  for (const entry of routeEntries) {
    const u = usage.get(entry.componentFile) || { total: 0, multi: 0, paths: new Set() };
    u.total++;
    if (entry.multi) u.multi++;
    u.paths.add(entry.routePath || entry.routeKey);
    usage.set(entry.componentFile, u);
  }
  const isWrapper = (file) => {
    const u = usage.get(file);
    return Boolean(u && u.paths.size >= WRAPPER_MIN_ROUTES && u.multi === u.total);
  };
  // Providers (ThemeProvider, AuthContext…) e templates/layouts envolvem a tela, não são a tela.
  const isProvider = (file) => /(Provider|Context)(\/index)?\.[jt]sx?$|(^|\/)(contexts?|providers)\//i.test(file);
  const isComponentRoot = (file) => isCodeFile(file) && !isRoutingFile(file) && !isWrapper(file) && !isProvider(file) && !/(^|\/)templates\//.test(file);

  const rootsByDir = new Map(); // dir -> { rootFiles:Set, routesByFile: Map(file -> routes[]) }
  const addRoot = (file, route) => {
    const dir = path.posix.dirname(file);
    if (!rootsByDir.has(dir)) rootsByDir.set(dir, { rootFiles: new Set(), routesByFile: new Map() });
    const entry = rootsByDir.get(dir);
    entry.rootFiles.add(file);
    if (!entry.routesByFile.has(file)) entry.routesByFile.set(file, []);
    const routes = entry.routesByFile.get(file);
    if (!routes.some((r) => r.routePath === route.routePath && r.routeKey === route.routeKey && r.routeFile === route.routeFile)) {
      routes.push({ routePath: route.routePath, routeKey: route.routeKey, routeFile: route.routeFile });
    }
  };
  for (const entry of routeEntries) {
    if (isComponentRoot(entry.componentFile)) {
      addRoot(entry.componentFile, entry);
    } else if (isRoutingFile(entry.componentFile) && entry.componentFile !== entry.routeFile) {
      // wrapper local (ex.: routes/Component/AlgumaEntry): usa o que ele renderiza
      const info = getInfo(entry.componentFile);
      if (!info) continue;
      for (const name of info.jsxNames) {
        const imp = info.imports[name];
        if (!imp) continue;
        const file = resolver.resolveImportBinding(entry.componentFile, imp);
        if (file && isComponentRoot(file)) addRoot(file, entry);
      }
    }
  }

  // ── 2. Cards ─────────────────────────────────────────────────────────
  const cards = [];
  const cardByDir = new Map();
  const cardByFile = new Map(); // cards de arquivo (várias telas soltas na mesma pasta)
  const stemFiles = (file) => {
    const dir = path.posix.dirname(file);
    const stem = path.posix.basename(file).replace(/\.[^.]+$/, "");
    return (filesByDir.get(dir) || []).filter((f) => f === file || path.posix.basename(f).startsWith(`${stem}.`));
  };
  const sharedLaneOf = (dir) => {
    const root = sharedRoots.find((r) => dir === r || dir.startsWith(`${r}/`));
    if (!root) return null;
    const name = ATOMIC_TIERS.includes(path.posix.basename(root)) || root.split("/").length === 1 ? path.posix.basename(root) : root;
    return `${SHARED_LANE} · ${name}`;
  };
  const makeCard = (dir, kind, extra = {}) => {
    const lane = extra.lane || sharedLaneOf(dir) || laneFor(dir);
    const card = { id: extra.file || dir, name: path.posix.basename(extra.file ? extra.file.replace(/\.[^.]+$/, "") : dir), kind, lane, role: laneRole(lane), dir, file: null, routes: [], rootFile: null, ...extra };
    delete card.lane;
    card.lane = lane;
    cards.push(card);
    if (card.file) for (const f of stemFiles(card.file)) cardByFile.set(f, card);
    else cardByDir.set(dir, card);
    return card;
  };

  for (const [dir, entry] of rootsByDir) {
    const rootFiles = [...entry.rootFiles];
    const indexRoot = rootFiles.find((f) => INDEX_RE.test(f));
    if (rootFiles.length >= 2 && !indexRoot) {
      // várias telas soltas na mesma pasta (pages/Home.tsx, pages/About.tsx): um card por arquivo
      for (const file of rootFiles) makeCard(dir, "route", { file, rootFile: file, routes: entry.routesByFile.get(file) });
    } else {
      const routes = [];
      for (const list of entry.routesByFile.values()) routes.push(...list);
      makeCard(dir, "route", { routes, rootFile: indexRoot || rootFiles[0] });
    }
  }

  // compartilhados: diretório mais alto, não-barrel, com index.*; sem nenhum, um card por arquivo solto
  const dirsWithIndex = new Map();
  for (const file of allFiles) {
    if (INDEX_RE.test(file) && !SPEC_RE.test(file)) dirsWithIndex.set(path.posix.dirname(file), file);
  }
  const sharedCardsIn = (root, lane, depth) => {
    const candidates = [...dirsWithIndex.keys()]
      .filter((d) => d.startsWith(`${root}/`))
      .filter((d) => {
        const info = getInfo(dirsWithIndex.get(d));
        return info && !info.isBarrel;
      })
      .sort((a, b) => a.split("/").length - b.split("/").length);
    const taken = [];
    for (const dir of candidates) {
      if (taken.some((t) => dir.startsWith(`${t}/`))) continue;
      taken.push(dir);
      if (cardByDir.has(dir)) continue;
      makeCard(dir, "shared", { lane, rootFile: dirsWithIndex.get(dir) });
    }
    if (taken.length) return;
    for (const file of filesByDir.get(root) || []) {
      if (!isCodeFile(file) || INDEX_RE.test(file) || cardByFile.has(file)) continue;
      makeCard(root, "shared", { lane, file, rootFile: file });
    }
    if (depth < 2) {
      for (const sub of [...(subdirs.get(root) || [])].sort()) sharedCardsIn(sub, `${lane}/${path.posix.basename(sub)}`, depth + 1);
    }
  };
  for (const root of sharedRoots) sharedCardsIn(root, sharedLaneOf(root), 0);

  // sem nenhuma rota encontrada: cada pasta de features/pages/screens/... vira um card
  if (!cards.some((c) => c.kind === "route")) {
    const featureRoots = [...allDirs]
      .filter((d) => FEATURE_ROOTS.has(path.posix.basename(d).toLowerCase()) && !isSharedFile(`${d}/x`))
      .sort((a, b) => a.split("/").length - b.split("/").length);
    const used = [];
    for (const root of featureRoots) {
      if (used.some((r) => root.startsWith(`${r}/`))) continue;
      used.push(root);
      const lane = path.posix.basename(root);
      for (const dir of [...(subdirs.get(root) || [])].sort()) {
        if (cardByDir.has(dir)) continue;
        const files = (filesByDir.get(dir) || []).filter(isCodeFile);
        makeCard(dir, "feature", { lane, rootFile: files.find((f) => INDEX_RE.test(f)) || files[0] || null });
      }
      for (const file of filesByDir.get(root) || []) {
        if (isCodeFile(file) && !INDEX_RE.test(file) && !cardByFile.has(file)) makeCard(root, "feature", { lane, file, rootFile: file });
      }
    }
  }

  const cardDirs = new Set(cardByDir.keys());
  const cardOfFile = (rel) => {
    if (cardByFile.has(rel)) return cardByFile.get(rel);
    let dir = path.posix.dirname(rel);
    while (dir && dir !== ".") {
      if (cardDirs.has(dir)) return cardByDir.get(dir);
      dir = path.posix.dirname(dir);
    }
    return null;
  };

  // ── 3. Arestas de import (resolvidas através de barrels) ─────────────
  const edgeCache = new Map();
  const edgesOf = (rel) => {
    if (edgeCache.has(rel)) return edgeCache.get(rel);
    const out = new Set();
    const info = getInfo(rel);
    if (info) {
      const viaBinding = new Set();
      for (const imp of Object.values(info.imports)) {
        viaBinding.add(imp.source);
        const target = resolver.resolveImportBinding(rel, imp);
        if (target) out.add(target);
      }
      for (const source of info.sources) {
        if (viaBinding.has(source)) continue;
        const target = resolver.resolveModule(rel, source);
        if (target) out.add(target);
      }
    }
    out.delete(rel);
    const list = [...out];
    edgeCache.set(rel, list);
    return list;
  };

  // ── 4. Árvore de pasta + dependências por card ───────────────────────
  const fileNode = (file, rootFile) => ({ type: "file", name: path.posix.basename(file), path: file, kind: fileKind(file), isRoot: file === rootFile });

  const buildTree = (dir, owner) => {
    const nodes = [];
    const files = (filesByDir.get(dir) || []).slice().sort();
    if (files.includes(owner.rootFile)) nodes.push(fileNode(owner.rootFile, owner.rootFile)); // arquivo principal sempre no topo
    for (const child of [...(subdirs.get(dir) || [])].sort()) {
      if (child === owner.dir) continue;
      if (cardDirs.has(child)) {
        nodes.push({ type: "card", name: path.posix.basename(child), path: child, cardId: child });
        continue;
      }
      nodes.push({ type: "dir", name: path.posix.basename(child), path: child, children: buildTree(child, owner) });
    }
    const shownCards = new Set();
    for (const file of files) {
      if (file === owner.rootFile) continue;
      const fileCard = cardByFile.get(file);
      if (fileCard && fileCard !== owner) {
        if (!shownCards.has(fileCard.id)) nodes.push({ type: "card", name: fileCard.name, path: fileCard.file, cardId: fileCard.id });
        shownCards.add(fileCard.id);
        continue;
      }
      nodes.push(fileNode(file, owner.rootFile));
    }
    return nodes;
  };
  const treeOf = (card) => {
    if (!card.file) return buildTree(card.dir, card);
    const files = stemFiles(card.file).sort((a, b) => (a === card.rootFile ? -1 : b === card.rootFile ? 1 : a.localeCompare(b)));
    return files.map((f) => fileNode(f, card.rootFile));
  };
  const countFiles = (nodes) => nodes.reduce((n, node) => n + (node.type === "file" ? 1 : node.type === "dir" ? countFiles(node.children) : 0), 0);

  const ownFilesOf = (card) => {
    if (card.file) return stemFiles(card.file);
    const out = [];
    const visit = (dir) => {
      for (const f of filesByDir.get(dir) || []) {
        const fc = cardByFile.get(f);
        if (!fc || fc === card) out.push(f);
      }
      for (const child of subdirs.get(dir) || []) {
        if (child !== card.dir && cardDirs.has(child)) continue;
        visit(child);
      }
    };
    visit(card.dir);
    return out;
  };

  const depsOf = (card) => {
    const own = new Set(ownFilesOf(card));
    const found = new Map(); // file -> { file, category, cardId, depth }
    let frontier = [...own].filter((f) => JS_RE.test(f) && !SPEC_RE.test(f));
    const visited = new Set(frontier);
    for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
      const next = [];
      for (const file of frontier) {
        for (const target of edgesOf(file)) {
          if (own.has(target) || visited.has(target) || !JS_RE.test(target)) continue;
          visited.add(target);
          if (isInfra(target)) continue; // infra: não é o culpado de nada
          const category = depCategory(target, isSharedFile);
          const owner = cardOfFile(target);
          if (!found.has(target) && found.size < MAX_DEPS) {
            found.set(target, { file: target, category, cardId: owner ? owner.id : null, depth });
          }
          if (EXPAND.has(category) && !owner) next.push(target);
        }
      }
      frontier = next;
    }
    return [...found.values()].sort((a, b) => a.category.localeCompare(b.category) || a.depth - b.depth || a.file.localeCompare(b.file));
  };

  for (const card of cards) {
    card.tree = treeOf(card);
    card.fileCount = countFiles(card.tree);
    card.deps = depsOf(card);
    card.hasSpec = ownFilesOf(card).some((f) => SPEC_RE.test(f));
  }

  // Ordem das faixas: srcMap.laneOrder (papéis) primeiro, depois alfabética; "Outros" e compartilhados no fim.
  const order = profile.laneOrder || [];
  const laneRank = (lane) => {
    const role = laneRole(lane);
    const i = order.indexOf(role);
    if (i !== -1) return i;
    if (role === SHARED_LANE) return order.length + 2;
    if (role === OTHER_LANE) return order.length + 1;
    return order.length;
  };
  cards.sort((a, b) => laneRank(a.lane) - laneRank(b.lane) || a.lane.localeCompare(b.lane) || a.name.localeCompare(b.name));

  return {
    version: 2,
    generatedAt: Date.now(),
    elapsedMs: Date.now() - started,
    cards,
    infra,
    sharedRoots,
    stats: {
      files: allFiles.length,
      routeEntries: routeEntries.length,
      routeCards: cards.filter((c) => c.kind === "route").length,
      sharedCards: cards.filter((c) => c.kind === "shared").length,
      featureCards: cards.filter((c) => c.kind === "feature").length,
      unresolvedPaths: routeEntries.filter((e) => !e.routePath).length,
    },
    files: allFiles.filter((f) => JS_RE.test(f)),
  };
}

module.exports = { buildIndex, depCategory, laneFor, detectInfra, detectSharedRoots };
