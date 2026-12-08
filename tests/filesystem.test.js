const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const archiver = require("archiver");
const { createWriteStream } = require("node:fs");
const { pipeline } = require("node:stream/promises");

const app = path.resolve(__dirname, "../app.js");
const photo = "2025/01/lost-300x200.jpg";

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "wp-oic-test-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const uploads = path.join(cwd, "uploads");
  const backupDir = path.join(cwd, "backups");
  await fs.mkdir(uploads);
  async function put(name, contents = "fixture") {
    const file = path.join(uploads, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
  function run(args, preload) {
    const result = spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), app,
      "--uploads", uploads, "--backup-dir", backupDir, ...args], { cwd, encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    return result;
  }
  async function hook(code) {
    const file = path.join(cwd, "preload.cjs");
    await fs.writeFile(file, code);
    return file;
  }
  return { cwd, uploads, backupDir, put, run, hook, file: name => path.join(uploads, name) };
}

function success(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

async function makeZip(file, records, entries, alter) {
  const archive = archiver("zip", { store: true });
  const written = pipeline(archive, createWriteStream(file, { flags: "wx" }));
  const manifest = { totalFiles: records.length, totalSize: records.reduce((sum, record) => sum + record.size, 0), files: records };
  archive.append(JSON.stringify(manifest), { name: "manifest.json" });
  for (const [name, contents] of entries) archive.append(contents, { name });
  await Promise.all([written, archive.finalize()]);
  if (alter) {
    const bytes = await fs.readFile(file);
    alter(bytes);
    await fs.writeFile(file, bytes);
  }
}

test("finds exact parent families, preserves ambiguous originals and scans only YYYY/MM", async t => {
  const f = await fixture(t);
  const names = [
    "a.jpg", "a-300x200.jpg", "a-scaled-300x200.jpg", "a-e1234-300x200.jpg",
    "a-scaled-e1234-300x200.jpg", "a-e1234-scaled-300x200.jpg", "a-300x200.jpg.webp",
    "b-scaled.jpg", "b-scaled-e1234-300x200.jpg", "c-e1234.png", "c-e1234-300x200.png",
    "d.jpg.webp", "d-scaled-300x200.jpg.webp", "native.webp", "native-300x200.webp",
    "dimension-10x20.png", "dimension-10x20-30x40.png", "literal-scaled.jpg",
    "case.JPG", "case-300x200.jpg", "lost-extra.jpg", "lost-300x200.jpg",
    "missing-scaled-e1234-30x40.JPG.WEBP",
  ];
  for (const name of names) await f.put("2025/01/" + name);
  for (const name of ["root-30x40.jpg", "2025/year-30x40.jpg", "2025/13/invalid-30x40.jpg", "2025/01/nested/deep-30x40.jpg"]) {
    await f.put(name);
  }
  const wrongCaseLookup = await fs.stat(f.file("2025/01/case.jpg")).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const result = f.run(["--dry-run"]);
  success(result);
  const actual = result.stdout.split(/\r?\n/).filter(line => line.startsWith("CANDIDATE ")).sort();
  const expected = ["CANDIDATE " + photo, "CANDIDATE 2025/01/missing-scaled-e1234-30x40.JPG.WEBP"];
  if (!wrongCaseLookup) expected.push("CANDIDATE 2025/01/case-300x200.jpg");
  assert.deepEqual(actual, expected.sort());
  await fs.access(f.file(photo));
  await assert.rejects(fs.stat(f.backupDir), { code: "ENOENT" });
});

test("directory read failures abort cleanup", async t => {
  const f = await fixture(t);
  await f.put(photo);
  const hook = await f.hook(String.raw`
    const fs = require("node:fs/promises");
    const original = fs.readdir;
    fs.readdir = (name, ...args) => String(name).endsWith(require("node:path").sep + "01")
      ? Promise.reject(Object.assign(new Error("Injected read failure"), { code: "EACCES" }))
      : original(name, ...args);
  `);
  const result = f.run(["--clean"], hook);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Injected read failure/);
  assert.doesNotMatch(result.stdout, /CANDIDATE/);
  await fs.access(f.file(photo));
  await assert.rejects(fs.stat(f.backupDir), { code: "ENOENT" });
});

