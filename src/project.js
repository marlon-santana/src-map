"use strict";

// Perfil do projeto: o que antes era fixo do proz-frontend (src/, aliases, porta, comando do dev server)
// agora é detectado a partir dos arquivos de configuração do próprio repositório. Tudo pode ser
// sobrescrito pelas configurações srcMap.* (ou por um objeto `overrides` na CLI).
const fs = require("fs");
const path = require("path");
const { walk, parseSource } = require("./parse");

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const isDir = (dir) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

// JSON com comentários e vírgula sobrando (tsconfig/jsconfig/.babelrc).
function parseLooseJson(text) {
  if (text == null) return null;
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      out += ch;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
}

function readPackageJson(root) {
  return parseLooseJson(readText(path.join(root, "package.json")));
}

function dependenciesOf(pkg) {
  return { ...(pkg && pkg.dependencies), ...(pkg && pkg.devDependencies), ...(pkg && pkg.peerDependencies) };
}

function isReactProject(root) {
  const deps = dependenciesOf(readPackageJson(root));
  return Boolean(deps.react || deps.next || deps["react-dom"] || deps["react-native"] || deps.preact);
}

/* ── aliases ──────────────────────────────────────────────────────────── */

// tsconfig/jsconfig: baseUrl + paths, seguindo "extends" relativo e "references".
function tsconfigAliases(root) {
  const aliases = [];
  const baseDirs = [];
  const seen = new Set();
  const visit = (file, depth) => {
    if (depth > 4 || seen.has(file)) return;
    seen.add(file);
    const json = parseLooseJson(readText(file));
    if (!json) return;
    const dir = path.dirname(file);
    const exts = [].concat(json.extends || []).filter((e) => typeof e === "string" && e.startsWith("."));
    for (const ext of exts) visit(path.resolve(dir, ext.endsWith(".json") ? ext : `${ext}.json`), depth + 1);
    for (const ref of json.references || []) {
      if (!ref || typeof ref.path !== "string") continue;
      const target = path.resolve(dir, ref.path);
      visit(target.endsWith(".json") ? target : path.join(target, "tsconfig.json"), depth + 1);
    }
    const options = json.compilerOptions || {};
    const baseUrl = typeof options.baseUrl === "string" ? path.resolve(dir, options.baseUrl) : null;
    if (baseUrl && !options.paths) baseDirs.push(baseUrl);
    for (const [key, targets] of Object.entries(options.paths || {})) {
      const first = Array.isArray(targets) ? targets.find((t) => typeof t === "string") : null;
      if (!first) continue;
      const base = baseUrl || dir;
      if (key.endsWith("*")) {
        aliases.push({ key: key.slice(0, -1), target: path.resolve(base, first.replace(/\*$/, "")), wildcard: true });
      } else {
        aliases.push({ key, target: path.resolve(base, first), exact: true });
      }
    }
    if (baseUrl && options.paths) baseDirs.push(baseUrl);
  };
  for (const name of ["tsconfig.json", "jsconfig.json", "tsconfig.app.json"]) visit(path.join(root, name), 0);
  return { aliases, baseDirs };
}

// Último literal de string dentro de um valor de alias: "./src", path.resolve(__dirname, "./src"),
// fileURLToPath(new URL("./src", import.meta.url)).
function lastString(node) {
  let found = null;
  walk(node, (n) => {
    if (n.type === "StringLiteral") found = n.value;
    else if (n.type === "TemplateLiteral" && n.expressions.length === 0) found = n.quasis[0].value.cooked;
  });
  return found;
}

const keyOf = (prop) => (prop.key.type === "Identifier" ? prop.key.name : prop.key.value);

// babel module-resolver, vite, craco e webpack: qualquer propriedade `alias` com chaves/valores estáticos.
function configFileAliases(root) {
  const aliases = [];
  const baseDirs = [];
  const files = [
    "babel.config.js",
    "babel.config.cjs",
    "babel.config.mjs",
    "babel.config.json",
    ".babelrc",
    ".babelrc.js",
    ".babelrc.json",
    "vite.config.js",
    "vite.config.mjs",
    "vite.config.ts",
    "vite.config.mts",
    "craco.config.js",
    "webpack.config.js",
    "config-overrides.js",
  ];
  for (const name of files) {
    const file = path.join(root, name);
    const text = readText(file);
    if (text == null || !/alias|root/.test(text)) continue;
    let ast;
    try {
      const source = /\.json$|^\.babelrc$/.test(name) ? `(${text})` : text;
      ast = parseSource(source, name.endsWith("ts") || name.endsWith("mts") ? "x.ts" : "x.js");
    } catch {
      continue;
    }
    walk(ast.program, (node) => {
      if (node.type !== "ObjectProperty" && node.type !== "Property") return;
      if (node.computed || !node.key) return;
      const key = keyOf(node);
      if (key === "alias" && node.value.type === "ObjectExpression") {
        for (const prop of node.value.properties) {
          if (prop.type !== "ObjectProperty" || prop.computed) continue;
          const aliasKey = keyOf(prop);
          const value = lastString(prop.value);
          if (!aliasKey || !value || aliasKey.startsWith("^")) continue;
          aliases.push({ key: aliasKey.replace(/\/\*?$/, ""), target: path.resolve(root, value.replace(/\/\*?$/, "")) });
        }
      } else if (key === "alias" && node.value.type === "ArrayExpression") {
        // vite: [{ find: "@", replacement: path.resolve(...) }]
        for (const item of node.value.elements) {
          if (!item || item.type !== "ObjectExpression") continue;
          const find = item.properties.find((p) => p.type === "ObjectProperty" && keyOf(p) === "find");
          const repl = item.properties.find((p) => p.type === "ObjectProperty" && keyOf(p) === "replacement");
          if (!find || !repl || find.value.type !== "StringLiteral") continue;
          const value = lastString(repl.value);
          if (value) aliases.push({ key: find.value.value, target: path.resolve(root, value) });
        }
      } else if (key === "root" && node.value.type === "ArrayExpression" && /babel/.test(name)) {
        for (const item of node.value.elements) {
          if (item && item.type === "StringLiteral") baseDirs.push(path.resolve(root, item.value));
        }
      }
    });
  }
  return { aliases, baseDirs };
}

