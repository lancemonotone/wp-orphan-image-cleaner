# WordPress Orphan Image Cleaner

A Node.js CLI for finding WordPress image variants with no matching parent filename, with backup and restore functionality. Candidate detection uses filenames only. A candidate may still be in use.

## Features

- Scans the `YYYY/MM` directories under the selected uploads directory
- Lists possible orphaned size variants for review
- Creates backup ZIP files before deletion
- Restore functionality from backup files
- Detailed CSV logging of all operations
- Dry-run mode for safe testing

## Usage

```bash
# Preview and review candidate filenames
npm run scan -- --uploads "/path/to/wp-content/uploads"

# Remove candidates only after creating and verifying a backup
npm run clean -- --uploads "/path/to/wp-content/uploads"

# Restore the latest backup without overwriting existing files
npm run restore -- --uploads "/path/to/wp-content/uploads"

# Delete the backup ZIP after a fully successful restoration
npm run restore:delete -- --uploads "/path/to/wp-content/uploads"

# Restore a specific ZIP
node app.js --uploads "/path/to/wp-content/uploads" --restore "/private/backups/wp-oic-example.zip"
```

The default uploads path is `../wp-content/uploads` relative to the working directory. Use `--backup-dir PATH` to select a backup location outside uploads. `--clean` performs cleanup and `--delete` applies only to restoration. With no action specified, the CLI runs a dry run. Exit codes are `0` for success, `1` for failed or incomplete operations, and `2` for invalid arguments.

## Installation

```bash
npm ci
```

## Requirements

- Node.js 22.2 or later
- Read access to an uploads directory and write access for cleanup or restore

## File Patterns Detected

The tool identifies orphaned files based on these patterns:

### Size Variants

- Standard sizes: `image-300x200.jpg`
- Scaled sizes: `image-scaled-300x200.jpg`
- Edited sizes: `image-e1234567890-300x200.jpg`
- Scaled and edited sizes: `image-scaled-e1234567890-300x200.jpg`
- WebP copies: `image-300x200.jpg.webp`

### Parent Files

- Scaled parents: `image-scaled.jpg`
- Edited parents: `image-e1234567890.jpg`
- WebP parents: `image-scaled.jpg.webp`

## Safety Features

- Verified ZIP backup before any candidate deletion
- Detailed logging to CSV files
- Dry-run mode for preview
- Restore capability from backups
- Only scans WordPress year/month folder structure

## Output

- Console progress and results
- CSV logs in `./logs/` directory
- Backup ZIP files in `~/.wp-oic/backups/<uploads ID>/` by default
- [Console examples captured from a temporary fixture](docs/console-examples.md)

`npm test` runs the regression suite using temporary directories. The original diagnostics are available through `npm run test:version`, `npm run test:wp-version`, and `npm run test:sizes`.
