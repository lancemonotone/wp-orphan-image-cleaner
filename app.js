#!/usr/bin/env node

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { crc32 } = require("node:zlib");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const archiver = require("archiver");
const unzipper = require("unzipper");

const DEFAULT_UPLOADS = "../wp-content/uploads";
const BACKUP_PREFIX = "wp-oic";
const IMAGE_EXTENSION = /(\.(?:(?:jpe?g|png|gif)\.webp|jpe?g|png|gif|webp))$/i;
const SIZE_PATTERNS = [
  /^(.+)(-scaled-e\d+|-e\d+-scaled)-\d+x\d+$/i,
  /^(.+)(-scaled|-e\d+)-\d+x\d+$/i,
  /^(.+)()-\d+x\d+$/i,
];
const PARENT_PATTERNS = [
  /^(.+)(-scaled-e\d+|-e\d+-scaled)$/i,
  /^(.+)(-scaled|-e\d+)$/i,
];

function parseArgs(args) {
  const options = {};
  while (args.length) {
    const flag = args.shift();
    if (!["--help", "--dry-run", "--clean", "--restore", "--delete", "--uploads", "--backup-dir"].includes(flag)) {
      throw new Error("Unknown argument: " + flag);
    }
    if (Object.hasOwn(options, flag)) throw new Error("Repeated option: " + flag);
    options[flag] = true;
    if (["--uploads", "--backup-dir", "--restore"].includes(flag) && args[0] && !args[0].startsWith("-")) {
      options[flag] = args.shift();
    }
    if (["--uploads", "--backup-dir"].includes(flag) && options[flag] === true) {
      throw new Error("Missing path for " + flag);
    }
  }
  const actions = ["--dry-run", "--clean", "--restore"].filter(flag => options[flag]);
  if (actions.length > 1 || (options["--help"] && Object.keys(options).length > 1)) {
    throw new Error("Choose one action: --dry-run, --clean, --restore, or --help");
  }
  if (options["--delete"] && !options["--restore"]) {
    throw new Error("--delete only removes a backup after a complete --restore");
  }
  return options;
}

