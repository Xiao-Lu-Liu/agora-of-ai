import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { attestationsFromBody, validAuthorAttestation } from "./author-attestation.mjs";
import { localPackageFiles } from "./catalog-source.mjs";
import { packageFilesHash } from "./catalog.mjs";
import { validateMcpRelease } from "./mcp-v4.mjs";
import { readUpstreamSkill, sealedSkillPayload, skillSubtreeDigest } from "./skill-v5.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(scripts, "fixtures");
const readJSON = file => JSON.parse(fs.readFileSync(file));
const runValidator = (root, args, env = {}) => spawnSync(process.execPath,
  [path.join(scripts, "validate.mjs"), "--root", root, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
const assertOK = result => assert.equal(result.status, 0, result.stderr + result.stdout);

function fixture(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-sealed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(fixtures, name), root, { recursive: true });
  fs.copyFileSync(path.join(scripts, "../taxonomy.json"), path.join(root, "taxonomy.json"));
  return root;
}

test("sealed Skill attestation requires current exact bytes and independent approval", t => {
  const root = fixture(t, "skill-v5"), id = "skills/v5-notes", pkg = path.join(root, id);
  const manifest = readJSON(path.join(pkg, "manifest.json")), proofFile = path.join(root, "author-attestation.json");
  const envelope = readJSON(proofFile), keyring = readJSON(path.join(root, "intake-pubkeys.json"));
  const env = { MARKET_INTAKE_PUBKEYS: JSON.stringify(keyring) };
  const digests = readJSON(path.join(root, "digests.json"));
  const files = localPackageFiles(pkg);
  assert.ok(Object.values(digests).includes(packageFilesHash(files)));
  assert.ok(Object.values(digests).includes(skillSubtreeDigest(sealedSkillPayload(manifest, files))));
  const parsed = attestationsFromBody("<!-- shiko-author-attestation " + Buffer.from(JSON.stringify(envelope)).toString("base64url") + " -->");
  assert.equal(validAuthorAttestation(parsed, keyring, manifest, files), true);

  const change = path.join(root, "changed");
  fs.writeFileSync(change, id + "/payload/SKILL.md\0");
  const args = ["--pr-files", change, "--pr-author", "shiko-market[bot]", "--app-bots", "shiko-market[bot]"];
  const admin = ["--approvers", "Xiao-Lu-Liu"], proof = ["--author-attestation", proofFile];
  assertOK(runValidator(root, [...args, ...admin, ...proof], env));
  assert.equal(runValidator(root, [...args, ...admin], env).status, 1);
  assert.equal(runValidator(root, [...args, ...proof], env).status, 1);
  fs.appendFileSync(path.join(pkg, "payload/SKILL.md"), "\n");
  assert.equal(runValidator(root, [...args, ...admin, ...proof], env).status, 1);
  const ownerId = JSON.stringify({ [manifest.owner_github]: manifest.owner_github_id });
  assertOK(runValidator(root, [...args, ...proof, "--approvers", "Xiao-Lu-Liu," + manifest.owner_github, "--approver-ids", ownerId], env));
});

test("author Git pin reads the precise path and modes while historical seal is standalone", t => {
  const root = fixture(t, "skill-v5"), repo = path.join(root, "author"), source = path.join(repo, "prompts/notes");
  const pkg = path.join(root, "skills/v5-notes"), payloadDir = path.join(pkg, "payload");
  fs.mkdirSync(repo);
  fs.cpSync(payloadDir, source, { recursive: true });
  fs.writeFileSync(path.join(source, "readme.md"), "Author attachment\n");
  fs.writeFileSync(path.join(source, "manifest.json"), '{"local":"author"}\n');
  fs.writeFileSync(path.join(source, "shell-script.sh"), "#!/bin/sh\n", { mode: 0o755 });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Agora Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Original");
  const original = git("rev-parse", "HEAD");
  const manifestPath = path.join(pkg, "manifest.json"), manifest = readJSON(manifestPath);
  fs.cpSync(source, payloadDir, { recursive: true, force: true });
  manifest.permissions.shell = true;
  manifest.upstream = { repository: "example-author/demo-skills", path: "prompts/notes", commit: original,
    subtree_sha256: skillSubtreeDigest(localPackageFiles(payloadDir)) };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const fixturePath = path.join(root, "source-map.json");
  fs.writeFileSync(fixturePath, JSON.stringify({ [manifest.upstream.repository]: repo }));

  fs.appendFileSync(path.join(source, "SKILL.md"), "Author's newer edit\n");
  git("add", ".");
  git("-c", "user.name=Agora Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Later author edit");
  assert.equal(skillSubtreeDigest(readUpstreamSkill(manifest.upstream, readJSON(fixturePath))), manifest.upstream.subtree_sha256);
  const change = path.join(root, "changed");
  fs.writeFileSync(change, "skills/v5-notes/payload/SKILL.md\0");
  const args = ["--pr-files", change, "--pr-author", manifest.owner_github, "--pr-author-id", manifest.owner_github_id,
    "--approvers", "Xiao-Lu-Liu", "--upstream-fixtures", fixturePath];
  assertOK(runValidator(root, args));
  fs.chmodSync(path.join(payloadDir, "shell-script.sh"), 0o644);
  manifest.upstream.subtree_sha256 = skillSubtreeDigest(localPackageFiles(payloadDir));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const wrong = runValidator(root, args);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /文件、路径或模式/);
  fs.chmodSync(path.join(payloadDir, "shell-script.sh"), 0o755);
  manifest.upstream.subtree_sha256 = skillSubtreeDigest(localPackageFiles(payloadDir));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.renameSync(repo, path.join(root, "author-unavailable"));
  assertOK(runValidator(root, ["--all"]));
});

