# Operations

## Trust model

Run one worker per dedicated state directory and Notion inbox. Keep the integration and ChatGPT connector scoped to a private page. All inbox editors are effectively operators of the locally enabled MCP tools, so never use a shared/team inbox without understanding the resulting access. MCP annotations are not authorization. Do not expose shell, arbitrary file writes or account administration by default. Local config and imported stdio programs are trusted code. Run with least OS privileges and restrict the filesystem/network access of upstream processes.

The SQLite database and OAuth store belong to the operator. Restrict backups and filesystem permissions. Keep the OAuth encryption key separately. An authorized tool may return sensitive data: both the Notion command pages and the local receipt database retain it. Delete/archive old Notion rows manually as appropriate.

## Polling and optional webhooks

Default polling interval is 3 seconds (60 seconds when webhook is configured). Tune pollMs for latency and integration API budgets. The worker paces Notion requests and respects HTTP 429 Retry-After. The ordinary Notion REST data-source query is used for fallback discovery; the ChatGPT connector itself needs only create and fetch.

For webhooks, configure:
```json
{"webhook":{"host":"127.0.0.1","port":8787,"secret":"${NOTION_WEBHOOK_SECRET}"}}
```

Expose POST /webhook through HTTPS, subscribe to page.created and page.properties_updated. Notion sends a one-time verification token during subscription setup: capture it privately at your reverse proxy or a temporary local setup listener, verify it in the Notion integration UI, and set it as NOTION_WEBHOOK_SECRET. This worker intentionally does not accept unauthenticated verification requests. Never log normal request bodies or tokens publicly. The worker checks HMAC over the raw body and verifies exact page membership and Submitted before dispatch. Notion events are only wake-ups; polling remains active for lost events.

## Crash recovery

The worker lock prevents accidental dual operation within one state directory. After an unclean termination, verify the old process/container is stopped before manually removing .bridge/worker.lock. The next worker marks previously running requests unknown rather than executing them again. If a final Notion PATCH failed after execution, the next poll republishes the persisted receipt. Keep the SQLite database: deleting it also deletes idempotency guarantees. A receipt expires locally after retentionDays (30 by default); its ID remains as a tombstone. Notion row retention is separate.

Provisioning saves each returned object ID and can resume after a partial setup. If the network fails after Notion accepted a create but before returning its ID, an orphan/duplicate page may remain; inspect the private parent page before rerunning. The provisioner does not overwrite existing user-written instructions. For an already created source, configure notion.dataSourceId and its expected schema manually.

## Known MVP limits

One workspace/operator per process, explicit exact allowlists, no hosted service, no public multi-tenant access. Remote OAuth requires compatible authorization servers and manual initial browser authorization. No automatic retry of uncertain tool calls. No exactly-once guarantee beyond local receipts. No Notion result retention automation. No production latency claims until measured against a real integration.

Reference: https://developers.notion.com/reference/webhooks and https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth.
