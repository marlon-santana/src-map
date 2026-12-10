"use strict";

// Projetos de exemplo montados em pasta temporária: o indexador não pode depender do layout do proz-frontend.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { detectProfile } = require("../src/project");
const { buildIndex } = require("../src/indexer");
const { toSrcRel, pickCulprit } = require("../src/stack");

function makeProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "src-map-proj-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const indexOf = (root, overrides) => {
  const profile = detectProfile(root, overrides);
  return { profile, index: buildIndex(profile.srcDir, profile) };
};
const byId = (index) => new Map(index.cards.map((c) => [c.id, c]));
const paths = (card) => card.routes.map((r) => r.routePath || r.routeKey).sort();

test("Vite + React Router: aliases do tsconfig, rotas aninhadas, lazy, wrapper e constantes importadas", () => {
  const root = makeProject({
    "package.json": { name: "vite-app", scripts: { dev: "vite" }, dependencies: { react: "18", "react-router-dom": "6" }, devDependencies: { vite: "5" } },
    "tsconfig.json": `{
      // comentário
      "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] }, },
    }`,
    "vite.config.ts": `export default { server: { port: 8080 } }`,
    "src/constants/paths.ts": `const BASE = "/admin";
export const ADMIN = { USERS: \`\${BASE}/users\`, USER: \`\${BASE}/users/:id\` };
export const PATHS = { HOME: "/", ...ADMIN };`,
    "src/App.tsx": `import { Routes, Route } from "react-router-dom";
import { lazy } from "react";
import Layout from "@/components/Layout";
import Protected from "@/auth/Protected";
import Home from "@/pages/Home";
import About from "@/pages/About";
import Users from "@/features/users";
import { PATHS } from "@/constants/paths";
const Reports = lazy(() => import("./features/reports"));
export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Protected><Home /></Protected>} />
        <Route path="about" element={<Protected><About /></Protected>} />
        <Route path={PATHS.USERS} element={<Protected><Users /></Protected>}>
          <Route path="reports" element={<Reports />} />
        </Route>
      </Route>
      <Route path="/settings" element={<Protected><Users /></Protected>} />
    </Routes>
  );
}`,
    "src/components/Layout.tsx": "export default function Layout() { return null }",
    "src/auth/Protected.tsx": "export default function Protected({ children }) { return children }",
    "src/pages/Home.tsx": "export default function Home() { return <div /> }",
    "src/pages/Home.module.css": ".a{}",
    "src/pages/About.tsx": `import { api } from "@/lib/api";
export default function About() { api.get("/x"); return <div /> }`,
    "src/features/users/index.tsx": `import { useUsers } from "./hooks/useUsers";
export default function Users() { useUsers(); return <div /> }`,
    "src/features/users/hooks/useUsers.ts": `import { http } from "@/lib/axios"; export const useUsers = () => http;`,
    "src/features/reports/index.tsx": "export default function Reports() { return <div /> }",
    "src/lib/axios.ts": "export const http = {};",
    "src/lib/api.ts": `import { http } from "./axios"; export const api = http;`,
    "src/components/ui/button.tsx": "export const Button = () => <button />;",
    "src/components/ui/card.tsx": "export const Card = () => <div />;",
  });
  const { profile, index } = indexOf(root);
  assert.strictEqual(profile.srcDir, path.join(root, "src"));
  assert.strictEqual(profile.appUrl, "http://localhost:8080");
  assert.strictEqual(profile.devCommand, "npm run dev");

  const cards = byId(index);
  // telas soltas na mesma pasta viram um card por arquivo (com os arquivos de mesmo nome)
  assert.deepStrictEqual(paths(cards.get("pages/Home.tsx")), ["/"]);
  assert.deepStrictEqual(paths(cards.get("pages/About.tsx")), ["/about"]);
  assert.deepStrictEqual(cards.get("pages/Home.tsx").tree.map((n) => n.path), ["pages/Home.tsx", "pages/Home.module.css"]);
  // path vindo de constante importada (spread + template) e filho relativo ao pai
  assert.deepStrictEqual(paths(cards.get("features/users")), ["/admin/users", "/settings"]);
  assert.deepStrictEqual(paths(cards.get("features/reports")), ["/admin/users/reports"]);
  // Protected aparece em todas as rotas sempre acompanhado: é wrapper, não tela. Layout não tem path próprio.
  assert.ok(!cards.has("auth"), "wrapper não vira card");
  assert.strictEqual(cards.get("features/users").lane, "features");

  // compartilhados sem index: um card por arquivo
  assert.ok(cards.has("components/ui/button.tsx"));
  assert.strictEqual(cards.get("components/ui/button.tsx").kind, "shared");

  // infra detectada por nome e fora das dependências
  assert.deepStrictEqual(index.infra, ["lib/axios.ts"]);
  const deps = cards.get("features/users").deps.map((d) => `${d.category}:${d.file}`);
  assert.ok(!deps.some((d) => d.endsWith("lib/axios.ts")));
  assert.ok(cards.get("pages/About.tsx").deps.some((d) => d.file === "lib/api.ts" && d.category === "helpers"));
});