test("backup directory and ZIP verification failures leave originals intact", async t => {
  const f = await fixture(t);
  await f.put(photo);
  await fs.writeFile(f.backupDir, "blocked");
  assert.equal(f.run(["--clean"]).status, 1);
  await fs.unlink(f.backupDir);
  const hook = await f.hook(
    'const unzipper = require(' + JSON.stringify(require.resolve("unzipper")) + ');' +
    'unzipper.Open.file = async () => { throw new Error("Injected ZIP verification failure"); };'
  );
  const result = f.run(["--clean"], hook);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ZIP verification failure/);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "fixture");
  assert.deepEqual(await fs.readdir(f.backupDir), []);
});

test("cleanup verifies the ZIP, reports actual bytes and restores the exact contents", async t => {
  const f = await fixture(t);
  await f.put(photo, "fixture");
  const dry = f.run(["--dry-run"]);
  success(dry);
  assert.match(dry.stdout, /Dry run: no media files changed/);
  const clean = f.run(["--clean"]);
  success(clean);
  assert.match(clean.stdout, /1 deleted, 0 failed, 0 skipped, 7 bytes removed/);
  const [backup] = await fs.readdir(f.backupDir);
  assert.match(backup, /^wp-oic-.*\.zip$/);
  await assert.rejects(fs.stat(f.file(photo)), { code: "ENOENT" });

  const restore = f.run(["--restore"]);
  success(restore);
  assert.match(restore.stdout, /1 restored, 0 failed/);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "fixture");
  await fs.access(path.join(f.backupDir, backup));

  if (process.env.WP_OIC_CAPTURE) {
    const canonicalFixture = await fs.realpath(f.cwd);
    const commands = ["--dry-run", "--clean", "--restore"];
    const samples = [dry, clean, restore].map((result, index) => {
      const output = result.stdout.trimEnd().split(canonicalFixture).join("<fixture>")
        .split(f.cwd).join("<fixture>").replace(/\r\n/g, "\n");
      return "## " + commands[index] + "\n\n```text\n" +
        "$ node app.js --uploads <fixture>/uploads --backup-dir <fixture>/backups " + commands[index] +
        "\n" + output + "\n```\n";
    });
    await fs.writeFile(process.env.WP_OIC_CAPTURE, "# Console output from a temporary fixture\n\nTemporary paths are shortened.\n\n" + samples.join("\n"));
  }
});

test("default backups stay outside uploads and successive cleanups keep both ZIPs", async t => {
  const f = await fixture(t);
  const home = path.join(f.cwd, "home");
  await fs.mkdir(home);
  const run = args => spawnSync(process.execPath, [app, "--uploads", f.uploads, ...args], {
    cwd: f.cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: "utf8",
    timeout: 15000,
  });
  await f.put(photo);
  success(run([]));
  await fs.access(f.file(photo));
  const rejected = run(["--clean", "--backup-dir", path.join(f.uploads, "unsafe-backups")]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /outside uploads/);
  success(run(["--clean"]));
  await f.put(photo, "second cleanup");
  success(run(["--clean"]));
  const container = path.join(home, ".wp-oic", "backups");
  const [site] = await fs.readdir(container);
  const archives = await fs.readdir(path.join(container, site));
  assert.equal(archives.length, 2);
  assert.ok(archives.every(name => /^wp-oic-.*\.zip$/.test(name)));
  assert.deepEqual(await fs.readdir(f.uploads), ["2025"]);
});

test("changed candidates are skipped after backup verification", async t => {
  const f = await fixture(t);
  await f.put(photo);
  const hook = await f.hook(
    'const fs = require("node:fs/promises"); const link = fs.link;' +
    'fs.link = async (...args) => { await link(...args); await fs.writeFile(' +
    JSON.stringify(f.file(photo)) + ', "changed"); };'
  );
  const result = f.run(["--clean"], hook);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /0 deleted, 0 failed, 1 skipped, 0 bytes removed/);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "changed");
  assert.equal((await fs.readdir(f.backupDir)).length, 1);
});

test("deletion failures are counted without claiming bytes removed", async t => {
  const f = await fixture(t);
  await f.put(photo);
  const hook = await f.hook(
    'const fs = require("node:fs/promises"); const unlink = fs.unlink;' +
    'fs.unlink = file => String(file).endsWith("lost-300x200.jpg")' +
    ' ? Promise.reject(new Error("Injected deletion failure")) : unlink(file);'
  );
  const result = f.run(["--clean"], hook);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /0 deleted, 1 failed, 0 skipped, 0 bytes removed/);
  await fs.access(f.file(photo));
});

