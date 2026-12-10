"use strict";

// Descobre rotas -> componente em qualquer projeto React:
//   - React Router: <Route path element|component>, objetos { path, element|component|Component|lazy, children },
//     createBrowserRouter/useRoutes, rotas aninhadas (path relativo ao pai);
//   - React Navigation: <Stack.Screen name component>;
//   - arquivos de rotas com helpers próprios (ex.: appRoute(ROUTE.X, Comp)), só em pastas/arquivos de rotas;
//   - roteamento por arquivo: Next.js (pages/ e app/) e expo-router (app/).
// O path pode vir de constantes importadas de outros módulos (ROUTE.ADMIN.X, `${BASE}/x`): o avaliador segue
// os imports e avalia só literais, template strings, concatenação, objetos e spreads.
const fs = require("fs");
const path = require("path");
const { walk, parseSource, nameOf } = require("./parse");

const SKIP_KEYS = new Set(["loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments", "range"]);
const CODE_RE = /\.(js|jsx|ts|tsx|mjs|cjs)$/;
const SPEC_RE = /\.(spec|test|stories)\.[jt]sx?$/;
const ROUTING_DIR_RE = /(^|\/)(routes|router|routing)\//i;
const ROUTING_FILE_RE = /(^|\/)(routes?|router|routing|app)(\.[\w-]+)?\.[jt]sx?$|(Routes?|Router|Routing)\.[jt]sx?$/;
const STRONG_RE = /<Route\b|\bcreate(Browser|Hash|Memory)Router\b|\buseRoutes\s*\(|\.Screen\b|createRoutesFromElements|\bRouteObject\b/;
const COMPONENT_KEYS = new Set(["component", "element", "Component", "lazy"]);

function keyName(prop) {
  if (!prop || !prop.key) return null;
  if (prop.computed) return prop.key.type === "StringLiteral" ? prop.key.value : null;
  return nameOf(prop.key);
}

// ROUTE.A.b -> "ROUTE.A.b"
function memberText(node) {
  const names = [];
  let cur = node;
  while (cur && cur.type === "MemberExpression") {
    if (cur.computed && cur.property.type !== "StringLiteral") return null;
    names.unshift(cur.computed ? cur.property.value : nameOf(cur.property));
    cur = cur.object;
  }
  return cur && cur.type === "Identifier" && names.length ? [cur.name, ...names].join(".") : null;
}

// ROUTE.X, ROUTES.x, paths.home, RoutePaths.X — mas não `route.path` (variável de um .map).
function isRouteKeyRef(node) {
  if (!node || node.type !== "MemberExpression") return false;
  let root = node;
  while (root && root.type === "MemberExpression") root = root.object;
  if (!root || root.type !== "Identifier") return false;
  return /^[A-Z][A-Z0-9_]*$/.test(root.name) || /(routes|paths|urls|pages|screens)$/i.test(root.name) || /^(Route|Path|Url|Page|Screen)/.test(root.name);
}

const unwrap = (node) => {
  let cur = node;
  while (cur && ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression", "TypeCastExpression"].includes(cur.type)) cur = cur.expression;
  return cur;
};

/* ── Avaliador de constantes que segue imports ─────────────────────────── */

function createEvaluator({ srcDir, resolver, globalMap }) {
  const modules = new Map();
  const bindings = new Map();

  function moduleOf(rel) {
    if (modules.has(rel)) return modules.get(rel);
    let mod = null;
    try {
      const ast = parseSource(fs.readFileSync(path.join(srcDir, rel), "utf8"), rel);
      mod = { decls: new Map(), imports: {}, exportsLocal: new Map(), exportsFrom: new Map(), star: [], defaultNode: null };
      for (const node of ast.program.body) {
        if (node.type === "ImportDeclaration") {
          for (const spec of node.specifiers) {
            const imported = spec.type === "ImportDefaultSpecifier" ? "default" : spec.type === "ImportNamespaceSpecifier" ? "*" : nameOf(spec.imported);
            mod.imports[spec.local.name] = { source: node.source.value, imported };
          }
          continue;
        }
        if (node.type === "ExportAllDeclaration") {
          mod.star.push(node.source.value);
          continue;
        }
        if (node.type === "ExportDefaultDeclaration") {
          const decl = node.declaration;
          if (decl.type === "Identifier") mod.exportsLocal.set("default", decl.name);
          else mod.defaultNode = decl;
          continue;
        }
        if (node.type === "ExportNamedDeclaration" && !node.declaration) {
          for (const spec of node.specifiers) {
            const exported = nameOf(spec.exported);
            if (node.source) mod.exportsFrom.set(exported, { source: node.source.value, imported: spec.local ? nameOf(spec.local) : "default" });
            else mod.exportsLocal.set(exported, nameOf(spec.local));
          }
          continue;
        }
        const decl = node.type === "ExportNamedDeclaration" ? node.declaration : node;
        if (!decl || decl.type !== "VariableDeclaration") continue;
        for (const d of decl.declarations) {
          if (d.id.type === "Identifier" && d.init) mod.decls.set(d.id.name, d.init);
        }
      }
    } catch {
      mod = null;
    }
    modules.set(rel, mod);
    return mod;
  }

  function exported(rel, name, depth) {
    const mod = moduleOf(rel);
    if (!mod || depth > 30) return null;
    if (name === "default" && mod.defaultNode) return evalNode(mod.defaultNode, rel, depth + 1);
    if (mod.exportsLocal.has(name)) return binding(rel, mod.exportsLocal.get(name), depth + 1);
    if (mod.exportsFrom.has(name)) {
      const { source, imported } = mod.exportsFrom.get(name);
      const target = resolver.resolveModule(rel, source);
      return target ? exported(target, imported, depth + 1) : null;
    }
    if (mod.decls.has(name)) return binding(rel, name, depth + 1);
    for (const source of mod.star) {
      const target = resolver.resolveModule(rel, source);
      const value = target ? exported(target, name, depth + 1) : null;
      if (value != null) return value;
    }
    return null;
  }

  function binding(rel, name, depth) {
    const key = `${rel}::${name}`;
    if (bindings.has(key)) return bindings.get(key);
    bindings.set(key, null); // guarda contra ciclo
    const mod = moduleOf(rel);
    let value = null;
    if (mod && depth <= 30) {
      if (mod.decls.has(name)) value = evalNode(mod.decls.get(name), rel, depth + 1);
      else if (mod.imports[name] && mod.imports[name].imported !== "*") {
        const imp = mod.imports[name];
        const target = resolver.resolveModule(rel, imp.source);
        if (target) value = exported(target, imp.imported, depth + 1);
      }
    }
    bindings.set(key, value);
    return value;
  }

  function evalNode(raw, rel, depth = 0) {
    const node = unwrap(raw);
    if (!node || depth > 40) return null;
    switch (node.type) {
      case "StringLiteral":
        return node.value;
      case "NumericLiteral":
        return String(node.value);
      case "TemplateLiteral": {
        let out = "";
        for (let i = 0; i < node.quasis.length; i++) {
          out += node.quasis[i].value.cooked;
          if (i < node.expressions.length) {
            const v = evalNode(node.expressions[i], rel, depth + 1);
            if (typeof v !== "string") return null;
            out += v;
          }
        }
        return out;
      }
      case "Identifier":
        return binding(rel, node.name, depth + 1);
      case "MemberExpression": {
        const obj = evalNode(node.object, rel, depth + 1);
        if (!obj || typeof obj !== "object") return null;
        const prop = node.computed ? (node.property.type === "StringLiteral" ? node.property.value : null) : nameOf(node.property);
        return prop != null && Object.prototype.hasOwnProperty.call(obj, prop) ? obj[prop] : null;
      }
      case "ObjectExpression": {
        const out = Object.create(null);
        for (const prop of node.properties) {
          if (prop.type === "SpreadElement") {
            const v = evalNode(prop.argument, rel, depth + 1);
            if (v && typeof v === "object") Object.assign(out, v);
          } else if (prop.type === "ObjectProperty") {
            const name = keyName(prop);
            if (name == null) continue;
            const v = evalNode(prop.value, rel, depth + 1);
            if (v != null) out[name] = v;
          }
        }
        return out;
      }
      case "BinaryExpression": {
        if (node.operator !== "+") return null;
        const l = evalNode(node.left, rel, depth + 1);
        const r = evalNode(node.right, rel, depth + 1);
        return typeof l === "string" && typeof r === "string" ? l + r : null;
      }
      case "CallExpression": {
        // Object.freeze({...}) / as const
        const callee = node.callee;
        if (callee.type === "MemberExpression" && nameOf(callee.property) === "freeze" && node.arguments[0]) return evalNode(node.arguments[0], rel, depth + 1);
        return null;
      }
      default:
        return null;
    }
  }

  // Valor de string do nó; se não der, cai no mapa global de chaves (constants/routes/*), como antes.
  function evaluate(node, rel) {
    const value = evalNode(node, rel);
    if (typeof value === "string") return value;
    const n = unwrap(node);
    if (n && n.type === "MemberExpression" && globalMap.size) {
      const text = memberText(n);
      const key = text && text.split(".").slice(1).join(".");
      if (key && globalMap.has(key)) return globalMap.get(key);
    }
    return null;
  }

  return { evaluate };
}

/* ── Fallback: mapa global de chaves de pastas constants/routes ────────── */

function legacyEval(node, env, globalMap) {
  node = unwrap(node);
  if (!node) return null;
  switch (node.type) {
    case "StringLiteral":
      return node.value;
    case "TemplateLiteral": {
      let out = "";
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked;
        if (i < node.expressions.length) {
          const v = legacyEval(node.expressions[i], env, globalMap);
          if (v == null) return null;
          out += v;
        }
      }
      return out;
    }
    case "Identifier":
      return env.has(node.name) ? env.get(node.name) : null;
    case "MemberExpression": {
      const text = memberText(node);
      const key = text && text.split(".").slice(1).join(".");
      return key && globalMap.has(key) ? globalMap.get(key) : null;
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return null;
      const l = legacyEval(node.left, env, globalMap);
      const r = legacyEval(node.right, env, globalMap);
      return l == null || r == null ? null : l + r;
    }
    default:
      return null;
  }
}

function collectProps(obj, prefix, env, globalMap) {
  for (const prop of obj.properties) {
    if (prop.type !== "ObjectProperty") continue;
    const name = keyName(prop);
    if (!name) continue;
    const key = prefix + name;
    if (prop.value.type === "ObjectExpression") collectProps(prop.value, `${key}.`, env, globalMap);
    else if (!globalMap.has(key)) {
      const v = legacyEval(prop.value, env, globalMap);
      if (v != null) globalMap.set(key, v);
    }
  }
}

// **/constants/routes/*.js -> mapa CHAVE -> path (chaves únicas quando o objeto raiz usa spread)
function loadRouteConstants(srcDir, files) {
  const globalMap = new Map();
  const targets = files.filter((f) => /(^|\/)constants\/routes\/[^/]+\.[jt]sx?$/.test(f) && !SPEC_RE.test(f));
  const parsed = [];
  for (const rel of targets) {
    try {
      const ast = parseSource(fs.readFileSync(path.join(srcDir, rel), "utf8"), rel);
      const env = new Map();
      const objects = [];
      for (const node of ast.program.body) {
        const decl = node.type === "ExportNamedDeclaration" ? node.declaration : node;
        if (!decl || decl.type !== "VariableDeclaration") continue;
        for (const d of decl.declarations) {
          if (d.id.type !== "Identifier" || !d.init) continue;
          if (d.init.type === "ObjectExpression") objects.push(d.init);
          else {
            const v = legacyEval(d.init, env, globalMap);
            if (v != null) env.set(d.id.name, v);
          }
        }
      }
      parsed.push({ env, objects });
    } catch {
      // arquivo de constantes ilegível: segue sem ele
    }
  }
  for (let pass = 0; pass < 4; pass++) {
    for (const { env, objects } of parsed) for (const obj of objects) collectProps(obj, "", env, globalMap);
  }
  return globalMap;
}

/* ── Seleção dos arquivos que declaram rotas ───────────────────────────── */

const textCache = new Map(); // abs -> { mtimeMs, strong }

function hasStrongHint(abs) {
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(abs).mtimeMs;
  } catch {
    return false;
  }
  const hit = textCache.get(abs);
  if (hit && hit.mtimeMs === mtimeMs) return hit.strong;
  let strong = false;
  try {
    strong = STRONG_RE.test(fs.readFileSync(abs, "utf8"));
  } catch {
    strong = false;
  }
  textCache.set(abs, { mtimeMs, strong });
  return strong;
}

