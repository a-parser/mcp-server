# @a-parser/mcp-server

Official **Model Context Protocol (MCP)** server bridge for **[A-Parser](https://a-parser.com/en/a-parser-for-ai/)** — give Claude Desktop, Claude Code, Cursor, and other AI agents direct access to **110+ real-time web scrapers**, background task queues, live proxy checkers, presets, logs, and custom JS/TS scraper development via **41 focused MCP tools**.

Connects stdio-based MCP clients to A-Parser's built-in Streamable HTTP endpoint (`POST /mcp`). Streamable-HTTP clients (Claude Code, Cursor) can also connect directly to `http://<host>:9091/mcp` without the bridge.

## Quick Setup

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "aparser": {
      "command": "npx",
      "args": ["-y", "@a-parser/mcp-server"],
      "env": {
        "APARSER_URL": "http://127.0.0.1:9091/mcp",
        "APARSER_PASSWORD": "YOUR_PASSWORD"
      }
    }
  }
}
```

### Claude Code (Direct Streamable HTTP)

```bash
claude mcp add --transport http aparser http://127.0.0.1:9091/mcp \
  --header "Authorization: Bearer YOUR_PASSWORD"
```

## 41 MCP Tools (21 Read-Only + 20 Write/Destructive)

Every tool carries standard MCP `readOnlyHint` / `destructiveHint` annotations and supports `maxChars` response truncation (`1024..200000`, default `36000`):

- **Read-only (21):** `aparser_server_info`, `aparser_config_get`, `aparser_parsers_list`, `aparser_parsers_info`, `aparser_parsers_list_files`, `aparser_parsers_read_file`, `aparser_requests_run`, `aparser_requests_batch`, `aparser_parser_test_state`, `aparser_templates_test`, `aparser_templates_read_tools`, `aparser_tasks_list`, `aparser_tasks_get`, `aparser_tasks_results`, `aparser_tasks_logs`, `aparser_presets_list`, `aparser_presets_get`, `aparser_proxies_list`, `aparser_proxies_checkers`, `aparser_scheduler_list`, `aparser_files_list`.
- **Write / Destructive (20):** `aparser_server_restart`, `aparser_config_update`, `aparser_parser_test_start`, `aparser_parser_test_stop`, `aparser_tasks_create`, `aparser_tasks_update`, `aparser_tasks_control`, `aparser_tasks_clear_completed`, `aparser_tasks_delete_results`, `aparser_presets_set`, `aparser_presets_delete`, `aparser_proxies_checker_control`, `aparser_proxies_checker_preset`, `aparser_scheduler_upsert`, `aparser_scheduler_delete`, `aparser_files_write_query`, plus 4 JS-editor write tools (`aparser_parsers_write_file`, `aparser_parsers_create`, `aparser_parsers_delete`, `aparser_templates_write_tools` — automatically enabled only when `canEditJS = true`).

## Timeouts & Cancellation

- **No default timeout:** By default, both this bridge (`--timeout 0`) and A-Parser's `/mcp` / `/API/v2` synchronous request endpoints (`aparser_requests_run`, `aparser_requests_batch`) have **no timeout**, so long-running scrapes and multi-URL batches complete cleanly without a 120s cutoff.
- **Per-request timeout (seconds):** Pass optional `timeout` (in seconds, e.g. `"timeout": 30`; `0` or omitted = no timeout) directly in `aparser_requests_run` or `aparser_requests_batch` arguments.
- **Bridge HTTP timeout (milliseconds):** Optionally enforce a client-side bridge timeout via `--timeout <ms>` or `APARSER_TIMEOUT_MS` (`0` = disabled, default).
- **End-to-end cancellation:** On timeout, MCP `notifications/cancelled`, or client disconnect, the bridge aborts the in-flight HTTP request immediately, closing the connection so A-Parser cancels the upstream request.

## Built-in Proxy Checker & Proxy Plans

AI agents can inspect and manage A-Parser's live HTTP/HTTPS/SOCKS proxy checkers (`aparser_proxies_list`, `aparser_proxies_checkers`, `aparser_proxies_checker_control` — [Proxy Checker docs](https://a-parser.com/docs/en/guides/proxy-checkers)).

A-Parser also offers ready-to-use proxies for high-volume agent workflows:
- **[Unlimited Proxies](https://a-parser.com/en/pages/proxy-unlimited/)** — from **$10/week**, unlimited traffic
- **[Premium Residential Proxies](https://a-parser.com/en/pages/proxy/)** — 10M+ global residential IPs from **$0.9/GB** (1 GB trial)
- **[Premium Mix Proxies](https://a-parser.com/en/pages/proxy-premium-mix/)** — from **$0.3/GB** (free trial)

## Requirements & A-Parser Pricing

This MCP bridge package is MIT-licensed. The built-in `/mcp` endpoint is included in **A-Parser Enterprise** (one-time license, no per-call fees — [A-Parser for AI](https://a-parser.com/en/a-parser-for-ai/)):

- **Lite ($179):** Google & Yandex scrapers, 3 months updates, bonus proxies
- **Pro ($299):** All [110+ scrapers](https://a-parser.com/en/parsers/), custom JS/TS scrapers, 6 months updates, bonus proxies
- **Enterprise ($479):** Full Pro suite + **MCP server**, **HTTP JSON API v2**, multi-core processing, Redis API

Compare plans & buy: **[https://a-parser.com/en/pages/buy/](https://a-parser.com/en/pages/buy/)** · MCP Docs: **[https://a-parser.com/docs/en/api/mcp](https://a-parser.com/docs/en/api/mcp)**

## License

MIT