test("legacy ZIP restores Windows manifest paths and older root files", async t => {
  const f = await fixture(t);
  const zip = f.file("wp-oic-2024-01-15T10-30-00.zip");
  const rootFile = "root-30x40.jpg";
  await makeZip(zip, [{ path: photo.replace(/\//g, "\\"), size: 3 }, { path: rootFile, size: 4 }],
    [["2025/", Buffer.alloc(0)], ["2025/01/", Buffer.alloc(0)], [photo, "old"], [rootFile, "root"]]);
  const result = f.run(["--restore", "--delete"]);
  success(result);
  assert.match(result.stdout, /Backup deleted/);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "old");
  assert.equal(await fs.readFile(f.file(rootFile), "utf8"), "root");
  await assert.rejects(fs.stat(zip), { code: "ENOENT" });
});

async function posixModesSupported(t, f) {
  const probe = path.join(f.cwd, "mode-probe");
  await fs.writeFile(probe, "");
  try {
    await fs.chmod(probe, 0o640);
    if (((await fs.stat(probe)).mode & 0o777) === 0o640) return true;
  } catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error;
  }
  t.skip("Fixture filesystem lacks POSIX permission bits");
  return false;
}

const windowsModes = { skip: process.platform === "win32" && "Windows lacks POSIX permission bits" };

test("POSIX restore preserves media permissions while keeping ZIPs and staging private", windowsModes, async t => {
  const f = await fixture(t);
  if (!await posixModesSupported(t, f)) return;
  await f.put(photo);
  await fs.chmod(f.file(photo), 0o664);
  const cleanHook = await f.hook("process.umask(0);");
  success(f.run(["--clean"], cleanHook));
  const [zip] = await fs.readdir(f.backupDir);
  assert.equal((await fs.stat(f.backupDir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(f.backupDir, zip))).mode & 0o777, 0o600);

  const restoreHook = await f.hook(`
    process.umask(0o077);
    const fs = require("node:fs/promises");
    const copy = fs.copyFile;
    fs.copyFile = async (source, ...options) => {
      const assert = require("node:assert/strict");
      assert.equal((await fs.stat(source)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(require("node:path").dirname(source))).mode & 0o777, 0o700);
      return copy(source, ...options);
    };
  `);
  success(f.run(["--restore"], restoreHook));
  assert.equal((await fs.stat(f.file(photo))).mode & 0o7777, 0o664);
});

test("POSIX restore applies umask to defaults, strips privileged bits, and preserves existing modes", windowsModes, async t => {
  const f = await fixture(t);
  if (!await posixModesSupported(t, f)) return;
  const conflict = "2025/02/existing-30x40.jpg";
  const privileged = "2025/01/privileged-30x40.jpg";
  await f.put(conflict, "keep");
  await fs.chmod(f.file("2025"), 0o711);
  await fs.chmod(f.file(conflict), 0o606);
  const zip = path.join(f.cwd, "permissions.zip");
  await makeZip(zip, [
    { path: photo, size: 3 },
    { path: privileged, size: 3, mode: 0o7754 },
    { path: conflict, size: 3, mode: 0o644 },
  ], [[photo, "one"], [privileged, "two"], [conflict, "bad"]]);

  const result = f.run(["--restore", zip], await f.hook("process.umask(0o027);"));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /2 restored, 1 failed/);
  assert.equal((await fs.stat(f.file(photo))).mode & 0o7777, 0o640);
  assert.equal((await fs.stat(f.file(privileged))).mode & 0o7777, 0o754);
  assert.equal((await fs.stat(f.file("2025/01"))).mode & 0o7777, 0o750);
  assert.equal((await fs.stat(f.file("2025"))).mode & 0o7777, 0o711);
  assert.equal((await fs.stat(f.file(conflict))).mode & 0o7777, 0o606);
  assert.equal(await fs.readFile(f.file(conflict), "utf8"), "keep");
});

test("existing targets survive partial restoration, and --delete retains the backup", async t => {
  const f = await fixture(t);
  const second = "2025/01/other-30x40.png";
  await f.put(photo);
  await f.put(second, "second");
  success(f.run(["--clean"]));
  await f.put(photo, "keep");
  const result = f.run(["--restore", "--delete"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /1 restored, 1 failed/);
  assert.match(result.stdout, /Backup retained/);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "keep");
  assert.equal(await fs.readFile(f.file(second), "utf8"), "second");
  assert.equal((await fs.readdir(f.backupDir)).length, 1);
});