// Retorna [{ rel, routing }] — routing = pasta/arquivo de rotas (aceita a regra de chamada genérica).
function listRouteFiles(srcDir, files, extra = []) {
  const out = [];
  for (const rel of files) {
    if (!CODE_RE.test(rel) || SPEC_RE.test(rel) || rel.endsWith(".d.ts")) continue;
    const routing = ROUTING_DIR_RE.test(rel) || ROUTING_FILE_RE.test(rel) || extra.includes(rel);
    if (routing || hasStrongHint(path.join(srcDir, rel))) out.push({ rel, routing });
  }
  return out;
}

/* ── Extração ──────────────────────────────────────────────────────────── */

// base null = nível de topo de um arquivo de rotas (mantém o path como veio); "" = raiz de uma árvore JSX/objeto
// aninhada, onde path relativo é relativo a "/".
function joinPath(base, p) {
  if (p == null) return base;
  if (base == null || p.startsWith("/")) return p;
  if (p === "") return base || "/";
  return `${base.replace(/\/+$/, "")}/${p}`;
}

function collectRefs(node, ids, sources) {
  walk(node, (n) => {
    if (n.type === "Identifier" || n.type === "JSXIdentifier") ids.push(n.name);
    else if (n.type === "CallExpression" && n.callee.type === "Import" && n.arguments[0] && n.arguments[0].type === "StringLiteral") sources.push(n.arguments[0].value);
    else if (n.type === "ImportExpression" && n.source && n.source.type === "StringLiteral") sources.push(n.source.value);
  });
}