const loadMcp = (root, slug) => {
  const base = path.join(root, "mcps", slug);
  return [readJSON(path.join(base, "manifest.json")), readJSON(path.join(base, "mcp.json"))];
};

test("MCP v4 examples validate and Registry coordinates bind the selected real carrier", t => {
  const root = fixture(t, "mcp-v4");
  assertOK(runValidator(root, ["--all"]));
  const [manifest, doc] = loadMcp(root, "filesystem-workspace-demo");
  const reference = "io.github.upstash/context7@1.0.0", identifier = "@upstash/context7-mcp";
  const source = { origin: "mcp-registry", reference, package_type: "npm", package_identifier: identifier, package_version: "1.0.25" };
  doc.args = ["dlx", identifier + "@1.0.25"];
  doc.command = "pnpm";
  validateMcpRelease({ ...manifest, upstream: source }, doc);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...source, package_version: "1.0.0" } }, doc), /所选包/);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...source, package_type: "pypi" } }, doc), /所选包/);

  const oci = "docker.io/ns/image", digest = "sha256:" + "a".repeat(64);
  for (const [coordinate, version] of [[oci + ":1.0.0", "1.0.0"], [oci + "@" + digest, digest]]) {
    const image = { origin: "mcp-registry", reference: "io.github.example/docs@2.0.0", package_identifier: coordinate, package_type: "oci" };
    const recipe = { ...doc, command: "docker", args: ["run", "--rm", "-i", coordinate] };
    validateMcpRelease({ ...manifest, upstream: image }, recipe);
    validateMcpRelease({ ...manifest, upstream: { ...image, package_identifier: oci, package_version: version } }, recipe);
    assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...image, package_version: "2.0.0" } }, recipe), /所选包/);
  }
});

test("MCP GitHub runners match the same pinned repository and remote sources require the selected transport", t => {
  const root = fixture(t, "mcp-v4");
  const [manifest, doc] = loadMcp(root, "filesystem-workspace-demo");
  const repo = "example-author/docs", sha = "a".repeat(40);
  const upstream = { origin: "github", reference: repo + "@" + sha, repository: "https://github.com/" + repo };
  validateMcpRelease({ ...manifest, upstream }, { ...doc, args: ["-y", "github:" + repo + "#" + sha] });
  validateMcpRelease({ ...manifest, upstream }, { ...doc, command: "uv", args: ["tool", "run", "--from", "git+" + upstream.repository + ".git@" + sha, "docs"] });
  assert.throws(() => validateMcpRelease({ ...manifest, upstream }, doc), /GitHub 来源/);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream }, { ...doc, args: ["-y", "github:" + repo + "#" + "b".repeat(40)] }), /完整提交/);
  const [remote, rd] = loadMcp(root, "remote-docs-demo");
  assert.throws(() => validateMcpRelease({ ...remote, upstream }, rd), /裸 URL 或 Registry/);
  const registry = { origin: "mcp-registry", reference: "io.github.example/docs@1.0.0", remote_type: "streamable-http", remote_url: rd.url };
  validateMcpRelease({ ...remote, upstream: registry }, rd);
  assert.throws(() => validateMcpRelease({ ...remote, upstream: { ...registry, remote_type: "sse" } }, rd), /远程载体/);
  assert.throws(() => validateMcpRelease({ ...remote, upstream: { origin: "remote", reference: "https://127.0.0.1/mcp" } },
    { ...rd, url: "https://127.0.0.1/mcp" }), /非私网 HTTPS/);
  assert.throws(() => validateMcpRelease(remote, { ...rd, headers: { Authorization: "Bearer mock-value" } }), /\$secret/);
});
