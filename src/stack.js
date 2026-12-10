"use strict";

const fs = require("fs");
const path = require("path");

// Frames de infraestrutura HTTP (encanamento, não é "quem chamou" num erro HTTP): vêm do índice
// (index.infra — srcMap.infraPaths ou detecção por nome, ex.: services/api/http/, lib/axios.ts).
const MAX_PATH_FRAMES = 12;
const RENDER_FRAMES = /^(renderWithHooks|beginWork|performUnitOfWork|mountIndeterminateComponent|updateFunctionComponent|updateClassComponent|invokeGuardedCallbackDev|mountClassInstance)/;

const isInfra = (file, infra = []) => infra.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));

function flattenStack(stackTrace) {
  const frames = [];
  let current = stackTrace;
  let guard = 0;
  while (current && guard++ < 10) {
    frames.push(...(current.callFrames || []));
    current = current.parent;
  }
  return frames;
}

const existsCache = new Map();
function existsInSrc(srcDir, rel) {
  const key = `${srcDir}|${rel}`;
  if (existsCache.has(key)) return existsCache.get(key);
  if (existsCache.size > 20000) existsCache.clear();
  let ok = false;
  try {
    ok = fs.statSync(path.join(srcDir, rel)).isFile();
  } catch {
    ok = false;
  }
  existsCache.set(key, ok);
  return ok;
}

// Caminho vindo do navegador (sourcemap: "webpack://app/./src/x.js", "/src/x.tsx", "C:\\proj\\src\\x.js";
// _debugSource: caminho absoluto) -> relativo à pasta de código, só se o arquivo existir nela.
// Não depende do nome "src": tenta o sufixo mais longo do caminho que exista dentro de srcDir.
function toSrcRel(source, srcDir) {
  if (typeof source !== "string" || !srcDir) return null;
  const normalized = source.replace(/\\/g, "/").replace(/[?#].*$/, "");
  if (normalized.includes("/node_modules/")) return null;
  const srcNorm = srcDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const lower = normalized.toLowerCase();
  if (lower.startsWith(`${srcNorm.toLowerCase()}/`)) {
    const rel = normalized.slice(srcNorm.length + 1);
    return existsInSrc(srcDir, rel) ? rel : null;
  }
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1 && i < 40; i++) {
    const first = segments[i + 1];
    if (!first || first === "." || first === ".." || first.includes(":")) continue;
    const rel = segments.slice(i + 1).join("/");
    if (rel.split("/").some((s) => !s || s === "..")) continue;
    if (existsInSrc(srcDir, rel)) return rel;
  }
  return null;
}

function cleanFnName(name) {
  if (!name) return null;
  const clean = name.replace(/^async\s+/, "").replace(/^Object\./, "");
  return !clean || clean.includes("/") ? null : clean; // "./src/Foo.js" é frame de módulo, sem função
}

async function resolveFrames(callFrames, { mapper, srcDir }) {
  const out = [];
  for (const cf of callFrames) {
    if (!cf.url) continue;
    const pos = await mapper.mapFrame(cf.url, cf.lineNumber, cf.columnNumber);
    if (!pos) continue;
    const file = toSrcRel(pos.source, srcDir);
    if (!file) continue;
    out.push({ file, line: pos.line, fn: cleanFnName(cf.functionName) });
  }
  return out;
}

// Exceção: a função que realmente lançou (frame mais interno do projeto, infra incluída).
// HTTP: o primeiro frame do projeto que não seja infra (quem fez a chamada).
function pickCulprit(frames, kind, infra = []) {
  if (!frames.length) return { culprit: null, path: [] };
  const culprit = kind === "http" ? frames.find((f) => !isInfra(f.file, infra)) || frames[0] : frames[0];
  const seen = new Set([`${culprit.file}:${culprit.line}`]);
  const rest = [];
  for (const f of frames) {
    const key = `${f.file}:${f.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rest.push(f);
    if (rest.length >= MAX_PATH_FRAMES) break;
  }
  return { culprit, path: rest };
}

function looksLikeRenderError(callFrames) {
  return callFrames.some((cf) => RENDER_FRAMES.test(cf.functionName || ""));
}

// Troca segmentos que parecem dado (id numérico, uuid, hash, e-mail, CPF) por :id. Nunca devolve query string.
function sanitizeSegment(segment) {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {
    // mantém como veio
  }
  if (!s) return s;
  if (s.includes("@")) return ":id";
  if (/^\d+$/.test(s)) return ":id";
  if (/\d{6,}/.test(s)) return ":id";
  if (/^[0-9a-f]{8,}(-[0-9a-f]{4,}){0,4}$/i.test(s)) return ":id";
  if (/^\d[\d.\-/]*$/.test(s)) return ":id";
  return segment;
}

function sanitizePath(pathname) {
  return pathname
    .split("/")
    .map(sanitizeSegment)
    .join("/");
}

function sanitizeEndpoint(urlString) {
  try {
    return sanitizePath(new URL(urlString).pathname);
  } catch {
    return null;
  }
}

module.exports = { flattenStack, resolveFrames, pickCulprit, looksLikeRenderError, sanitizePath, sanitizeEndpoint, isInfra, toSrcRel };
