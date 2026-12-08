# WordPress Orphan Image Cleaner

A Node.js command-line utility for finding possible orphaned WordPress image variants, with dry-run, verified ZIP backups, restoration, and CSV logging.

## Why I built it

WordPress generates multiple image sizes for each upload. Over time, an uploads directory can accumulate generated files whose original images are no longer present.

I wanted a way to investigate those files without manually going through years of uploads. The idea is straightforward: scan the filesystem, identify filename relationships, and make cleanup reversible.

**A missing parent filename does not prove that an image is unused.** This tool does not query the WordPress database, attachment metadata, or page content. Review the candidates and check their references before cleaning. Keep a separate site backup and work against a stable copy of uploads whenever possible.

## Getting started

Requires Node.js 22.2 or later.

```sh
npm ci
npm run scan -- --uploads "/path/to/wp-content/uploads"
```

The scan is read-only with respect to media files. It writes a CSV report in `./logs/` so you can review the results before deciding whether to proceed.

Here is output from a temporary test fixture:

```text
Scanned images: 1. Filename-based candidates: 1.
CANDIDATE 2025/01/lost-300x200.jpg
Dry run: no media files changed. Review candidates before cleanup.
```

## Cleanup and restoration

After reviewing the candidates:

```sh
npm run clean -- --uploads "/path/to/wp-content/uploads"
```

The cleaner creates a ZIP containing the candidate files and a manifest, verifies the archive against the scanned files, and rechecks the candidates before deleting them.

```text
DELETED 2025/01/lost-300x200.jpg
Cleanup: 1 deleted, 0 failed, 0 skipped, 7 bytes removed.
```

To restore from the latest backup:

```sh
npm run restore -- --uploads "/path/to/wp-content/uploads"
```

```text
RESTORED 2025/01/lost-300x200.jpg
Restore: 1 restored, 0 failed.
```

Restore validates the archive and manifest before writing media files, refuses to overwrite existing destinations, and retains the backup by default.

On POSIX filesystems, restore preserves recorded file permissions while omitting setuid, setgid, and sticky bits. Files without recorded permissions default to `0644`, and new uploads subdirectories default to `0755`, both reduced by the process umask. Backup and staging permissions remain private.

[Full console examples captured from the regression fixture](docs/console-examples.md).

## Command-line options

| Option | Behavior |
| --- | --- |
| `--dry-run` | List candidates without changing media (default action). |
| `--clean` | Remove candidates after backup verification. |
| `--restore [ZIP]` | Restore a specified backup or auto-detect the latest one. |
| `--delete` | Remove the ZIP only after a fully successful restore. |
| `--uploads PATH` | Select the uploads directory. |
| `--backup-dir PATH` | Select a backup location outside uploads for cleanup. |
| `--help` | Show command-line help. |

The default uploads path is `../wp-content/uploads`, relative to the working directory. I recommend specifying it explicitly.

Backups default to `~/.wp-oic/backups/<uploads ID>/`. If you choose another location, keep it outside publicly served directories. Legacy ZIPs in uploads can also be restored.

For a particular archive:

```sh
node app.js --uploads "/path/to/wp-content/uploads" --restore "/private/backups/wp-oic-example.zip"
```

Exit codes: `0` for success, `1` for a failed or incomplete operation, and `2` for invalid arguments.

## How detection works

The scanner examines regular image files in WordPress's `YYYY/MM` directory structure, looking for exact parent filenames. It handles common patterns such as:

| Example | Relationship |
| --- | --- |
| `image-300x200.jpg` | Standard generated size |
| `image-scaled-300x200.jpg` | Scaled image variant |
| `image-e1234567890-300x200.jpg` | Edited image variant |
| `image-scaled-e1234567890-300x200.jpg` | Combined modifiers |
| `image-300x200.jpg.webp` | WebP copy |

Standalone native scaled and edited images are preserved as possible originals. Files that appear to be parents of other images are also preserved. Filename matching follows the host filesystem's case behavior.

## Safety and limitations

The utility does not follow symbolic links during scanning or accept unsafe restore destinations. New backups include SHA-256 checksums, and restoration verifies archive integrity. Older backups without SHA-256 checksums are supported using ZIP integrity checks.

Backup failures stop cleanup. Changed candidates are skipped, existing restore destinations are preserved, and incomplete operations return a nonzero exit code. A partial restore never triggers automatic backup deletion.

Filesystem validation and mutation cannot be made fully atomic with these portable checks. Do not run cleanup or restore while another process is modifying the uploads tree. Filename heuristics cannot establish whether a site actually references a file.

## Tests

```sh
npm test
```

The regression suite uses temporary directories rather than a real WordPress installation. It covers filename detection, dry runs, directory read failures, backup verification, changed candidates, restore conflicts, legacy archives, unsafe archive paths, corrupt data, and symbolic links.

The original diagnostic scripts remain available as `npm run test:version`, `npm run test:wp-version`, and `npm run test:sizes`.

## License

Licensed under the [ISC License](LICENSE).
