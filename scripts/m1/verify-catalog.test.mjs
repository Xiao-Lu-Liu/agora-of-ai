import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const verifyScript = fileURLToPath(new URL("./verify-catalog.mjs", import.meta.url));
const REV2_SHA = "922f587ac19c6560bcfedc2835530e93513bc6bb";
const REV3_SHA = "fdb8dd46b43e8bc7cffd2e63f212fbfc1703ae67";
const CONTENT_SHA = "fd254a04ec9ed90aac806a6300038544fb2b52ed";

function runVerify(repo, ref) {
  return spawnSync(process.execPath, [verifyScript, "--repo", repo, ref], { encoding: "utf8" });
}

async function makeClone(t) {
  const clone = await mkdtemp(join(tmpdir(), "agora-verify-4319-"));
  t.after(() => rm(clone, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--no-local", "--quiet", repoRoot, clone], { stdio: ["ignore", "pipe", "pipe"] });
  const git = args =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: clone,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  return { clone, git };
}

test("verify-catalog verifies frozen rev-2 (922f587) and Actions source-backfill rev-3 (fdb8dd4)", { timeout: 90_000 }, async t => {
  const { clone } = await makeClone(t);

  const rev2 = runVerify(clone, REV2_SHA);
  assert.equal(rev2.status, 0, rev2.stderr);
  const rev2Out = JSON.parse(rev2.stdout);
  assert.equal(rev2Out.catalog_revision, 2);
  assert.equal(rev2Out.head_sha, CONTENT_SHA);
  assert.equal(rev2Out.item_count, 28);

  const rev3 = runVerify(clone, REV3_SHA);
  assert.equal(rev3.status, 0, rev3.stderr);
  const rev3Out = JSON.parse(rev3.stdout);
  assert.equal(rev3Out.catalog_revision, 3);
  assert.equal(rev3Out.head_sha, REV2_SHA);
  assert.equal(rev3Out.item_count, 28);
});

test("verify-catalog rejects tampered catalog_revision, stale/index head_sha, and unbuilt bumps on rev-3", { timeout: 120_000 }, async t => {
  const { clone, git } = await makeClone(t);
  git(["checkout", "--quiet", "-B", "test-rev3", REV3_SHA]);
  const manifestPath = join(clone, "manifest.json");
  const rev3Manifest = JSON.parse(await readFile(manifestPath, "utf8"));

  // Tamper catalog_revision down (3 -> 2)
  await writeFile(manifestPath, JSON.stringify({ ...rev3Manifest, catalog_revision: 2 }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Tamper rev3 down to 2"]);
  const down = runVerify(clone, "HEAD");
  assert.notEqual(down.status, 0);
  assert.match(down.stderr, /CATALOG_REVISION_MISMATCH: expected catalog_revision 3 from Git history, got 2/);

  // Tamper catalog_revision up (3 -> 4)
  git(["reset", "--hard", REV3_SHA]);
  await writeFile(manifestPath, JSON.stringify({ ...rev3Manifest, catalog_revision: 4 }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Tamper rev3 up to 4"]);
  const up = runVerify(clone, "HEAD");
  assert.notEqual(up.status, 0);
  assert.match(up.stderr, /CATALOG_REVISION_MISMATCH: expected catalog_revision 3 from Git history, got 4/);

  // Tamper head_sha to stale commit (fd254a04...)
  git(["reset", "--hard", REV3_SHA]);
  await writeFile(manifestPath, JSON.stringify({ ...rev3Manifest, head_sha: CONTENT_SHA }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Tamper head_sha to stale fd254a04"]);
  const staleHead = runVerify(clone, "HEAD");
  assert.notEqual(staleHead.status, 0);
  assert.match(staleHead.stderr, /CATALOG_HEAD_SHA_MISMATCH/);

  // Tamper head_sha to index commit (fdb8dd46...)
  git(["reset", "--hard", REV3_SHA]);
  await writeFile(manifestPath, JSON.stringify({ ...rev3Manifest, head_sha: REV3_SHA }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Tamper head_sha to index commit"]);
  const indexHead = runVerify(clone, "HEAD");
  assert.notEqual(indexHead.status, 0);
  assert.match(indexHead.stderr, /CATALOG_HEAD_SHA_MISMATCH/);

  // Package version bump on top of rev 3 without rebuilding manifest.json -> expects rev 4, got 3
  git(["reset", "--hard", REV3_SHA]);
  const astraPath = join(clone, "identity-templates", "astra", "manifest.json");
  const astraDoc = JSON.parse(await readFile(astraPath, "utf8"));
  await writeFile(astraPath, JSON.stringify({ ...astraDoc, version: "1.0.1" }, null, 2) + "\n");
  git(["add", "identity-templates/astra/manifest.json"]);
  git(["commit", "-m", "Bump astra without rebuilding manifest"]);
  const outdated = runVerify(clone, "HEAD");
  assert.notEqual(outdated.status, 0);
  assert.match(outdated.stderr, /CATALOG_REVISION_MISMATCH: expected catalog_revision 4 from Git history, got 3/);
});

test("verify-catalog rejects forged source-backfill commits on pre-source rev-2", { timeout: 120_000 }, async t => {
  const { clone, git } = await makeClone(t);
  git(["checkout", "--quiet", "-B", "test-rev2-attacks", REV2_SHA]);
  const manifestPath = join(clone, "manifest.json");
  const rev2Manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const backfilledReleases = rev2Manifest.releases.map(r => ({ ...r, source: "official" }));

  // Bump catalog_revision 2 -> 3 WITHOUT backfilling source
  await writeFile(manifestPath, JSON.stringify({ ...rev2Manifest, catalog_revision: 3, head_sha: REV2_SHA }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Forge rev 3 without source backfill"]);
  const noSource = runVerify(clone, "HEAD");
  assert.notEqual(noSource.status, 0);
  assert.match(noSource.stderr, /CATALOG_REVISION_MISMATCH: expected catalog_revision 2 from Git history, got 3/);

  // Backfill source WITH forged catalog_revision 4 (skipping 3)
  git(["reset", "--hard", REV2_SHA]);
  await writeFile(manifestPath, JSON.stringify({ ...rev2Manifest, releases: backfilledReleases, catalog_revision: 4, head_sha: REV2_SHA }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Forge rev 4 during source backfill"]);
  const skipRev = runVerify(clone, "HEAD");
  assert.notEqual(skipRev.status, 0);
  assert.match(skipRev.stderr, /CATALOG_REVISION_MISMATCH: expected catalog_revision 2 from Git history, got 4/);

  // Backfill source WITH stale head_sha (fd254a04...)
  git(["reset", "--hard", REV2_SHA]);
  await writeFile(manifestPath, JSON.stringify({ ...rev2Manifest, releases: backfilledReleases, catalog_revision: 3, head_sha: CONTENT_SHA }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Forge stale head_sha during source backfill"]);
  const badBackfillHead = runVerify(clone, "HEAD");
  assert.notEqual(badBackfillHead.status, 0);
  assert.match(badBackfillHead.stderr, /CATALOG_REVISION_MISMATCH|CATALOG_HEAD_SHA_MISMATCH/);
});
