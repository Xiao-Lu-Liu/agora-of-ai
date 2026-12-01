import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sha256, packageFilesHash, maxPackageBytes } from "./catalog.mjs";
import { sealedSkillPayload } from "./skill-v5.mjs";
import { validateMcpRelease, v4Mcp } from "./mcp-v4.mjs";

export const categories = [
  "channels",
  "harness-adapters",
  "provider-presets",
  "group-templates",
  "identity-templates",
  "secretary-templates",
  "skills",
  "mcps",
];

export function git(root, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd: root,
    encoding,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: args[0] === "cat-file" && args[1] === "blob" ? maxPackageBytes : 64 * 1024 ** 2,
  });
}

export function gitJson(root, ref, file) {
  if (!git(root, ["ls-tree", ref, "--", file]).trim()) return null;
  return JSON.parse(git(root, ["show", ref + ":" + file]));
}

function listGitPackages(root, ref) {
  const groups = new Map();
  const records = git(root, [
    "ls-tree",
    "-r",
    "-z",
    ref,
    "--",
    ...categories,
  ]).split("\0");
  for (const line of records) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    const [mode, type, object] = line.slice(0, tab).split(" ");
    const [cat, slug, ...rel] = line.slice(tab + 1).split("/");
    if (!slug || slug.startsWith(".") || !rel.length) continue;
    if (type !== "blob")
      throw Error("资源包不支持 Git 子模块: " + cat + "/" + slug);
    const id = cat + "/" + slug;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({
      path: rel.join("/"),
      mode,
      bytes: git(root, ["cat-file", "blob", object], null),
    });
  }
  return groups;
}

export function localPackageFiles(dir) {
  const files = [];
  function walk(prefix) {
    for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
      if (entry.name === ".DS_Store") continue;
      const name = path.posix.join(prefix, entry.name), full = path.join(dir, name);
      if (entry.isDirectory()) { walk(name); continue; }
      const stat = fs.lstatSync(full);
      if (!stat.isSymbolicLink() && !stat.isFile()) throw Error("不支持的文件类型 " + full);
      const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644";
      const bytes = stat.isSymbolicLink() ? fs.readlinkSync(full, { encoding: "buffer" }) : fs.readFileSync(full);
      files.push({ path: name, mode, bytes });
    }
  }
  walk("");
  return files;
}

function listLocalPackages(root) {
  const groups = new Map();
  for (const cat of categories) {
    const base = path.join(root, cat);
    if (!fs.existsSync(base)) continue;
    for (const dir of fs.readdirSync(base, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name.startsWith(".")) continue;
      groups.set(cat + "/" + dir.name, localPackageFiles(path.join(base, dir.name)));
    }
  }
  return groups;
}

function localJSON(root, file) {
  const full = path.join(root, file);
  return fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, "utf8")) : null;
}

export function readSnapshot(root, ref, prior) {
  const groups = ref ? listGitPackages(root, ref) : listLocalPackages(root);
  const packages = new Map();
  const legacy = new Map((prior?.items || []).map((i) => [i.id, i]));
  const now = new Date().toISOString();
  for (const [id, files] of groups) {
    const manifestFile = files.find((f) => f.path === "manifest.json");
    if (!manifestFile || manifestFile.mode === "120000")
      throw Error(id + " 缺少普通文件 manifest.json");
    const manifest = JSON.parse(manifestFile.bytes);
    sealedSkillPayload(manifest, files);
    if (v4Mcp(manifest)) {
      const recipe = files.find(file => file.path === "mcp.json" && file.mode !== "120000");
      if (!recipe || manifest.entrypoints?.mcp !== "mcp.json") throw Error(id + " 缺少封存 MCP 配方 mcp.json");
      validateMcpRelease(manifest, JSON.parse(recipe.bytes));
    }
    const filesHash = packageFilesHash(files);
    const prev = legacy.get(id);
    packages.set(id, {
      manifest,
      filesHash,
      commit() {
        if (ref)
          return git(root, ["log", "-1", "--format=%H", ref, "--", id]).trim();
        return "local-" + filesHash;
      },
      updatedAt(commit) {
        if (ref)
          return git(root, ["show", "-s", "--format=%cI", commit]).trim();
        return prev?.commit_sha === commit
          ? prev.updated_at
          : prior?.releases?.some((r) => r.commit_sha === commit)
            ? prior.generated_at
            : now;
      },
    });
  }
  const tax = ref
    ? git(root, ["show", ref + ":taxonomy.json"], null)
    : fs.readFileSync(path.join(root, "taxonomy.json"));
  const intents =
    (ref
      ? gitJson(root, ref, "rollbacks.json")
      : localJSON(root, "rollbacks.json")) || {};
  for (const [id, intent] of Object.entries(intents)) {
    if (!intent || typeof intent.reason !== "string" || !intent.reason.trim())
      throw Error(id + " 缺少回退原因");
  }
  return {
    packages,
    rollbackIntents: intents,
    taxonomySha: sha256(tax).slice(0, 16),
    head: ref || "local-uncommitted",
    time: ref ? git(root, ["show", "-s", "--format=%cI", ref]).trim() : now,
    repo: process.env.MARKET_REPO || prior?.repo || "shiko-ai/agora-of-ai",
    mirror: process.env.MIRROR_BASE_URL ?? prior?.mirror_base_url ?? "",
  };
}

export function readLocalIndex(root) {
  return localJSON(root, "manifest.json");
}