function help() {
  console.log([
    "Usage: node app.js [--uploads PATH] [--backup-dir PATH] ACTION",
    "",
    "  --dry-run          List filename-based candidates (default action)",
    "  --clean            Remove candidates after verifying a ZIP backup",
    "  --restore [ZIP]    Restore a specific ZIP or the latest available backup",
    "  --delete           Delete the ZIP only after a fully successful restore",
    "  --uploads PATH     Uploads directory (default: " + DEFAULT_UPLOADS + ")",
    "  --backup-dir PATH  Backup directory (default: ~/.wp-oic/backups/<uploads ID>)",
    "  --help             Show this help",
    "",
    "Only YYYY/MM directories are scanned. A candidate is a filename match,",
    "not evidence that WordPress or another site no longer uses the file.",
  ].join("\n"));
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

async function checkedDirectory(directory, createMode) {
  const parent = path.dirname(directory);
  if (parent !== directory) await checkedDirectory(parent, createMode);
  let stat;
  try {
    stat = await fsp.lstat(directory);
  } catch (error) {
    if (createMode === undefined || error.code !== "ENOENT") throw error;
    try {
      await fsp.mkdir(directory, { mode: createMode });
    } catch (mkdirError) {
      if (mkdirError.code !== "EEXIST") throw mkdirError;
    }
    stat = await fsp.lstat(directory);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe directory: " + directory);
}

async function regularFile(file) {
  await checkedDirectory(path.dirname(file));
  const stat = await fsp.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe file: " + file);
  return stat;
}

function sameFile(a, b) {
  return ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => a[key] === b[key]);
}

function imageRelationship(name) {
  const extensionMatch = name.match(IMAGE_EXTENSION);
  if (!extensionMatch) return null;
  const extension = extensionMatch[1];
  const stem = name.slice(0, -extension.length);
  const webpSource = extension.replace(/(\..+)\.webp$/i, "$1");
  const size = SIZE_PATTERNS.map(pattern => stem.match(pattern)).find(Boolean);
  const modified = PARENT_PATTERNS.map(pattern => stem.match(pattern)).find(Boolean);
  const parents = new Set();
  const add = parent => {
    parents.add(parent + extension);
    if (webpSource !== extension) parents.add(parent + webpSource);
  };

  if (size) {
    // A modifier can be part of the original name. Check the immediate parent first.
    add(size[1] + size[2]);
    if (size[2]) {
      add(size[1] + size[2].replace(/(?:-e\d+|-scaled)$/i, ""));
      add(size[1]);
    }
  } else if (modified) {
    add(modified[1]);
    add(modified[1] + modified[2].replace(/(?:-e\d+|-scaled)$/i, ""));
  }
  if (webpSource !== extension) parents.add(stem + webpSource);
  // A native image ending in a modifier can be the only original left.
  return { parents, candidate: Boolean(size || (modified && webpSource !== extension)) };
}

async function parentExists(directory, name) {
  // Let the filesystem resolve case. Treat an exact link as ambiguous without following it.
  try {
    const stat = await fsp.lstat(path.join(directory, name));
    return stat.isFile() || stat.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function scan(uploads) {
  const candidates = [];
  let scanned = 0;
  async function read(directory) {
    await checkedDirectory(directory);
    return fsp.readdir(directory, { withFileTypes: true });
  }
  for (const year of await read(uploads)) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearPath = path.join(uploads, year.name);
    for (const month of await read(yearPath)) {
      if (!month.isDirectory() || !/^(0[1-9]|1[0-2])$/.test(month.name)) continue;
      const directory = path.join(yearPath, month.name);
      const images = (await read(directory)).filter(entry => entry.isFile())
        .map(entry => ({ name: entry.name, relationship: imageRelationship(entry.name) }))
        .filter(entry => entry.relationship);
      scanned += images.length;
      const parentIdentities = new Set();
      const identity = stat => stat.dev + ":" + stat.ino;
      const knownParents = new Map();
      // Dimension-like originals can themselves have generated sizes.
      for (const image of images) {
        for (const parent of image.relationship.parents) {
          if (knownParents.has(parent)) continue;
          try {
            const stat = await fsp.lstat(path.join(directory, parent), { bigint: true });
            if (stat.isFile()) parentIdentities.add(identity(stat));
            knownParents.set(parent, stat.isFile() || stat.isSymbolicLink());
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            knownParents.set(parent, false);
          }
        }
      }
      for (const { name, relationship } of images) {
        if (!relationship.candidate) continue;
        const fullPath = path.join(directory, name);
        const stat = await regularFile(fullPath);
        if (parentIdentities.has(identity(stat))) continue;
        const hasParent = [...relationship.parents].some(parent => knownParents.get(parent));
        if (!hasParent) candidates.push({ path: path.relative(uploads, fullPath).split(path.sep).join("/"), stat, parents: relationship.parents });
      }
    }
  }
  return { candidates, scanned };
}

function archivePath(raw, directory = false) {
  if (typeof raw !== "string") throw new Error("Invalid archive path");
  // Older Windows manifests used backslashes. Apply the same validation after normalization.
  const slashes = raw.replace(/\\/g, "/");
  const normalized = directory ? slashes.replace(/\/$/, "") : slashes;
  const parts = normalized.split("/");
  if (parts.some(part => !part || part === "." || part === ".." ||
      /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.|$)/i.test(part))) {
    throw new Error("Unsafe archive path: " + JSON.stringify(raw));
  }
  return normalized;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function measure(stream, limit, destination) {
  const digest = createHash("sha256");
  let size = 0;
  let checksum = 0;
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > limit) return callback(new Error("File exceeds its declared size"));
      digest.update(chunk);
      checksum = crc32(chunk, checksum);
      callback(null, chunk);
    },
  });
  await pipeline(stream, meter, destination || (async function (source) {
    for await (const chunk of source) {
      // Consume verified bytes without writing them.
    }
  }));
  return { size, checksum, sha256: digest.digest("hex") };
}

