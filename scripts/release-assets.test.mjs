import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { sha256 } from "./catalog.mjs";
import {
  buildDeterministicZip,
  buildReleaseAssetEntry,
  buildReleaseAssetsManifest,
  makeReleaseTag,
  packageContentSha256,
  readGitPackageTree,
  verifyReleaseAssetsManifest,
} from "./release-assets.mjs";

function initGitRepo(dir) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Agora Test",
        GIT_AUTHOR_EMAIL: "test@shiko.local",
        GIT_COMMITTER_NAME: "Agora Test",
        GIT_COMMITTER_EMAIL: "test@shiko.local",
      },
    }).trim();
  git("init", "-b", "main");
  return git;
}

function writeRel(root, rel, content, mode = null) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== null) fs.chmodSync(full, mode);
}

test("multi-file v5 Skill preserves 100644/100755/120000 modes, determinism, and ignores .gitattributes export-ignore", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-assets-skill-"));
  try {
    const git = initGitRepo(dir);
    // Deliberately mark attachments export-ignore so `git archive` would silently drop them.
    writeRel(dir, ".gitattributes", "skills/*/payload/assets/** export-ignore\n");
    writeRel(
      dir,
      "skills/demo-pack/manifest.json",
      JSON.stringify(
        {
          id: "skills/demo-pack",
          type: "skill",
          version: "1.2.0",
          owner_github: "alice",
          owner_github_id: "42",
          license: "MIT",
          entrypoints: { skill: "payload/SKILL.md", readme: "readme.md" },
        },
        null,
        2,
      ) + "\n",
    );
    writeRel(dir, "skills/demo-pack/readme.md", "# Demo Pack\n");
    writeRel(dir, "skills/demo-pack/payload/SKILL.md", "---\nname: demo-pack\n---\n# Demo\n");
    writeRel(dir, "skills/demo-pack/payload/assets/data.csv", "a,b\n1,2\n");
    writeRel(dir, "skills/demo-pack/payload/scripts/run.sh", "#!/bin/sh\necho ok\n", 0o755);
    fs.symlinkSync("SKILL.md", path.join(dir, "skills/demo-pack/payload/alias.md"));

    git("add", "-A");
    git("commit", "-m", "add demo skill");
    const commitSha = git("rev-parse", "HEAD");

    const files = readGitPackageTree(dir, commitSha, "skills/demo-pack");
    const contentSha = packageContentSha256(files, []);

    const builtA = buildReleaseAssetEntry({
      repoRoot: dir,
      repo: "shiko-ai/agora-of-ai",
      release: {
        id: "skills/demo-pack",
        version: "1.2.0",
        commit_sha: commitSha,
        content_sha256: contentSha,
        dependency_lock: [],
        source: "community",
      },
      scope: "local_dry_run",
    });
    const builtB = buildReleaseAssetEntry({
      repoRoot: dir,
      repo: "shiko-ai/agora-of-ai",
      release: {
        id: "skills/demo-pack",
        version: "1.2.0",
        commit_sha: commitSha,
        content_sha256: contentSha,
        dependency_lock: [],
        source: "community",
      },
      scope: "local_dry_run",
    });

    assert.equal(builtA.entry.kind, "skill_zip");
    assert.equal(builtA.entry.filename, "demo-pack-1.2.0.zip");
    assert.equal(builtA.entry.media_type, "application/zip");
    assert.deepEqual(builtA.zipBytes, builtB.zipBytes);
    assert.equal(builtA.entry.sha256, sha256(builtA.zipBytes));
    assert.equal(builtA.entry.size, builtA.zipBytes.length);
    assert.equal(builtA.entry.files.length, 4);
    assert.deepEqual(
      builtA.entry.files.map((f) => [f.path, f.mode]),
      [
        ["SKILL.md", "100644"],
        ["alias.md", "120000"],
        ["assets/data.csv", "100644"],
        ["scripts/run.sh", "100755"],
      ],
    );

    // Cross-verify ZIP structure, CRC, and Unix modes with Python's zipfile module.
    const zipPath = path.join(dir, "demo-pack-1.2.0.zip");
    fs.writeFileSync(zipPath, builtA.zipBytes);
    const inspected = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `import json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    out = []
    for info in z.infolist():
        attrs = info.external_attr >> 16
        mode = "120000" if stat.S_ISLNK(attrs) else ("100755" if attrs & stat.S_IXUSR else "100644")
        out.append({"path": info.filename, "mode": mode, "date": list(info.date_time), "text": z.read(info).decode("utf-8")})
    print(json.dumps(out))`,
          zipPath,
        ],
        { encoding: "utf8" },
      ),
    );
    assert.deepEqual(
      inspected.map((x) => [x.path, x.mode, x.date]),
      [
        ["SKILL.md", "100644", [1980, 1, 1, 0, 0, 0]],
        ["alias.md", "120000", [1980, 1, 1, 0, 0, 0]],
        ["assets/data.csv", "100644", [1980, 1, 1, 0, 0, 0]],
        ["scripts/run.sh", "100755", [1980, 1, 1, 0, 0, 0]],
      ],
    );
    assert.equal(inspected.find((x) => x.path === "alias.md").text, "SKILL.md");
    assert.equal(inspected.find((x) => x.path === "assets/data.csv").text, "a,b\n1,2\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GitHub release receipt binding, verification, and tamper rejection", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-assets-receipt-"));
  const assetsDir = path.join(dir, "out-assets");
  try {
    const git = initGitRepo(dir);
    writeRel(
      dir,
      "skills/sample/manifest.json",
      JSON.stringify({
        id: "skills/sample",
        type: "skill",
        version: "1.0.0",
        owner_github: "alice",
        owner_github_id: "11",
        license: "MIT",
        entrypoints: { skill: "payload/SKILL.md", readme: "readme.md" },
      }),
    );
    writeRel(dir, "skills/sample/readme.md", "# Sample\n");
    writeRel(dir, "skills/sample/payload/SKILL.md", "# Sample Skill\n");
    writeRel(dir, "skills/sample/payload/ref.txt", "hello\n");
    git("add", "-A");
    git("commit", "-m", "add sample");
    const commitSha = git("rev-parse", "HEAD");
    const files = readGitPackageTree(dir, commitSha, "skills/sample");
    const contentSha = packageContentSha256(files, []);

    const snapshot = {
      repo: "shiko-ai/agora-of-ai",
      head_sha: commitSha,
      releases: [
        {
          id: "skills/sample",
          version: "1.0.0",
          commit_sha: commitSha,
          content_sha256: contentSha,
          dependency_lock: [],
          source: "community",
        },
      ],
    };

    // Dry run produces ZIP & manifest with asset_id = null.
    const dry = buildReleaseAssetsManifest({
      repoRoot: dir,
      snapshot,
      scope: "local_dry_run",
      assetsDir,
      generatedAt: "2026-12-01T00:00:00.000Z",
    });
    assert.equal(dry.manifest.entries.length, 1);
    assert.equal(dry.manifest.entries[0].github_asset.asset_id, null);
    assert.equal(verifyReleaseAssetsManifest({ repoRoot: dir, manifest: dry.manifest, assetsDir }).ok, true);

    // github_release without receipts MUST fail.
    assert.throws(
      () => buildReleaseAssetsManifest({ repoRoot: dir, snapshot, scope: "github_release" }),
      /缺少匹配仓库与完整三元组的上传回执/,
    );

    const entry = dry.manifest.entries[0];
    const tag = makeReleaseTag("skills/sample", "1.0.0", commitSha);
    const validReceipt = {
      repo: "shiko-ai/agora-of-ai",
      id: "skills/sample",
      version: "1.0.0",
      commit_sha: commitSha,
      release_id: 7001,
      release_tag: tag,
      release_immutable: false,
      asset_id: 9001,
      asset_name: entry.filename,
      size: entry.size,
      sha256: entry.sha256,
    };

    // Missing required fields (repo, release_id, size, sha256, asset_name, release_tag, release_immutable) MUST fail.
    for (const field of ["repo", "release_id", "asset_id", "release_tag", "asset_name", "size", "sha256", "release_immutable"]) {
      const broken = { ...validReceipt };
      delete broken[field];
      assert.throws(
        () => buildReleaseAssetsManifest({ repoRoot: dir, snapshot, scope: "github_release", receipts: [broken] }),
        `expected missing ${field} to throw`,
      );
    }

    // Wrong repo, mismatched size/sha256, or spoofed api_url/download_url MUST fail.
    assert.throws(
      () =>
        buildReleaseAssetsManifest({
          repoRoot: dir,
          snapshot,
          scope: "github_release",
          receipts: [{ ...validReceipt, repo: "evil/agora-of-ai" }],
        }),
      /缺少匹配仓库与完整三元组的上传回执/,
    );
    assert.throws(
      () =>
        buildReleaseAssetsManifest({
          repoRoot: dir,
          snapshot,
          scope: "github_release",
          receipts: [{ ...validReceipt, size: entry.size + 1 }],
        }),
      /回执缺少或匹配失败 size/,
    );
    assert.throws(
      () =>
        buildReleaseAssetsManifest({
          repoRoot: dir,
          snapshot,
          scope: "github_release",
          receipts: [{ ...validReceipt, api_url: "https://evil.example/assets/9001" }],
        }),
      /回执 api_url/,
    );
    assert.throws(
      () =>
        buildReleaseAssetsManifest({
          repoRoot: dir,
          snapshot,
          scope: "github_release",
          receipts: [{ ...validReceipt, download_url: "https://evil.example/sample-1.0.0.zip" }],
        }),
      /回执 download_url/,
    );

    // Matching receipt succeeds and derives canonical api_url/download_url.
    const prod = buildReleaseAssetsManifest({
      repoRoot: dir,
      snapshot,
      scope: "github_release",
      assetsDir,
      receipts: [validReceipt],
    });
    assert.equal(prod.manifest.entries[0].github_asset.asset_id, 9001);
    assert.equal(prod.manifest.entries[0].github_asset.api_url, "https://api.github.com/repos/shiko-ai/agora-of-ai/releases/assets/9001");

    // Verifying github_release manifest WITHOUT external receipts MUST fail (no self-trust).
    assert.throws(
      () => verifyReleaseAssetsManifest({ repoRoot: dir, manifest: prod.manifest, assetsDir }),
      /必须提供外部上传回执/,
    );
    // Verifying with mismatched external receipt asset_id MUST fail.
    assert.throws(
      () =>
        verifyReleaseAssetsManifest({
          repoRoot: dir,
          manifest: prod.manifest,
          assetsDir,
          receipts: [{ ...validReceipt, asset_id: 9999 }],
        }),
      /重建结果不一致/,
    );
    // Verifying with matching external receipt passes.
    assert.equal(verifyReleaseAssetsManifest({ repoRoot: dir, manifest: prod.manifest, assetsDir, receipts: [validReceipt] }).ok, true);

    // Passing non-empty receipts to local_dry_run MUST fail on BOTH generate and --verify (ZIP and single-file).
    assert.throws(
      () => buildReleaseAssetsManifest({ repoRoot: dir, snapshot, scope: "local_dry_run", receipts: [validReceipt] }),
      /local_dry_run 模式不接受上传回执/,
    );
    assert.throws(
      () => verifyReleaseAssetsManifest({ repoRoot: dir, manifest: dry.manifest, assetsDir, receipts: [validReceipt] }),
      /local_dry_run 模式不接受上传回执/,
    );

    // Tampering with disk ZIP MUST fail verification.
    fs.appendFileSync(dry.writtenAssets[0].path, Buffer.from("tamper"));
    assert.throws(
      () => verifyReleaseAssetsManifest({ repoRoot: dir, manifest: prod.manifest, assetsDir, receipts: [validReceipt] }),
      /磁盘 ZIP 文件字节或 SHA-256 与映射不符/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("single-file Skill pins commit blob and official executable enforces regular files & empty lock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-assets-official-"));
  try {
    const git = initGitRepo(dir);
    // 1. Single-file legacy Skill
    writeRel(
      dir,
      "skills/one-file/manifest.json",
      JSON.stringify({
        id: "skills/one-file",
        type: "skill",
        version: "1.0.0",
        owner_github: "official",
        license: "Apache-2.0",
        entrypoints: { skill: "SKILL.md", readme: "readme.md" },
      }),
    );
    writeRel(dir, "skills/one-file/readme.md", "# One File\n");
    writeRel(dir, "skills/one-file/SKILL.md", "# One File Skill\n");

    // 2. Official executable channel
    writeRel(
      dir,
      "channels/demo-chan/manifest.json",
      JSON.stringify({
        id: "channels/demo-chan",
        type: "channel",
        version: "1.0.0",
        owner_github: "official",
        license: "Apache-2.0",
        dependencies: {},
        entrypoints: {
          plugin: "plugin.tar.gz",
          signature: "plugin.tar.gz.sig",
          publisher_key: "publisher.pub",
          readme: "readme.md",
        },
      }),
    );
    writeRel(dir, "channels/demo-chan/plugin.tar.gz", Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01]));
    writeRel(dir, "channels/demo-chan/plugin.tar.gz.sig", Buffer.alloc(64, 7));
    writeRel(dir, "channels/demo-chan/publisher.pub", "-----BEGIN PUBLIC KEY-----\nDEMO\n-----END PUBLIC KEY-----\n");
    writeRel(dir, "channels/demo-chan/readme.md", "# Demo Channel\n");

    // 3. Invalid official executable with symlink signature
    writeRel(
      dir,
      "channels/bad-chan/manifest.json",
      JSON.stringify({
        id: "channels/bad-chan",
        type: "channel",
        version: "1.0.0",
        owner_github: "official",
        license: "Apache-2.0",
        dependencies: {},
        entrypoints: {
          plugin: "plugin.tar.gz",
          signature: "plugin.tar.gz.sig",
          publisher_key: "publisher.pub",
        },
      }),
    );
    writeRel(dir, "channels/bad-chan/plugin.tar.gz", Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x02]));
    writeRel(dir, "channels/bad-chan/publisher.pub", "-----BEGIN PUBLIC KEY-----\nDEMO\n-----END PUBLIC KEY-----\n");
    fs.symlinkSync("publisher.pub", path.join(dir, "channels/bad-chan/plugin.tar.gz.sig"));

    git("add", "-A");
    git("commit", "-m", "add single skill and channels");
    const commitSha = git("rev-parse", "HEAD");

    const oneFiles = readGitPackageTree(dir, commitSha, "skills/one-file");
    const oneEntry = buildReleaseAssetEntry({
      repoRoot: dir,
      repo: "shiko-ai/agora-of-ai",
      release: {
        id: "skills/one-file",
        version: "1.0.0",
        commit_sha: commitSha,
        content_sha256: packageContentSha256(oneFiles, []),
        dependency_lock: [],
        source: "official",
      },
    });
    assert.equal(oneEntry.entry.kind, "skill_file");
    assert.equal(oneEntry.zipBytes, null);
    assert.equal(oneEntry.entry.filename, "SKILL.md");
    assert.equal(
      oneEntry.entry.github_blob.raw_url,
      `https://raw.githubusercontent.com/shiko-ai/agora-of-ai/${commitSha}/skills/one-file/SKILL.md`,
    );
    assert.throws(
      () =>
        buildReleaseAssetEntry({
          repoRoot: dir,
          repo: "shiko-ai/agora-of-ai",
          release: {
            id: "skills/one-file",
            version: "1.0.0",
            commit_sha: commitSha,
            content_sha256: packageContentSha256(oneFiles, []),
            dependency_lock: [],
            source: "official",
          },
          scope: "local_dry_run",
          receipts: [{ id: "skills/one-file" }],
        }),
      /local_dry_run 模式不接受上传回执/,
    );

    const chanFiles = readGitPackageTree(dir, commitSha, "channels/demo-chan");
    const chanSeal = packageContentSha256(chanFiles, []);
    const chanEntry = buildReleaseAssetEntry({
      repoRoot: dir,
      repo: "shiko-ai/agora-of-ai",
      release: {
        id: "channels/demo-chan",
        version: "1.0.0",
        commit_sha: commitSha,
        content_sha256: chanSeal,
        dependency_lock: [],
        source: "official",
      },
    });
    assert.equal(chanEntry.entry.kind, "official_executable");
    assert.deepEqual(chanEntry.entry.dependency_lock, []);
    assert.equal(chanEntry.entry.archive.path, "plugin.tar.gz");
    assert.equal(chanEntry.entry.signature.size, 64);
    assert.equal(chanEntry.entry.publisher_key.mode, "100644");

    // Non-empty dependency lock MUST be rejected for official executable.
    const fakeLock = [{ id: "skills/one-file", version: "1.0.0", commit_sha: commitSha, content_sha256: oneEntry.entry.content_sha256 }];
    assert.throws(
      () =>
        buildReleaseAssetEntry({
          repoRoot: dir,
          repo: "shiko-ai/agora-of-ai",
          release: {
            id: "channels/demo-chan",
            version: "1.0.0",
            commit_sha: commitSha,
            content_sha256: packageContentSha256(chanFiles, fakeLock),
            dependency_lock: fakeLock,
            source: "official",
          },
        }),
      /空依赖锁/,
    );

    // Symlink signature MUST be rejected for official executable.
    const badFiles = readGitPackageTree(dir, commitSha, "channels/bad-chan");
    assert.throws(
      () =>
        buildReleaseAssetEntry({
          repoRoot: dir,
          repo: "shiko-ai/agora-of-ai",
          release: {
            id: "channels/bad-chan",
            version: "1.0.0",
            commit_sha: commitSha,
            content_sha256: packageContentSha256(badFiles, []),
            dependency_lock: [],
            source: "official",
          },
        }),
      /非空正规文件/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native_file covers MCP and all 4 template types with dependency_lock seal and strict entrypoint checks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-assets-native-"));
  try {
    const git = initGitRepo(dir);
    const cases = [
      { id: "mcps/demo-clock", type: "mcp", key: "mcp", file: "mcp.json", body: '{"id":"mcps/demo-clock","transport":"stdio"}\n' },
      { id: "identity-templates/demo-lead", type: "identity_template", key: "identity", file: "identity.json", body: '{"role":"architect"}\n' },
      { id: "group-templates/demo-team", type: "group_template", key: "group", file: "group.json", body: '{"members":["identity-templates/demo-lead"]}\n' },
      { id: "secretary-templates/demo-sec", type: "secretary_template", key: "secretary", file: "secretary.json", body: '{"identity":"identity-templates/demo-lead"}\n' },
      { id: "provider-presets/demo-openrouter", type: "provider_preset", key: "preset", file: "preset.json", body: '{"provider":"openrouter"}\n' },
    ];
    for (const c of cases) {
      writeRel(
        dir,
        `${c.id}/manifest.json`,
        JSON.stringify({
          id: c.id,
          type: c.type,
          version: "1.0.0",
          owner_github: "official",
          license: "Apache-2.0",
          entrypoints: { [c.key]: c.file, readme: "readme.md" },
        }),
      );
      writeRel(dir, `${c.id}/readme.md`, `# ${c.id}\n`);
      writeRel(dir, `${c.id}/${c.file}`, c.body);
    }

    // Invalid symlink native entrypoint
    writeRel(
      dir,
      "mcps/bad-link/manifest.json",
      JSON.stringify({
        id: "mcps/bad-link",
        type: "mcp",
        version: "1.0.0",
        owner_github: "official",
        license: "Apache-2.0",
        entrypoints: { mcp: "mcp.json", readme: "readme.md" },
      }),
    );
    writeRel(dir, "mcps/bad-link/readme.md", "# Bad\n");
    fs.symlinkSync("readme.md", path.join(dir, "mcps/bad-link/mcp.json"));

    git("add", "-A");
    git("commit", "-m", "add native resources");
    const commitSha = git("rev-parse", "HEAD");

    const identityFiles = readGitPackageTree(dir, commitSha, "identity-templates/demo-lead");
    const identityLockPin = {
      id: "identity-templates/demo-lead",
      version: "1.0.0",
      commit_sha: commitSha,
      content_sha256: packageContentSha256(identityFiles, []),
    };

    const releases = cases.map((c) => {
      const files = readGitPackageTree(dir, commitSha, c.id);
      const lock = c.type === "group_template" || c.type === "secretary_template" ? [identityLockPin] : [];
      return {
        id: c.id,
        version: "1.0.0",
        commit_sha: commitSha,
        content_sha256: packageContentSha256(files, lock),
        dependency_lock: lock,
        source: "official",
      };
    });

    const built = buildReleaseAssetsManifest({
      repoRoot: dir,
      snapshot: { repo: "shiko-ai/agora-of-ai", head_sha: commitSha, releases },
      scope: "github_release",
      generatedAt: "2026-12-01T00:00:00.000Z",
    });
    assert.equal(built.manifest.entry_count, 5);
    for (const c of cases) {
      const entry = built.manifest.entries.find((e) => e.id === c.id);
      assert.ok(entry, "missing native_file entry for " + c.id);
      assert.equal(entry.kind, "native_file");
      assert.equal(entry.filename, c.file);
      assert.equal(entry.media_type, "application/json");
      assert.equal(entry.sha256, sha256(Buffer.from(c.body)));
      assert.equal(entry.github_asset, undefined);
      assert.equal(
        entry.github_blob.raw_url,
        `https://raw.githubusercontent.com/shiko-ai/agora-of-ai/${commitSha}/${c.id}/${c.file}`,
      );
      if (c.type === "group_template" || c.type === "secretary_template") {
        assert.equal(entry.dependency_lock.length, 1);
      }
    }
    // Verifying github_release manifest with only native_file entries requires no ZIP receipts.
    assert.equal(verifyReleaseAssetsManifest({ repoRoot: dir, manifest: built.manifest }).ok, true);

    // Changing dependency_lock without matching content_sha256 MUST fail.
    const groupRelease = releases.find((r) => r.id === "group-templates/demo-team");
    assert.throws(
      () =>
        buildReleaseAssetEntry({
          repoRoot: dir,
          repo: "shiko-ai/agora-of-ai",
          release: { ...groupRelease, dependency_lock: [] },
          scope: "local_dry_run",
        }),
      /content_sha256 不一致/,
    );

    // Symlink native entrypoint MUST fail.
    const badFiles = readGitPackageTree(dir, commitSha, "mcps/bad-link");
    assert.throws(
      () =>
        buildReleaseAssetEntry({
          repoRoot: dir,
          repo: "shiko-ai/agora-of-ai",
          release: {
            id: "mcps/bad-link",
            version: "1.0.0",
            commit_sha: commitSha,
            content_sha256: packageContentSha256(badFiles, []),
            dependency_lock: [],
            source: "official",
          },
          scope: "local_dry_run",
        }),
      /必须为正规文件/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDeterministicZip rejects duplicate or unsafe paths", () => {
  assert.throws(
    () =>
      buildDeterministicZip([
        { path: "SKILL.md", mode: "100644", bytes: Buffer.from("a") },
        { path: "SKILL.md", mode: "100644", bytes: Buffer.from("b") },
      ]),
    /重复路径/,
  );
  assert.throws(
    () => buildDeterministicZip([{ path: "../escape.txt", mode: "100644", bytes: Buffer.from("a") }]),
    /不安全/,
  );
});
