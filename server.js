// Claude Phone — relais entre Claude (connecteur MCP) et le téléphone Android.
// Claude appelle  POST /mcp/<TOKEN>   (MCP "Streamable HTTP", réponses JSON)
// Le téléphone se connecte en WebSocket sur  /phone?token=<TOKEN>
'use strict';
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.TOKEN;
if (!TOKEN || TOKEN.length < 16) {
  console.error('Erreur : définis la variable TOKEN (au moins 16 caractères).');
  process.exit(1);
}
const CMD_TIMEOUT_MS = 30000;

let phone = null;              // WebSocket du téléphone connecté
const pending = new Map();     // id -> {resolve, reject, timer}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function sendToPhone(action, params = {}) {
  return new Promise((resolve, reject) => {
    if (!phone || phone.readyState !== 1) {
      return reject(new Error("Le téléphone n'est pas connecté (ouvre l'appli Claude Phone et active le service)."));
    }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Le téléphone ne répond pas (délai dépassé).'));
    }, CMD_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    phone.send(JSON.stringify({ id, action, params }));
  });
}

// ---------- Outils exposés à Claude ----------
const TOOLS = [
  { name: 'phone_status', description: "Vérifie si le téléphone est connecté et renvoie l'appli au premier plan.", inputSchema: { type: 'object', properties: {} } },
  { name: 'phone_screenshot', description: "Capture d'écran du téléphone (image). Les coordonnées x/y des autres outils sont en pixels de cette image à l'échelle 1 (la taille réelle est indiquée dans le texte).", inputSchema: { type: 'object', properties: {} } },
  { name: 'phone_read_screen', description: "Lit l'écran sous forme de texte : chaque élément avec un numéro, son texte, s'il est cliquable/éditable et son centre (x,y). Plus rapide et plus fiable qu'une capture.", inputSchema: { type: 'object', properties: {} } },
  { name: 'phone_tap', description: 'Touche l\'écran à la position x,y (pixels réels).', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
  { name: 'phone_tap_text', description: 'Touche le premier élément visible dont le texte ou la description contient ce texte (insensible à la casse).', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'phone_long_press', description: 'Appui long à la position x,y.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
  { name: 'phone_swipe', description: 'Glisse de (x1,y1) à (x2,y2). Pour faire défiler vers le bas : glisser du bas vers le haut.', inputSchema: { type: 'object', properties: { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, duration_ms: { type: 'number' } }, required: ['x1', 'y1', 'x2', 'y2'] } },
  { name: 'phone_type', description: 'Écrit du texte dans le champ qui a le focus (touche d\'abord le champ). Remplace son contenu.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'phone_key', description: 'Bouton système : back, home, recents, notifications, quick_settings, lock_screen.', inputSchema: { type: 'object', properties: { key: { type: 'string', enum: ['back', 'home', 'recents', 'notifications', 'quick_settings', 'lock_screen'] } }, required: ['key'] } },
  { name: 'phone_list_apps', description: 'Liste les applis installées (nom + package).', inputSchema: { type: 'object', properties: {} } },
  { name: 'phone_open_app', description: 'Ouvre une appli par son nom (ex. "ameli") ou son package.', inputSchema: { type: 'object', properties: { app: { type: 'string' } }, required: ['app'] } },
  { name: 'phone_open_url', description: 'Ouvre une adresse web dans le navigateur du téléphone.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
];

async function callTool(name, args = {}) {
  if (name === 'phone_status') {
    if (!phone || phone.readyState !== 1) return [{ type: 'text', text: 'Téléphone NON connecté.' }];
    const r = await sendToPhone('status');
    return [{ type: 'text', text: 'Téléphone connecté. ' + JSON.stringify(r) }];
  }
  const map = {
    phone_screenshot: 'screenshot', phone_read_screen: 'read_screen', phone_tap: 'tap',
    phone_tap_text: 'tap_text', phone_long_press: 'long_press', phone_swipe: 'swipe',
    phone_type: 'type', phone_key: 'key', phone_list_apps: 'list_apps',
    phone_open_app: 'open_app', phone_open_url: 'open_url',
  };
  const action = map[name];
  if (!action) throw new Error('Outil inconnu : ' + name);
  const r = await sendToPhone(action, args);
  if (action === 'screenshot') {
    return [
      { type: 'image', data: r.png_base64, mimeType: r.mime || 'image/jpeg' },
      { type: 'text', text: `Écran réel ${r.screen_width}x${r.screen_height}, image ${r.width}x${r.height} (multiplie les coordonnées de l'image par ${(r.screen_width / r.width).toFixed(3)}).` },
    ];
  }
  return [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }];
}

// ---------- MCP JSON-RPC ----------
async function handleRpc(msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: (params && params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-phone', version: '1.0.0' },
        instructions: "Contrôle du téléphone Android de l'utilisateur. Commence par phone_read_screen (ou phone_screenshot). Ne tape jamais de mot de passe ni de code : demande à l'utilisateur de le faire.",
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call':
      try {
        const content = await callTool(params.name, params.arguments || {});
        return ok({ content });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: 'Erreur : ' + e.message }], isError: true });
      }
    default:
      if (id === undefined) return null; // notification
      return err(-32601, 'Méthode inconnue : ' + method);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('trop gros')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/' || url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Claude Phone relais OK — téléphone ' + (phone && phone.readyState === 1 ? 'connecté' : 'non connecté'));
  }
  const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
  if (!m || !safeEqual(m[1], TOKEN)) { res.writeHead(404); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
  let body;
  try { body = JSON.parse(await readBody(req)); } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } }));
  }
  const batch = Array.isArray(body);
  const results = (await Promise.all((batch ? body : [body]).map(handleRpc))).filter(Boolean);
  if (results.length === 0) { res.writeHead(202); return res.end(); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(batch ? results : results[0]));
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/phone' || !safeEqual(url.searchParams.get('token') || '', TOKEN)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (phone) try { phone.close(4000, 'remplacé'); } catch {}
    phone = ws;
    console.log(new Date().toISOString(), 'téléphone connecté');
    // Détection des connexions mortes : pas de pong en 45 s => on coupe.
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const ping = setInterval(() => {
      if (ws.readyState !== 1) return;
      if (!ws.isAlive) { console.log(new Date().toISOString(), 'téléphone muet, coupure'); return ws.terminate(); }
      ws.isAlive = false; ws.ping();
    }, 20000);
    ws.on('message', (data) => {
      ws.isAlive = true;
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'hello') return;
      const p = pending.get(msg.id); if (!p) return;
      clearTimeout(p.timer); pending.delete(msg.id);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || 'erreur téléphone'));
    });
    ws.on('close', () => {
      clearInterval(ping);
      if (phone === ws) { phone = null; console.log(new Date().toISOString(), 'téléphone déconnecté'); }
    });
  });
});

server.listen(PORT, () => console.log(`Claude Phone relais sur le port ${PORT}`));
