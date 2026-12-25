import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { releaseFileSetDigest, TrustedRootReleaseManager } from "../src/deployment-release";
import { ledgerWriteResults } from "../src/ledger-write-results";
import { migrationAudits, schemaVersion } from "../src/migration-audit";
import { publishSqliteBackup } from "../src/verified-sqlite-backup";
import { currentProcessIdentity } from "../src/runtime-identity";

const scratch = mkdtempSync("/tmp/concierge-schema-plan-release-admission-");
const releaseRoot = join(scratch, "runtime"), install = join(scratch, "install"), bin = join(scratch, "bin");
for (const path of [join(releaseRoot, "releases"), install, bin]) mkdirSync(path, {recursive: true});
const source = join(scratch, "state.db"), repo = resolve(import.meta.dir, "../..");
const manager = new TrustedRootReleaseManager({repositoryRoot: repo, releaseRoot, installRoot: install, bunExecutable: process.execPath});
const migrator = join(repo, "bot/scripts/migrate-deployment-repair.ts");
const cli = join(repo, "bot/scripts/release-manager.ts");
const env = {...process.env, CONCIERGE_STATE_DIR: scratch, CONCIERGE_REPO: repo, CONCIERGE_SERVICE: "fixture.service",
  CONCIERGE_DEPLOYMENT_RELEASE_ROOT: releaseRoot, CONCIERGE_DEPLOYMENT_RUNTIME_DIR: install, PATH: `${bin}:${process.env.PATH}`};
const run = (...cmd: string[]) => Bun.spawnSync({cmd, env});
function checked(result: ReturnType<typeof run>) {
  assert.equal(result.exitCode, 0, result.stderr.toString() + result.stdout.toString());
  return result.stdout.toString();
}
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

