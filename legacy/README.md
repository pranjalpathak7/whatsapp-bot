# Legacy / Archived Code

This folder contains archived modules that are no longer active in the main WhatsApp bot runtime:

- `cdc_scraper.js`: IIT Kharagpur ERP/CDC Notice Board scraper. Archived on 2026-12-09 alongside the removal of the ERP Cookie Sync UI box, `/api/update-cookie` endpoint, 5-minute keep-alive cron, 10-minute CDC polling cron, and `.cdc` / `.erp` / `.cookie` / `.curl` / `.rawcurl` commands.

To restore the full ERP/CDC integration from before this archival, refer to git commit `1351437`.
