"use strict";

// Uso: node scripts/index-cli.js <caminho do projeto> [--json] [--config srcmap.json]
// --config: JSON com as mesmas chaves das configurações srcMap.* (srcDir, aliases, sharedDirs, infraPaths, laneOrder…)
const fs = require("fs");
const path = require("path");
const { buildIndex } = require("../src/indexer");
const { detectProfile } = require("../src/project");

const args = process.argv.slice(2);
const configAt = args.indexOf("--config");
const configFile = configAt !== -1 ? args[configAt + 1] : null;
const arg = args.find((a, i) => !a.startsWith("--") && (configAt === -1 || i !== configAt + 1)) || process.env.SRC_MAP_PROJECT_ROOT;
if (!arg) {
  console.error("Uso: node scripts/index-cli.js <caminho do projeto> [--json] [--config srcmap.json]");
  process.exit(1);
}
const root = path.resolve(arg);
const overrides = configFile ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {};
const profile = detectProfile(root, overrides);
const index = buildIndex(profile.srcDir, profile);
if (args.includes("--json")) {
  const { files, ...rest } = index;
  console.log(JSON.stringify({ profile, ...rest }));
} else {
  const { aliases, ...shown } = profile;
  console.log("perfil:", { ...shown, aliases: aliases.map((a) => `${a.key} -> ${path.relative(root, a.target) || "."}`) });
  console.log(`${index.cards.length} cards em ${index.elapsedMs}ms`, index.stats, "infra:", index.infra);
  const lanes = {};
  for (const c of index.cards) lanes[c.lane] = (lanes[c.lane] || 0) + 1;
  console.table(lanes);
}