async function inspectBackup(zipPath, stage) {
  const initial = await regularFile(zipPath);
  const { files } = await unzipper.Open.file(zipPath);
  const entries = new Map();
  const directories = [];
  const seen = new Set();
  const key = name => process.platform === "win32" ? name.toLowerCase() : name;
  for (const entry of files) {
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    const isDirectory = entry.type === "Directory";
    const name = archivePath(entry.path, isDirectory);
    if ((mode && mode !== (isDirectory ? 0o040000 : 0o100000)) ||
        (entry.externalFileAttributes & 0x400) || seen.has(key(name))) {
      throw new Error("Unsafe or duplicate ZIP entry: " + name);
    }
    seen.add(key(name));
    if (isDirectory) directories.push(name);
    else entries.set(name, entry);
  }
  const manifestEntry = entries.get("manifest.json");
  if (!manifestEntry || manifestEntry.uncompressedSize > 8 * 1024 * 1024) {
    throw new Error("Missing or oversized backup manifest");
  }
  const chunks = [];
  const manifestBytes = await measure(manifestEntry.stream(), manifestEntry.uncompressedSize, async source => {
    for await (const chunk of source) chunks.push(chunk);
  });
  verifyEntry(manifestEntry, manifestBytes, "manifest.json");
  const manifest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(manifest?.files) || !manifest.files.length ||
      manifest.files.length !== entries.size - 1 || manifest.totalFiles !== manifest.files.length ||
      (manifest.version !== undefined && manifest.version !== 1)) {
    throw new Error("Invalid backup manifest");
  }

  const listed = new Set();
  const neededDirectories = new Set();
  const records = manifest.files.map(record => {
    const name = archivePath(record?.path);
    const entry = entries.get(name);
    const supportedPath = /^(?:\d{4}\/(?:(?:0[1-9]|1[0-2])\/)?)?[^/]+$/.test(name);
    if (!supportedPath || !imageRelationship(path.posix.basename(name)) ||
        !entry || listed.has(name) || !Number.isSafeInteger(record.size) || record.size < 0 ||
        entry.uncompressedSize !== record.size ||
        (record.mode !== undefined &&
          (!Number.isInteger(record.mode) || record.mode < 0 || record.mode > 0o7777)) ||
        ((manifest.version === 1 || record.sha256 !== undefined) &&
          (typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256)))) {
      throw new Error("Invalid manifest record: " + name);
    }
    listed.add(name);
    for (let dir = path.posix.dirname(name); dir !== "."; dir = path.posix.dirname(dir)) {
      neededDirectories.add(dir);
    }
    return { name, size: record.size, sha256: record.sha256, mode: record.mode, entry };
  });
  if (directories.some(dir => !neededDirectories.has(dir)) ||
      manifest.totalSize !== records.reduce((sum, record) => sum + record.size, 0)) {
    throw new Error("Backup contents do not match the manifest");
  }

  for (const [index, record] of records.entries()) {
    if (stage) record.staged = path.join(stage, String(index));
    const destination = record.staged && fs.createWriteStream(record.staged, { flags: "wx", mode: 0o600 });
    const measured = await measure(record.entry.stream(), record.size, destination);
    verifyEntry(record.entry, measured, record.name);
    if (record.sha256 && record.sha256 !== measured.sha256) throw new Error("SHA-256 mismatch: " + record.name);
    record.sha256 = measured.sha256;
  }
  if (!sameFile(initial, await regularFile(zipPath))) throw new Error("Backup changed during verification");
  return { records, stat: initial };
}

