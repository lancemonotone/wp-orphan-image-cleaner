# Console output from a temporary fixture

Temporary paths are shortened.

## --dry-run

```text
$ node app.js --uploads <fixture>/uploads --backup-dir <fixture>/backups --dry-run
Uploads: <fixture>\uploads
CSV log: <fixture>\logs\wp-oic-71afc3fc-715f-4c60-af6d-5c3e368eebfe.csv
Scanned images: 1. Filename-based candidates: 1.
CANDIDATE 2025/01/lost-300x200.jpg
Dry run: no media files changed. Review candidates before cleanup.
```

## --clean

```text
$ node app.js --uploads <fixture>/uploads --backup-dir <fixture>/backups --clean
Uploads: <fixture>\uploads
CSV log: <fixture>\logs\wp-oic-11a10cb8-15fb-4d33-86f3-e4373e4f169b.csv
Scanned images: 1. Filename-based candidates: 1.
CANDIDATE 2025/01/lost-300x200.jpg
Verified backup: <fixture>\backups\wp-oic-2026-12-08T04-18-15-293Z-8d631603-d0c0-4487-9d90-8a27ccda3a2f.zip
DELETED 2025/01/lost-300x200.jpg
Cleanup: 1 deleted, 0 failed, 0 skipped, 7 bytes removed.
```

## --restore

```text
$ node app.js --uploads <fixture>/uploads --backup-dir <fixture>/backups --restore
Uploads: <fixture>\uploads
CSV log: <fixture>\logs\wp-oic-04706448-4b43-434e-8201-32dc07b54b57.csv
Restoring backup: <fixture>\backups\wp-oic-2026-12-08T04-18-15-293Z-8d631603-d0c0-4487-9d90-8a27ccda3a2f.zip
RESTORED 2025/01/lost-300x200.jpg
Restore: 1 restored, 0 failed.
Backup retained: <fixture>\backups\wp-oic-2026-12-08T04-18-15-293Z-8d631603-d0c0-4487-9d90-8a27ccda3a2f.zip
```
