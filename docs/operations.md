# Operations

## Trust model

Run one worker per dedicated state directory and Notion inbox. Keep the integration and ChatGPT connector scoped to a private page. All inbox editors are effectively operators of the locally enabled MCP tools, so never use a shared/team inbox without understanding the resulting access. MCP annotations are not authorization. Do not expose shell, arbitrary file writes or account administration by default. Local config and imported stdio programs are trusted code. Run with least OS privileges and restrict the filesystem/network access of upstream processes.

The SQLite database and OAuth store belong to the operator. Restrict backups and filesystem permissions. Keep the OAuth encryption key separately. An authorized tool may return sensitive data: both the Notion command pages and the local receipt database retain it. Opt into bounded cleanup as described below, or delete/archive old rows manually.

## Polling and optional webhooks

Default polling interval is 3 seconds (60 seconds when webhook is configured). Tune pollMs for latency and integration API budgets. The worker paces Notion requests and respects HTTP 429 Retry-After. The ordinary Notion REST data-source query is used for fallback discovery; the ChatGPT connector itself needs only create and fetch.

For webhooks, configure:
```json
{"webhook":{"host":"127.0.0.1","port":8787,"secret":"${NOTION_WEBHOOK_SECRET}"}}
```

Expose POST /webhook through HTTPS, subscribe to page.created and page.properties_updated. Notion sends a one-time verification token during subscription setup: capture it privately at your reverse proxy or a temporary local setup listener, verify it in the Notion integration UI, and set it as NOTION_WEBHOOK_SECRET. This worker intentionally does not accept unauthenticated verification requests. Never log normal request bodies or tokens publicly. The worker checks HMAC over the raw body and verifies exact page membership and Submitted before dispatch. Notion events are only wake-ups; polling remains active for lost events.

## Crash recovery

The worker lock prevents accidental dual operation within one state directory. After an unclean termination, verify the old process/container is stopped before manually removing .bridge/worker.lock. The next worker releases pre-dispatch reservations and marks previously dispatched requests unknown rather than executing them again. If a final Notion PATCH failed after execution, the next poll republishes the persisted receipt. Keep the SQLite database: deleting it also deletes idempotency guarantees. A receipt expires locally after retentionDays (30 by default); its ID remains as a tombstone. Notion row retention is separate.

Provisioning saves each returned object ID and can resume after a partial setup. If the network fails after Notion accepted a create but before returning its ID, an orphan/duplicate page may remain; inspect the private parent page before rerunning. The provisioner does not overwrite existing user-written instructions. For an already created source, configure notion.dataSourceId and its expected schema manually.

## Known MVP limits

One workspace/operator per process, explicit exact allowlists, no hosted service, no public multi-tenant access. Remote OAuth requires compatible authorization servers and manual initial browser authorization. No automatic retry of uncertain tool calls. No exactly-once guarantee beyond local receipts. No production latency claims until measured against a real integration.

Reference: https://developers.notion.com/reference/webhooks and https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth.

## 0.2 operations

The worker records execution/acknowledgement attempts in SQLite without payload bodies, uses a persisted Notion Retry-After cooldown, rechecks exact submitted arguments before acknowledging, and keeps independent per-server dispatch lanes. A durable reserved state records the pre-dispatch phase; crashes or Notion failures release only reservations that have not crossed the dispatch boundary; after dispatch begins no arbitrary tool call is retried. Polling reconciles missed webhooks and acknowledgements. Execution metrics include bridge-side work, not connector latency. SIGHUP reloads only exact allowlists while idle; restart for other changes. A persisted policy revision and hash bind receipts: legacy receipts and receipts under an older policy are not returned even after reverting a policy, but tombstones still prevent repeat execution. This does not revoke data already in Notion or detect upstream grant changes independently of local config. Notion has no compare-and-swap; do not reuse submitted pages or edit them during processing or cleanup.

Set diagnosticsPage=true and rerun provision to create a managed summary refreshed every 15 minutes. CLI diagnostics reads SQLite without acquiring the worker lock. Opt-in cleanup uses readDays/writeDays/errorDays and only trashes acknowledged unchanged rows with matching argument/result hashes, ten per pass. Unknown tools are retained as writes; readOnlyHint is only a retention hint, never permission. Diagnostic attempts are retained 365 days. Back up the state directory before upgrading. Existing receipt IDs are preserved and old results fail closed under the new policy.