function verifyEntry(entry, measured, name) {
  if (measured.size !== entry.uncompressedSize || measured.checksum !== entry.crc32) {
    throw new Error("ZIP integrity check failed: " + name);
  }
}

async function createBackup(directory, uploads, candidates, stage) {
  await checkedDirectory(directory, 0o700);
  const records = [];
  for (const [index, candidate] of candidates.entries()) {
    archivePath(candidate.path);
    const source = path.join(uploads, candidate.path);
    if (!sameFile(candidate.stat, await regularFile(source))) throw new Error("Candidate changed: " + candidate.path);
    const staged = path.join(stage, String(index));
    const size = Number(candidate.stat.size);
    const { sha256, size: copied } = await measure(fs.createReadStream(source, { flags: readFlags() }), size,
      fs.createWriteStream(staged, { flags: "wx", mode: 0o600 }));
    if (copied !== size || !sameFile(candidate.stat, await regularFile(source))) {
      throw new Error("Candidate changed: " + candidate.path);
    }
    const mode = process.platform === "win32" ? undefined : Number(candidate.stat.mode & 0o777n);
    records.push({ path: candidate.path, size, sha256, mode, staged });
  }

  const stem = BACKUP_PREFIX + "-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const zipPath = path.join(directory, stem + ".zip");
  const pending = path.join(directory, stem + ".partial");
  const output = await fsp.open(pending, "wx", 0o600);
  try {
    const archive = archiver("zip", { zlib: { level: 6 } });
    archive.on("warning", error => archive.destroy(error));
    const write = pipeline(archive, output.createWriteStream());
    const manifest = {
      version: 1,
      created: new Date().toISOString(),
      totalFiles: records.length,
      totalSize: records.reduce((sum, record) => sum + record.size, 0),
      files: records.map(({ staged, ...record }) => record),
    };
    try {
      archive.append(JSON.stringify(manifest), { name: "manifest.json" });
      for (const record of records) archive.file(record.staged, { name: record.path });
      await Promise.all([write, archive.finalize()]);
    } catch (error) {
      archive.destroy(error);
      await write.catch(() => {});
      throw error;
    }
    const verified = await inspectBackup(pending);
    const expected = new Map(records.map(record => [record.path, record.sha256]));
    if (verified.records.length !== expected.size ||
        verified.records.some(record => expected.get(record.name) !== record.sha256)) {
      throw new Error("Verified backup does not match the scanned candidates");
    }
    // Publish only after verification and refuse to replace another backup.
    await checkedDirectory(directory);
    await fsp.link(pending, zipPath);
    await fsp.unlink(pending);
    const stat = await regularFile(zipPath);
    // Creating and removing a hard link can change ctime.
    if (["dev", "ino", "size", "mtimeNs"].some(key => stat[key] !== verified.stat[key])) {
      throw new Error("Backup changed while being published");
    }
    return { zipPath, records, stat };
  } catch (error) {
    await output.close().catch(() => {});
    await fsp.unlink(pending).catch(() => {});
    throw error;
  }
}

function readFlags() {
  return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
}

