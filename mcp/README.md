# opencode bridge (MCP)

Lets opencode control the deployed WhatsApp Bulk server. Install once:

    cd mcp && npm install

Add to `opencode.json` (project) or `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "wa-broadcast": {
        "type": "local",
        "command": ["node", "/ABSOLUTE/PATH/TO/mcp/index.mjs"],
        "environment": {
          "WA_API_URL": "https://YOUR-RAILWAY-DOMAIN"
        },
        "disabled": false
      }
    }
  }
}
```

Tools: wa_status, wa_connect, wa_disconnect, wa_send_broadcast (sends real messages), wa_list_jobs, wa_get_job, wa_stop_job, wa_job_report, wa_fetch_sheet.
Note: the server API has no authentication.