// element={<Suspense fallback={<Loading />}><Private><Page /></Private></Suspense>}: só os nomes dos elementos
// e dos filhos (atributos como fallback, theme e props ficam de fora).
function collectJsxRefs(node, ids, sources) {
  const n = unwrap(node);
  if (!n) return;
  if (n.type === "JSXElement") {
    let name = n.openingElement.name;
    while (name && name.type === "JSXMemberExpression") name = name.object;
    if (name && name.type === "JSXIdentifier" && /^[A-Z]/.test(name.name)) ids.push(name.name);
    for (const child of n.children) collectJsxRefs(child, ids, sources);
  } else if (n.type === "JSXFragment") {
    for (const child of n.children) collectJsxRefs(child, ids, sources);
  } else if (n.type === "JSXExpressionContainer") {
    collectJsxRefs(n.expression, ids, sources);
  } else if (n.type === "ConditionalExpression") {
    collectJsxRefs(n.consequent, ids, sources);
    collectJsxRefs(n.alternate, ids, sources);
  } else if (n.type === "LogicalExpression") {
    collectJsxRefs(n.right, ids, sources);
  } else if (n.type !== "JSXText") {
    collectRefs(n, ids, sources); // component={X}, lazy(() => import("./X")), withAuth(X)
  }
}