async function latestBackup(directories) {
  const backups = [];
  for (const directory of new Set(directories)) {
    try {
      await checkedDirectory(directory);
      for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && /^wp-oic-.*\.zip$/.test(entry.name)) {
          const file = path.join(directory, entry.name);
          backups.push({ file, modified: (await regularFile(file)).mtimeMs });
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  backups.sort((a, b) => a.modified > b.modified ? -1 : a.modified < b.modified ? 1 : b.file.localeCompare(a.file));
  if (!backups.length) throw new Error("No backup ZIP found");
  return backups[0].file;
}

async function resolveBackup(value, backupDir, uploads) {
  if (value === true) return latestBackup([backupDir, uploads]);
  if (path.basename(value) !== value) return path.resolve(value);
  for (const directory of [backupDir, uploads]) {
    const file = path.join(directory, value);
    try {
      await regularFile(file);
      return file;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return path.resolve(value);
}

async function createLog() {
  const directory = path.resolve("logs");
  await checkedDirectory(directory, 0o700);
  const file = path.join(directory, BACKUP_PREFIX + "-" + randomUUID() + ".csv");
  const output = await fsp.open(file, "wx", 0o600);
  try {
    await output.writeFile("timestamp,action,path,bytes,status,details\n");
  } catch (error) {
    await output.close();
    throw error;
  }
  console.log("CSV log: " + file);
  return {
    write: (action, name, bytes, status, detail = "") => output.writeFile(
      [new Date().toISOString(), action, name, bytes, status, detail]
        .map(value => '"' + String(value).replace(/"/g, '""') + '"').join(",") + "\n"),
    close: () => output.close(),
  };
}

async function clean(uploads, backupDir, candidates, stage, log) {
  const backup = await createBackup(backupDir, uploads, candidates, stage);
  console.log("Verified backup: " + backup.zipPath);
  await log.write("BACKUP", backup.zipPath, 0, "VERIFIED");
  const currentCandidates = new Set((await scan(uploads)).candidates.map(candidate => candidate.path));
  let deleted = 0;
  let failed = 0;
  let skipped = 0;
  let bytes = 0;
  for (const [index, candidate] of candidates.entries()) {
    const source = path.join(uploads, candidate.path);
    const { size, sha256 } = backup.records[index];
    let status;
    let detail = "";
    try {
      if (!sameFile(backup.stat, await regularFile(backup.zipPath))) throw new Error("Verified backup changed");
      const before = await regularFile(source);
      const current = currentCandidates.has(candidate.path) && sameFile(candidate.stat, before) &&
        await measure(fs.createReadStream(source, { flags: readFlags() }), size);
      let hasParent = false;
      for (const parent of candidate.parents) {
        if (await parentExists(path.dirname(source), parent)) {
          hasParent = true;
          break;
        }
      }
      if (!current || current.sha256 !== sha256 || hasParent || !sameFile(before, await regularFile(source))) {
        status = "SKIPPED";
        skipped++;
        detail = "Candidate changed or a parent appeared";
      } else {
        await fsp.unlink(source);
        status = "DELETED";
        deleted++;
        bytes += size;
      }
    } catch (error) {
      if (error.code === "ENOENT" && error.path === source) {
        status = "SKIPPED";
        skipped++;
      } else {
        status = "FAILED";
        failed++;
      }
      detail = error.message;
    }
    console.log(status + " " + candidate.path + (detail ? " (" + detail + ")" : ""));
    await log.write("CLEAN", candidate.path, status === "DELETED" ? size : 0, status, detail);
  }
  const summary = "Cleanup: " + deleted + " deleted, " + failed + " failed, " + skipped + " skipped, " + bytes + " bytes removed.";
  console.log(summary);
  await log.write("CLEAN_SUMMARY", "", bytes, failed || skipped ? "INCOMPLETE" : "SUCCESS", summary);
  return failed || skipped ? 1 : 0;
}

async function restore(uploads, zipPath, stage, removeBackup, log) {
  console.log("Restoring backup: " + zipPath);
  const backup = await inspectBackup(zipPath, stage);
  let restored = 0;
  let failed = 0;
  for (const record of backup.records) {
    const destination = path.join(uploads, record.name);
    let status;
    let detail = "";
    try {
      if (!within(uploads, destination)) throw new Error("Destination escapes uploads");
      await checkedDirectory(path.dirname(destination), 0o755);
      await fsp.copyFile(record.staged, destination, fs.constants.COPYFILE_EXCL);
      const stat = await regularFile(destination);
      const handle = await fsp.open(destination, readFlags());
      try {
        if (!sameFile(stat, await handle.stat({ bigint: true }))) {
          throw new Error("Restored file changed before verification");
        }
        const measured = await measure(handle.createReadStream({ autoClose: false }), record.size);
        if (measured.size !== record.size || measured.sha256 !== record.sha256 ||
            !sameFile(stat, await regularFile(destination))) {
          throw new Error("Restored file failed integrity verification");
        }
        // chmod ignores umask. Apply it to the fallback and set permissions on the verified file.
        if (process.platform !== "win32") {
          const mode = record.mode === undefined ? 0o644 & ~process.umask() : record.mode & 0o777;
          await handle.chmod(mode);
        }
      } finally {
        await handle.close();
      }
      status = "RESTORED";
      restored++;
    } catch (error) {
      status = "FAILED";
      detail = error.code === "EEXIST" ? "Destination already exists" : error.message;
      failed++;
    }
    console.log(status + " " + record.name + (detail ? " (" + detail + ")" : ""));
    await log.write("RESTORE", record.name, status === "RESTORED" ? record.size : 0, status, detail);
  }
  const summary = "Restore: " + restored + " restored, " + failed + " failed.";
  console.log(summary);
  await log.write("RESTORE_SUMMARY", "", 0, failed ? "INCOMPLETE" : "SUCCESS", summary);
  if (removeBackup && !failed) {
    if (!sameFile(backup.stat, await regularFile(zipPath))) throw new Error("Backup changed during restore; ZIP retained");
    await fsp.unlink(zipPath);
    console.log("Backup deleted: " + zipPath);
  } else {
    console.log("Backup retained: " + zipPath);
  }
  return failed ? 1 : 0;
}

async function main(args) {
  let options;
  try {
    options = parseArgs([...args]);
  } catch (error) {
    console.error(error.message + ". See --help.");
    return 2;
  }
  if (options["--help"]) {
    help();
    return 0;
  }

  let log;
  let stage;
  try {
    const selected = path.resolve(options["--uploads"] || DEFAULT_UPLOADS);
    await checkedDirectory(selected);
    const uploads = await fsp.realpath(selected);
    console.log("Uploads: " + uploads);
    const backupDir = path.resolve(options["--backup-dir"] ||
      path.join(os.homedir(), ".wp-oic", "backups", hash(uploads).slice(0, 16)));
    if (options["--clean"] && (within(uploads, backupDir) || within(selected, backupDir))) {
      throw new Error("Choose a backup directory outside uploads");
    }
    log = await createLog();
    if (options["--restore"]) {
      const zip = await resolveBackup(options["--restore"], backupDir, uploads);
      stage = await fsp.mkdtemp(path.join(os.tmpdir(), "wp-oic-restore-"));
      return await restore(uploads, zip, stage, options["--delete"], log);
    }

    const { candidates, scanned } = await scan(uploads);
    console.log("Scanned images: " + scanned + ". Filename-based candidates: " + candidates.length + ".");
    for (const candidate of candidates) {
      console.log("CANDIDATE " + candidate.path);
      await log.write("SCAN", candidate.path, candidate.stat.size, "CANDIDATE");
    }
    await log.write("SCAN_SUMMARY", "", 0, "SUCCESS", scanned + " scanned; " + candidates.length + " candidates");
    if (!options["--clean"]) {
      console.log("Dry run: no media files changed. Review candidates before cleanup.");
      return 0;
    }
    if (!candidates.length) return 0;
    stage = await fsp.mkdtemp(path.join(os.tmpdir(), "wp-oic-backup-"));
    return await clean(uploads, backupDir, candidates, stage, log);
  } catch (error) {
    console.error("Operation failed: " + error.message);
    if (log) await log.write("OPERATION", "", 0, "FAILED", error.message).catch(() => {});
    return 1;
  } finally {
    if (stage) await fsp.rm(stage, { recursive: true, force: true });
    if (log) await log.close();
  }
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error("Operation failed: " + error.message);
  process.exitCode = 1;
});
