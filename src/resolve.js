"use strict";

const path = require("path");

const EXTS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"];

// Caminho absoluto -> relativo à pasta de código (posix), ou null se cair fora dela.
function relInside(srcDir, abs) {
  const rel = path.relative(srcDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

// fileSet: caminhos relativos à pasta de código (posix). getInfo(rel) -> info do parse.js
// profile: { srcDir, aliases: [{ key, target, wildcard?, exact? }], baseDirs: [abs] } (ver project.js)
function createResolver(fileSet, getInfo, profile = {}) {
  const srcDir = profile.srcDir || null;
  const aliases = srcDir
    ? (profile.aliases || [])
        .map((a) => ({ ...a, rel: relInside(srcDir, a.target) }))
        .filter((a) => a.rel !== null)
        .sort((a, b) => b.key.length - a.key.length)
    : [];
  const baseRels = srcDir ? (profile.baseDirs || []).map((d) => relInside(srcDir, d)).filter((d) => d !== null) : [];

  const join = (base, rest) => path.posix.normalize(path.posix.join(base || ".", rest)).replace(/^\.\/?/, "");

  function lookup(base) {
    if (!base || base.startsWith("..")) return null;
    if (fileSet.has(base)) return base;
    // import "./x.js" num arquivo .ts (moduleResolution bundler/node16)
    const noExt = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
    for (const ext of EXTS) if (fileSet.has(noExt + ext)) return noExt + ext;
    for (const ext of EXTS) if (fileSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
    return null;
  }

  function candidates(fromRel, spec) {
    if (spec.startsWith(".")) return [join(path.posix.dirname(fromRel), spec)];
    const out = [];
    for (const alias of aliases) {
      if (alias.wildcard) {
        if (spec.startsWith(alias.key)) out.push(join(alias.rel, spec.slice(alias.key.length)));
      } else if (alias.exact) {
        if (spec === alias.key) out.push(alias.rel);
      } else if (spec === alias.key || spec.startsWith(`${alias.key}/`)) {
        out.push(join(alias.rel, spec.slice(alias.key.length).replace(/^\//, "")));
      }
    }
    for (const base of baseRels) out.push(join(base, spec)); // baseUrl / module-resolver root
    return out;
  }

  function resolveModule(fromRel, spec) {
    if (typeof spec !== "string" || !spec) return null;
    for (const base of candidates(fromRel, spec)) {
      const hit = lookup(base);
      if (hit) return hit;
    }
    return null;
  }

  // Segue barrels (export { default as X } from, export * from, import+export) até o arquivo de origem.
  function resolveExport(fileRel, name, seen = new Set()) {
    const key = `${fileRel}::${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const info = getInfo(fileRel);
    if (!info) return fileRel;
    const exp = info.exports[name];
    if (exp) {
      if (exp.type === "decl") return fileRel;
      if (exp.type === "reexport") {
        const target = resolveModule(fileRel, exp.source);
        if (!target) return null;
        if (exp.imported === "*") return target;
        return resolveExport(target, exp.imported, seen) || target;
      }
      if (exp.type === "local") {
        const imp = info.imports[exp.local];
        if (!imp) return fileRel;
        return resolveImportBinding(fileRel, imp, seen) || fileRel;
      }
    }
    if (name !== "default") {
      for (const source of info.star) {
        const target = resolveModule(fileRel, source);
        if (!target) continue;
        const found = resolveExport(target, name, seen);
        if (found) return found;
      }
    }
    return null;
  }

  function resolveImportBinding(fromRel, imp, seen = new Set()) {
    const target = resolveModule(fromRel, imp.source);
    if (!target) return null;
    if (imp.imported === "*") return target;
    return resolveExport(target, imp.imported, seen) || target;
  }

  return { resolveModule, resolveExport, resolveImportBinding };
}

module.exports = { createResolver, relInside, EXTS };
