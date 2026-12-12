# Requests and PIC Team developer rollout (2026-12-11)

The GCP-Developer Power Pages site received the ST/SP PIC Team section and the Requests filter drawer, Open and Closed filtering, and 25 requests per page. The upload followed the [repository deployment checklist](../AGENTS.md#mandatory-power-pages-upload-checklist) and completed all 74 operations.

The release used a fresh download of the developer site and the freshly built `dist` directory. The staged manifest excluded stale deletion entries. The deployment kept the earlier bundles available on the site.

The English Home page references `index-D9PHI085.js` and `index-DPtCDycF.css`. Both uploaded files matched the build by SHA-256. Of the 186 checked site settings, table permissions, web roles, and Server Logic records, 172 matched their original stored content. The other 14 matched the downloaded settings, permissions, and role assignments after comparing their values.

The developer portal restart returned HTTP 200. The Requests route redirected the verification browser to Microsoft sign-in. The deployed bundle was verified through Dataverse, and browser checks of the feature behavior used mock records.

## Requests toolbar follow-up

The follow-up deployed the navy Filters button, quick clearing for active filters, and centered loading and empty states. PAC completed all 75 operations and the developer restart returned HTTP 200.

The English Home page and routed index both reference `index-ByE7uKnj.js` and `index-BKpmJZEX.css`. Both uploaded bundles matched the build by SHA-256. The 186 protected developer site records matched the pre-upload snapshot. Browser checks with mock records covered the button colors, clearing filters, focus, and message alignment on desktop and mobile.
