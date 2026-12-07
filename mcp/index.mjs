#!/usr/bin/env node
// MCP bridge: lets opencode (or any MCP client) control the WhatsApp Bulk server over HTTP.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE = (process.env.WA_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
const WA_API_TOKEN = process.env.WA_API_TOKEN || process.env.WA_TOKEN || '';

async function call(method, path, body) {
  const headers = body ? { 'Content-Type': 'application/json' } : {};
  if (WA_API_TOKEN) headers.Authorization = 'Bearer ' + WA_API_TOKEN;
  const res = await fetch(BASE + path, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}
const out = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return out(await fn(args || {})); }
  catch (e) { return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] }; }
};

const server = new McpServer({ name: 'wa-broadcast', version: '1.0.0' });

server.tool('wa_status', 'WhatsApp connection status (qr | authenticated | ready | disconnected). QR image omitted.', {},
  wrap(async () => { const d = await call('GET', '/api/status'); delete d.qr; d.qrAvailable = d.status === 'qr'; return d; }));

server.tool('wa_connect', 'Start the WhatsApp client (produces a QR to scan at the server URL).', {},
  wrap(() => call('POST', '/api/connect', {})));

server.tool('wa_disconnect', 'Disconnect the WhatsApp client (keeps the saved session).', {},
  wrap(() => call('POST', '/api/disconnect', {})));

server.tool('wa_send_broadcast',
  'SENDS REAL WhatsApp messages. Starts a broadcast job and returns the job id. Placeholders like {Nama} are filled from each recipient.',
  {
    numbers: z.array(z.union([z.string(), z.object({ number: z.string(), name: z.string().optional() }).passthrough()])).min(1),
    message: z.string(),
    countryCode: z.string().optional().describe('e.g. 62'),
    delayMin: z.number().optional(),
    delayMax: z.number().optional(),
    messageLink: z.string().optional(),
  },
  wrap((args) => call('POST', '/api/send', args)));

server.tool('wa_list_jobs', 'List broadcast jobs.', {}, wrap(() => call('GET', '/api/jobs')));
server.tool('wa_get_job', 'Progress and recent logs of one job.', { id: z.string() },
  wrap(({ id }) => call('GET', `/api/jobs/${encodeURIComponent(id)}`)));
server.tool('wa_stop_job', 'Stop a running job.', { id: z.string() },
  wrap(({ id }) => call('POST', `/api/jobs/${encodeURIComponent(id)}/stop`, {})));
server.tool('wa_job_report', 'Report of a finished job.', { id: z.string() },
  wrap(({ id }) => call('GET', `/api/jobs/${encodeURIComponent(id)}/report`)));
server.tool('wa_fetch_sheet', 'Fetch recipients from a Google Sheet via the server.',
  { sheetId: z.string(), range: z.string().optional(), sheetName: z.string().optional(), apiKey: z.string().optional(), countryCode: z.string().optional() },
  wrap((args) => call('GET', '/api/sheet/fetch?' + new URLSearchParams(Object.entries(args).filter(([, v]) => v != null)))));

await server.connect(new StdioServerTransport());