test("rejects unsafe manifest paths and corrupt data before touching uploads", async t => {
  const f = await fixture(t);
  for (const [index, invalid] of ["../outside.jpg", "..\\outside.jpg", "/outside.jpg", "C:\\outside.jpg", "2025/01/a.jpg:stream"].entries()) {
    const zip = path.join(f.cwd, "manifest-" + index + ".zip");
    await makeZip(zip, [{ path: photo, size: 3 }, { path: invalid, size: 3 }], [[photo, "one"], ["extra.jpg", "two"]]);
    const result = f.run(["--restore", zip, "--delete"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unsafe archive path/);
    assert.deepEqual(await fs.readdir(f.uploads), []);
    await fs.access(zip);
  }
  const zip = path.join(f.cwd, "corrupt.zip");
  await makeZip(zip, [{ path: photo, size: 12 }], [[photo, "CRC payload!"]], bytes => {
    const offset = bytes.indexOf("CRC payload!");
    assert.ok(offset >= 0);
    bytes[offset] ^= 1;
  });
  const result = f.run(["--restore", zip, "--delete"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /integrity check failed/);
  assert.deepEqual(await fs.readdir(f.uploads), []);
  await fs.access(zip);
});

test("rejects unsafe names and symlink metadata in ZIP entries", async t => {
  const f = await fixture(t);
  for (const [index, rawName] of ["../bad.jpg", "/x/bad.jpg", "C:/bad.jpg", "..\\bad.jpg", "link"].entries()) {
    const zip = path.join(f.cwd, "entry-" + index + ".zip");
    const harmless = "x".repeat(rawName.length);
    await makeZip(zip, [{ path: photo, size: 3 }], [[photo, "one"], [harmless, "two"]], bytes => {
      for (let pos = 0; pos <= bytes.length - 46; pos++) {
        const signature = bytes.readUInt32LE(pos);
        const nameOffset = signature === 0x02014b50 ? pos + 46 : signature === 0x04034b50 ? pos + 30 : 0;
        if (!nameOffset || bytes.toString("ascii", nameOffset, nameOffset + harmless.length) !== harmless) continue;
        bytes.write(rawName, nameOffset, "ascii");
        if (rawName === "link" && signature === 0x02014b50) bytes.writeUInt32LE(0xa1ff0000, pos + 38);
      }
    });
    const result = f.run(["--restore", zip]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unsafe archive path|Unsafe or duplicate ZIP entry/);
    assert.deepEqual(await fs.readdir(f.uploads), []);
  }
});

test("scan and restore stay out of linked directories", async t => {
  const f = await fixture(t);
  const outside = path.join(f.cwd, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "lost-300x200.jpg"), "outside");
  await fs.mkdir(f.file("2025"));
  await fs.symlink(outside, f.file("2025/01"), process.platform === "win32" ? "junction" : "dir");
  const scan = f.run(["--dry-run"]);
  success(scan);
  assert.match(scan.stdout, /Scanned images: 0/);
  const zip = path.join(f.cwd, "linked.zip");
  await makeZip(zip, [{ path: photo, size: 3 }], [[photo, "one"]]);
  const result = f.run(["--restore", zip, "--delete"]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Unsafe directory/);
  assert.equal(await fs.readFile(path.join(outside, "lost-300x200.jpg"), "utf8"), "outside");
  await fs.access(zip);
});

test("rejects invalid options and conflicting actions before changing media", async t => {
  const f = await fixture(t);
  await f.put(photo);
  for (const args of [
    ["--unknown"], ["--uploads"], ["--dry-run", "--clean"], ["--dry-run", "--restore"],
    ["--clean", "--restore"], ["--clean", "--delete"], ["--delete"], ["--dry-run", "unexpected"],
  ]) {
    assert.equal(f.run(args).status, 2, JSON.stringify(args));
  }
  const missing = spawnSync(process.execPath, [app, "--uploads", f.file("missing"), "--dry-run"], { cwd: f.cwd });
  assert.equal(missing.status, 1);
  assert.equal(await fs.readFile(f.file(photo), "utf8"), "fixture");
});