try {
  symlinkSync(process.execPath, join(install, "bun"));
  writeFileSync(join(bin, "systemctl"), [
    "#!/bin/sh", "test \"$1\" = show && test \"$2\" = fixture.service || exit 99",
    "printf 'LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\nJob=\n'",
  ].join("\n"), {mode: 0o700});
  const entry = join(scratch, "candidate.ts");
  writeFileSync(entry, [
    `await import(${JSON.stringify(join(repo, "bot/src/state.ts"))});`,
    `await import(${JSON.stringify(join(repo, "bot/src/deployment-state.ts"))});`,
    'console.log("candidate ready");',
  ].join("\n"));
  for (const app of [migrator, entry])
    assert((await Bun.build({entrypoints: [app], outdir: scratch, target: "bun"})).success);

  function artifact(id: string, guarded: boolean) {
    const staged = join(scratch, `build-${id}`);
    mkdirSync(join(staged, "bot/src"), {recursive: true});
    mkdirSync(join(staged, "control"));
    const files = {
      "bot/src/index.js": (guarded ? readFileSync(join(scratch, "candidate.js"), "utf8") : 'console.log("last known good ready");') + `\n// ${id}\n`,
      "control/deploy.sh": "#!/bin/sh\n",
      "control/deployment-repair.js": "",
      "control/release-manager.js": "",
      "control/deployment-control-launcher.sh": "#!/bin/sh\n",
      "control/deployment-launcher.sh": readFileSync(join(repo, "bot/scripts/deployment-launcher.sh"), "utf8"),
      "control/migrate-deployment-repair.js": readFileSync(join(scratch, "migrate-deployment-repair.js"), "utf8"),
      "control/ledger-read.py": readFileSync(join(repo, "scripts/ledger-read.py"), "utf8"),
    };
    for (const [file, contents] of Object.entries(files)) writeFileSync(join(staged, file), contents, {mode: 0o444});
    const unsigned = {format: 2, git_commit: id.repeat(40), control_git_commit: id.repeat(40),
      source_tree_digest: hash(id), control_source_tree_digest: hash(id), compatibility_digest: hash("fixture"),
      runtime_digest: releaseFileSetDigest(staged, Object.keys(files)),
      files: Object.fromEntries(Object.entries(files).map(([file, contents]) => [file, hash(contents)]))};
    const manifest = {...unsigned, artifact_digest: hash(JSON.stringify(unsigned))};
    writeFileSync(join(staged, "manifest.json"), JSON.stringify(manifest), {mode: 0o444});
    const path = join(releaseRoot, "releases", manifest.artifact_digest);
    renameSync(staged, path);
    for (const dir of ["bot/src", "bot", "control", ""]) checked(run("/bin/chmod", "0555", join(path, dir)));
    return {path, manifest: manager.verify(path)};
  }

  const lkg = artifact("a", false), superseded = artifact("b", true), interrupted = artifact("c", true), normal = artifact("d", true);
  checked(run(process.execPath, migrator, "--empty-schema"));
  const db = ledgerWriteResults(new Database(source));
  db.exec("DROP TABLE deployment_schema_admissions; DROP TABLE deployment_migration_audits; DROP INDEX executions_turn");
  const migrationCopy = join(scratch, "fixture-verified.db");
  publishSqliteBackup(source, migrationCopy);
  const seed = join(scratch, "deployment-state-fixture.ts");
  writeFileSync(seed, [
    `const d = await import(${JSON.stringify(join(repo, "bot/src/deployment-state.ts"))});`,
    "const [path, pid, bootId, startTicks] = process.argv.slice(2);",
    'const manifest = await Bun.file(path + "/manifest.json").json();',
    "const {run} = d.requestOperatorDeployment();",
    "d.claimDeploymentRun({runId:run.id,pid:Number(pid),bootId,startTicks});",
    "d.recordDeploymentReleasePrepared(run.id,path,manifest);",
    "console.log(run.id);",
  ].join("\n"));
  const identity = currentProcessIdentity();
  const prepare = (path: string) => checked(run(process.execPath, seed, path,
    String(identity.pid), identity.bootId, identity.startTicks)).trim();
  const activate = (path: string, id: string) => checked(run(process.execPath, cli, "activate",
    "--run-id", id, "--artifact", path, "--allow-supersede"));
  const recovery = () => checked(run(process.execPath, join(repo, "bot/scripts/recover-deployment.ts")));
  const oldLauncher = join(scratch, "installed-old-launcher.sh");
  writeFileSync(oldLauncher, checked(run("git", "show", "33f4fb6d:bot/scripts/deployment-launcher.sh")));
  const launch = () => run("/usr/bin/bash", oldLauncher);

  const healthy = prepare(lkg.path);
  assert.match(activate(lkg.path, healthy), /"status":"activated"/);
  manager.activateControl(lkg.path);
  checked(run(process.execPath, cli, "promote", "--run-id", healthy, "--artifact", lkg.path, "--artifact-digest", lkg.manifest.artifact_digest));
  db.query("UPDATE deployment_runs SET status='succeeded' WHERE id=?").run(healthy);
  assert.match(checked(launch()), /last known good ready/);

  const replaced = prepare(superseded.path);
  db.query("UPDATE deployment_runs SET desired_commit=? WHERE id=?").run(interrupted.manifest.git_commit, replaced);
  assert.match(activate(superseded.path, replaced), /"status":"superseded"/);
  assert.equal(manager.currentArtifactPath(), lkg.path);
  db.query("UPDATE deployment_runs SET status='failed' WHERE id=?").run(replaced);

  const dead = prepare(interrupted.path);
  assert.match(activate(interrupted.path, dead), /"status":"activated"/);
  const beforeCrash = schemaVersion(db);
  assert.match(recovery(), /"status":"clean"/); // old coordinator died but deployment runner is alive
  const refused = launch();
  assert.notEqual(refused.exitCode, 0);
  assert.match(refused.stderr.toString(), /offline schema migration has not admitted/);
  assert.equal(schemaVersion(db), beforeCrash);
  assert.equal(migrationAudits(db).length, 0);
  assert(!db.query("SELECT 1 FROM sqlite_schema WHERE name='executions_turn'").get());
  db.query("UPDATE deployment_runs SET runner_start_ticks='gone' WHERE id=?").run(dead);
  assert.match(recovery(), new RegExp(lkg.manifest.git_commit));
  assert.equal(manager.currentArtifactPath(), lkg.path);
  assert.match(checked(launch()), /last known good ready/);
  assert.equal(schemaVersion(db), beforeCrash);
  db.query("UPDATE deployment_runs SET status='failed' WHERE id=?").run(dead);

  const newest = prepare(normal.path);
  assert.match(activate(normal.path, newest), /"status":"activated"/);
  checked(run(process.execPath, join(normal.path, "control/migrate-deployment-repair.js"), "--schema-only", "--backup-path", migrationCopy));
  const audits = migrationAudits(db);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.release, normal.manifest.git_commit);
  assert(existsSync(audits[0]!.backup_path));
  const admittedVersion = schemaVersion(db);
  assert.match(checked(launch()), /candidate ready/);
  assert.equal(schemaVersion(db), admittedVersion);
  manager.activate(superseded.path);
  assert.match(launch().stderr.toString(), /offline schema migration has not admitted/);
  assert.match(checked(run(process.execPath, join(superseded.path, "control/migrate-deployment-repair.js"), "--schema-only")), /"status":"unchanged"/);
  assert.match(checked(launch()), /candidate ready/);
  assert.equal(migrationAudits(db).length, 1);
  db.close();
  console.log("Schema admission: supersession retained the pointer; restart refused an unmigrated candidate; dead runner restored LKG; changed and unchanged migrations admitted their exact binaries.");
} finally {
  Bun.spawnSync(["/bin/chmod", "-R", "u+w", scratch]);
  rmSync(scratch, {recursive: true, force: true});
}