/* ── pasta de código, porta e comando ─────────────────────────────────── */

function detectSrcDir(root, configured) {
  if (configured) {
    const abs = path.resolve(root, configured);
    if (isDir(abs)) return abs;
  }
  if (isDir(path.join(root, "src"))) return path.join(root, "src");
  return root;
}

function detectPorts(root, pkg) {
  const ports = [];
  const add = (value) => {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port);
  };
  const scripts = (pkg && pkg.scripts) || {};
  for (const name of ["dev", "start", "serve", "web"]) {
    const script = scripts[name];
    if (typeof script !== "string") continue;
    const m = script.match(/(?:--port[= ]|-p |PORT=)(\d{2,5})/);
    if (m) add(m[1]);
  }
  // Só a linha PORT= é lida; o resto do arquivo não sai daqui.
  for (const name of [".env.development.local", ".env.development", ".env.local", ".env"]) {
    const text = readText(path.join(root, name));
    const m = text && text.match(/^\s*PORT\s*=\s*["']?(\d{2,5})/m);
    if (m) add(m[1]);
  }
  for (const name of ["vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"]) {
    const text = readText(path.join(root, name));
    const m = text && text.match(/server\s*:\s*\{[^}]*?\bport\s*:\s*(\d{2,5})/s);
    if (m) add(m[1]);
  }
  const deps = dependenciesOf(pkg);
  if (deps.vite) add(5173);
  if (deps.expo) add(8081);
  if (deps.gatsby) add(8000);
  if (deps.next || deps["react-scripts"] || !ports.length) add(3000);
  return ports;
}

function detectDevCommand(root, pkg) {
  const scripts = (pkg && pkg.scripts) || {};
  const script = scripts.dev ? "dev" : scripts.start ? "start" : null;
  if (!script) return null;
  const has = (name) => fs.existsSync(path.join(root, name));
  let manager = "npm";
  if (!has("package-lock.json")) {
    if (has("pnpm-lock.yaml")) manager = "pnpm";
    else if (has("yarn.lock")) manager = "yarn";
    else if (has("bun.lockb") || has("bun.lock")) manager = "bun";
  }
  if (manager === "npm") return script === "start" ? "npm start" : `npm run ${script}`;
  return `${manager} ${script === "start" ? "start" : script === "dev" && manager === "bun" ? "run dev" : script}`;
}

/* ── perfil ───────────────────────────────────────────────────────────── */

const asList = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string" && v.trim()) : []);

// overrides: { srcDir, aliases: {chave: caminho}, sharedDirs: [], infraPaths: [], laneOrder: [], appUrl, devCommand }
function detectProfile(root, overrides = {}) {
  const pkg = readPackageJson(root);
  const deps = dependenciesOf(pkg);
  const srcDir = detectSrcDir(root, overrides.srcDir);

  const ts = tsconfigAliases(root);
  const cfg = configFileAliases(root);
  const custom = Object.entries(overrides.aliases || {})
    .filter(([key, value]) => key && typeof value === "string")
    .map(([key, value]) => ({ key: key.replace(/\/\*?$/, ""), target: path.resolve(root, value.replace(/\/\*?$/, "")) }));
  const seenAlias = new Set();
  const aliases = [...custom, ...ts.aliases, ...cfg.aliases].filter((a) => {
    const key = `${a.key}|${a.target}|${a.wildcard ? 1 : 0}`;
    if (seenAlias.has(key)) return false;
    seenAlias.add(key);
    return true;
  });
  const baseDirs = [...new Set([...ts.baseDirs, ...cfg.baseDirs].map((d) => path.resolve(d)))];

  const ports = detectPorts(root, pkg);
  const appUrl = overrides.appUrl || `http://localhost:${ports[0] || 3000}`;

  return {
    root,
    srcDir,
    name: (pkg && typeof pkg.name === "string" && pkg.name) || path.basename(root),
    framework: deps.next ? "next" : deps["expo-router"] ? "expo-router" : deps.expo || deps["react-native"] ? "react-native" : deps.vite ? "vite" : deps["react-scripts"] ? "cra" : "react",
    hasNext: Boolean(deps.next),
    hasExpoRouter: Boolean(deps["expo-router"]),
    aliases,
    baseDirs,
    sharedDirs: asList(overrides.sharedDirs),
    infraPaths: asList(overrides.infraPaths),
    laneOrder: asList(overrides.laneOrder),
    appUrl,
    appUrlCandidates: overrides.appUrl ? [overrides.appUrl] : ports.map((p) => `http://localhost:${p}`),
    devCommand: overrides.devCommand || detectDevCommand(root, pkg),
  };
}

module.exports = { detectProfile, isReactProject, readPackageJson, parseLooseJson, detectSrcDir };