function jsxName(opening) {
  const name = opening.name;
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") return `${jsxName({ name: name.object })}.${name.property.name}`;
  return "";
}

const isRouteTag = (tag) => (/(^|\.)\w*Route$/.test(tag) && !/Routes$/.test(tag)) || /\.Screen$/.test(tag);

// Retorna [{ routePath, routeKey, routeFile, componentFile, multi }]
function extractRoutes({ srcDir, files, resolver, getInfo, routeFiles = [] }) {
  const globalMap = loadRouteConstants(srcDir, files);
  const evaluator = createEvaluator({ srcDir, resolver, globalMap });
  const entries = [];

  for (const { rel, routing } of listRouteFiles(srcDir, files, routeFiles)) {
    let ast;
    try {
      ast = parseSource(fs.readFileSync(path.join(srcDir, rel), "utf8"), rel);
    } catch {
      continue;
    }
    const info = getInfo(rel);
    if (!info) continue;

    // const X = withY(Z) / lazy(() => import("./Z")) -> X => { ids, sources }
    const aliases = new Map();
    for (const node of ast.program.body) {
      const decl = node.type === "ExportNamedDeclaration" ? node.declaration : node;
      if (!decl || decl.type !== "VariableDeclaration") continue;
      for (const d of decl.declarations) {
        const init = unwrap(d.init);
        if (d.id.type !== "Identifier" || !init || init.type !== "CallExpression") continue;
        const ids = [];
        const sources = [];
        for (const arg of init.arguments) collectRefs(arg, ids, sources);
        aliases.set(d.id.name, { ids, sources });
      }
    }

    const toFiles = (ids, sources) => {
      const out = new Set();
      const seen = new Set();
      // Componentes React são PascalCase: descarta theme, ACL.x, ROUTE e outros argumentos de HOC.
      const follow = (name) => {
        if (seen.has(name) || !/^[A-Z](?=.*[a-z])/.test(name)) return;
        seen.add(name);
        const imp = info.imports[name];
        if (imp) {
          const file = resolver.resolveImportBinding(rel, imp);
          if (file) out.add(file);
        } else if (aliases.has(name)) {
          const alias = aliases.get(name);
          alias.ids.forEach(follow);
          for (const source of alias.sources) {
            const file = resolver.resolveModule(rel, source);
            if (file) out.add(file);
          }
        }
      };
      ids.forEach(follow);
      for (const source of sources) {
        const file = resolver.resolveModule(rel, source);
        if (file) out.add(file);
      }
      return [...out];
    };

    // { ok, routePath, routeKey }: ok=false quando o path é dinâmico (ex.: route.path num .map) — não é declaração.
    const pathOf = (node, base, isIndex = false) => {
      if (!node) return { ok: true, routePath: isIndex ? base || "/" : base || null, routeKey: null };
      const value = evaluator.evaluate(node, rel);
      const n = unwrap(node);
      const routeKey = isRouteKeyRef(n) ? memberText(n) : null;
      if (typeof value === "string") return { ok: true, routePath: joinPath(base, value), routeKey };
      return { ok: Boolean(routeKey), routePath: null, routeKey };
    };

    const push = (where, routePath, routeKey, ids, sources) => {
      const found = toFiles(ids, sources);
      for (const file of found) entries.push({ routePath, routeKey, routeFile: rel, componentFile: file, multi: found.length > 1 });
    };

    const visitChildren = (node, base) => {
      for (const key of Object.keys(node)) {
        if (SKIP_KEYS.has(key)) continue;
        const value = node[key];
        if (Array.isArray(value)) value.forEach((item) => visit(item, base));
        else if (value && typeof value.type === "string") visit(value, base);
      }
    };

    function objectRoute(node, base) {
      const props = node.properties.filter((p) => p.type === "ObjectProperty" || p.type === "ObjectMethod");
      const byKey = new Map(props.map((p) => [keyName(p), p]));
      const comps = props.filter((p) => COMPONENT_KEYS.has(keyName(p)));
      const pathProp = byKey.get("path");
      const nests = props.some((p) => ["children", "routes", "subRoutes", "submenu", "subMenu"].includes(keyName(p)));
      if (!comps.length && !(pathProp && nests)) return false;
      const isIndex = byKey.has("index");
      const nestedBase = base == null && nests ? "" : base;
      const where = pathOf(pathProp && !isIndex ? pathProp.value : null, nestedBase, isIndex && nestedBase != null);
      if (where.ok && comps.length) {
        const ids = [];
        const sources = [];
        for (const comp of comps) collectJsxRefs(comp.type === "ObjectMethod" ? comp.body : comp.value, ids, sources);
        if (routing || where.routePath || where.routeKey) push(where, where.routePath, where.routeKey, ids, sources);
      }
      const childBase = where.routePath || base;
      for (const prop of props) {
        const key = keyName(prop);
        if (COMPONENT_KEYS.has(key) || key === "path" || prop.type !== "ObjectProperty") continue;
        visit(prop.value, childBase);
      }
      return true;
    }

    function jsxRoute(node, base) {
      const tag = jsxName(node.openingElement);
      if (!isRouteTag(tag)) return false;
      const attrs = new Map();
      for (const attr of node.openingElement.attributes) {
        if (attr.type !== "JSXAttribute" || !attr.name) continue;
        const value = attr.value && attr.value.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
        attrs.set(attr.name.name, value || { type: "BooleanLiteral", value: true });
      }
      const compKeys = ["element", "component", "Component", "render", "getComponent"].filter((k) => attrs.has(k));
      const nested = node.children.filter((c) => c.type === "JSXElement" && isRouteTag(jsxName(c.openingElement)));
      const isScreen = /\.Screen$/.test(tag);
      // <Styled.Screen>, <MyRoute foo>: só é rota com os atributos de rota.
      if (isScreen && !attrs.has("name")) return false;
      if (!isScreen && !attrs.has("path") && !attrs.has("index") && !compKeys.length && !nested.length) return false;
      let where;
      if (isScreen) {
        const name = attrs.get("name");
        const value = evaluator.evaluate(name, rel);
        const n = unwrap(name);
        where = { ok: true, routePath: null, routeKey: value || (n && memberText(n)) || null };
      } else {
        const jsxBase = base == null ? "" : base; // <Route path="about"> dentro de <Routes> é relativo a "/"
        where = pathOf(attrs.has("index") ? null : attrs.get("path"), jsxBase, attrs.has("index"));
      }
      const ids = [];
      const sources = [];
      for (const key of compKeys) collectJsxRefs(attrs.get(key), ids, sources);
      if (!compKeys.length && (attrs.has("path") || isScreen)) {
        // v5: <Route path="/x"><Page /></Route> / <Stack.Screen name="x">{() => <Page />}</Stack.Screen>
        for (const child of node.children) if (!nested.includes(child)) collectJsxRefs(child, ids, sources);
      }
      if (where.ok && (ids.length || sources.length) && (routing || where.routePath || where.routeKey)) push(where, where.routePath, where.routeKey, ids, sources);
      const childBase = where.routePath || base;
      for (const child of nested) visit(child, childBase);
      return true;
    }

    function callRoute(node) {
      if (node.callee.type !== "Identifier") return;
      const [first, ...rest] = node.arguments;
      if (!first || !rest.length) return;
      const pathLike = isRouteKeyRef(first) || first.type === "TemplateLiteral" || first.type === "StringLiteral";
      if (!pathLike) return;
      const ids = [];
      const sources = [];
      for (const arg of rest) {
        if (arg.type === "Identifier") ids.push(arg.name);
        else if (arg.type === "CallExpression") collectRefs(arg, ids, sources);
      }
      const where = pathOf(first, null);
      push(where, where.routePath, where.routeKey, ids, sources);
    }

    function visit(node, base) {
      if (!node || typeof node.type !== "string") return;
      if (node.type === "ObjectExpression" && objectRoute(node, base)) return;
      if (node.type === "JSXElement" && jsxRoute(node, base)) return;
      if (routing && node.type === "CallExpression") callRoute(node);
      visitChildren(node, base);
    }

    visit(ast.program, null);
  }

  const seen = new Set();
  return entries.filter((e) => {
    const key = `${e.routePath || e.routeKey}|${e.routeFile}|${e.componentFile}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ── Roteamento por arquivo (Next.js / expo-router) ───────────────────── */

function segmentToPattern(seg) {
  if (/^\[\[?\.\.\./.test(seg)) return "*";
  const m = seg.match(/^\[(.+)\]$/);
  return m ? `:${m[1]}` : seg;
}

const toRoutePath = (segments) => `/${segments.filter(Boolean).map(segmentToPattern).join("/")}`.replace(/\/+$/, "") || "/";

function fileRoutes({ files, profile }) {
  const entries = [];
  const page = (file, segments) => entries.push({ routePath: toRoutePath(segments), routeKey: null, routeFile: file, componentFile: file, multi: false });
  for (const file of files) {
    if (!CODE_RE.test(file) || SPEC_RE.test(file) || file.endsWith(".d.ts")) continue;
    const parts = file.split("/");
    const base = parts[parts.length - 1].replace(/\.[^.]+$/, "");
    if (profile.hasNext && parts[0] === "pages" && parts[1] !== "api") {
      if (base.startsWith("_")) continue;
      const segs = [...parts.slice(1, -1), base === "index" ? "" : base];
      page(file, segs);
    } else if (profile.hasNext && parts[0] === "app" && base === "page") {
      const segs = parts.slice(1, -1).filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
      if (parts.slice(1, -1).some((s) => s.startsWith("_"))) continue;
      page(file, segs);
    } else if (profile.hasExpoRouter && parts[0] === "app") {
      if (base.startsWith("_") || base.startsWith("+") || parts.some((s) => s.startsWith("+"))) continue;
      const segs = [...parts.slice(1, -1).filter((s) => !/^\(.*\)$/.test(s)), base === "index" ? "" : base];
      page(file, segs);
    }
  }
  return entries;
}

module.exports = { extractRoutes, fileRoutes, loadRouteConstants, createEvaluator, listRouteFiles };