test("Next.js: rotas por arquivo em pages/ e app/", () => {
  const root = makeProject({
    "package.json": { name: "next-app", scripts: { dev: "next dev" }, dependencies: { next: "14", react: "18" } },
    "pnpm-lock.yaml": "",
    "pages/index.tsx": "export default function Home() { return <div /> }",
    "pages/blog/[slug].tsx": "export default function Post() { return <div /> }",
    "pages/_app.tsx": "export default function App() { return null }",
    "pages/api/hello.ts": "export default function handler() {}",
    "app/(shop)/products/[id]/page.tsx": "export default function Product() { return <div /> }",
    "app/dashboard/page.tsx": "export default function Dash() { return <div /> }",
  });
  const { profile, index } = indexOf(root);
  assert.strictEqual(profile.srcDir, root);
  assert.strictEqual(profile.devCommand, "pnpm dev");
  assert.strictEqual(profile.appUrl, "http://localhost:3000");
  const routes = index.cards.flatMap((c) => c.routes.map((r) => r.routePath)).sort();
  assert.deepStrictEqual(routes, ["/", "/blog/:slug", "/dashboard", "/products/:id"]);
});

test("sem rotas (ex.: React Native com troca de tela por estado): cards por pasta de features", () => {
  const root = makeProject({
    "package.json": { name: "rn", scripts: { start: "expo start" }, dependencies: { react: "19", "react-native": "0.80", expo: "50" } },
    "yarn.lock": "",
    "src/features/home/index.tsx": "export const Home = () => null;",
    "src/features/login/index.tsx": "export const Login = () => null;",
    "src/shared/components/Modal/index.tsx": "export const Modal = () => null;",
  });
  const { profile, index } = indexOf(root);
  assert.strictEqual(profile.devCommand, "yarn start");
  const cards = byId(index);
  assert.strictEqual(cards.get("features/home").kind, "feature");
  assert.strictEqual(cards.get("features/login").kind, "feature");
  assert.strictEqual(cards.get("shared/components/Modal").kind, "shared");
});

test("configuração explícita: srcDir, aliases, compartilhados, infra e ordem das faixas", () => {
  const root = makeProject({
    "package.json": { name: "custom", dependencies: { react: "18" } },
    "client/routes.jsx": `import Admin from "~app/admin/Dashboard";
import Shop from "~app/shop/Home";
export const routes = [{ path: "/admin", component: Admin }, { path: "/shop", component: Shop }];`,
    "client/app/admin/Dashboard/index.jsx": "export default () => null;",
    "client/app/shop/Home/index.jsx": "export default () => null;",
    "client/widgets/Button/index.jsx": "export default () => null;",
    "client/net/client.js": "export default {};",
  });
  const { index } = indexOf(root, {
    srcDir: "client",
    aliases: { "~app": "client/app" },
    sharedDirs: ["widgets"],
    infraPaths: ["net/"],
    laneOrder: ["shop"],
  });
  const cards = byId(index);
  assert.deepStrictEqual(paths(cards.get("app/admin/Dashboard")), ["/admin"]);
  assert.deepStrictEqual(paths(cards.get("app/shop/Home")), ["/shop"]);
  assert.strictEqual(cards.get("widgets/Button").lane, "Compartilhados · widgets");
  assert.deepStrictEqual(index.infra, ["net/"]);
  assert.deepStrictEqual([...new Set(index.cards.map((c) => c.role))], ["shop", "admin", "Compartilhados"]);
});

test("toSrcRel acha o arquivo em qualquer formato de caminho, sem depender de uma pasta chamada src", () => {
  const root = makeProject({ "package.json": {}, "app/components/Foo.tsx": "", "app/index.ts": "" });
  const srcDir = path.join(root, "app");
  assert.strictEqual(toSrcRel("webpack://my-app/./app/components/Foo.tsx", srcDir), "components/Foo.tsx");
  assert.strictEqual(toSrcRel("/app/components/Foo.tsx?t=1712", srcDir), "components/Foo.tsx");
  assert.strictEqual(toSrcRel(path.join(srcDir, "components", "Foo.tsx"), srcDir), "components/Foo.tsx");
  assert.strictEqual(toSrcRel("webpack:///node_modules/react/index.js", srcDir), null);
  assert.strictEqual(toSrcRel("/app/components/Missing.tsx", srcDir), null);
});

test("pickCulprit pula a infra do projeto só em erro HTTP", () => {
  const frames = [
    { file: "lib/axios.ts", line: 3 },
    { file: "features/users/hooks/useUsers.ts", line: 9 },
  ];
  assert.strictEqual(pickCulprit(frames, "http", ["lib/axios.ts"]).culprit.file, "features/users/hooks/useUsers.ts");
  assert.strictEqual(pickCulprit(frames, "exception", ["lib/axios.ts"]).culprit.file, "lib/axios.ts");
});
