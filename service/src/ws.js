'use strict';
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const maxMessage = 65536;

function frame(op, payload) {
  const n = payload.length;
  const header = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10);
  header[0] = 128 | op;
  header[1] = n < 126 ? n : n <= 65535 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(n, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([header, payload]);
}

function event(type, data) {
  return frame(1, Buffer.from(JSON.stringify({ type, data })));
}

function peer(socket, peers, changed) {
  let pending = Buffer.alloc(0);
  let fragmented = 0;
  let message = Buffer.alloc(0);
  function remove() {
    if (!peers.delete(socket)) return;
    changed();
    return true;
  }
  function close(code) {
    if (!remove()) return;
    const payload = Buffer.isBuffer(code) ? code : Buffer.from([code >> 8, code & 255]);
    socket.end(frame(8, payload));
    setTimeout(() => socket.destroy(), 1000).unref();
  }
  peers.set(socket, close);
  changed();
  socket.on('close', remove);
  socket.on('end', () => { remove(); socket.end(); });
  return function receive(chunk) {
    pending = Buffer.concat([pending, chunk]);
    while (peers.has(socket) && pending.length >= 2) {
      const [first, second] = pending;
      const fin = first & 128;
      const op = first & 15;
      let size = second & 127;
      let offset = 2;
      if ((first & 112) || !(second & 128) || ![0, 1, 2, 8, 9, 10].includes(op)) return close(1002);
      if (op >= 8 && (!fin || size > 125)) return close(1002);
      if (size === 126) {
        if (pending.length < 4) return;
        size = pending.readUInt16BE(2);
        if (size < 126) return close(1002);
        offset = 4;
      } else if (size === 127) {
        if (pending.length < 10) return;
        size = Number(pending.readBigUInt64BE(2));
        if (size < 65536 || pending[2] >= 128) return close(1002);
        offset = 10;
      }
      if (size > maxMessage) return close(1009);
      const start = offset + 4;
      const end = start + size;
      if (pending.length < end) return;
      const body = pending.subarray(start, end);
      for (let i = 0; i < size; i++) body[i] ^= pending[offset + (i % 4)];
      pending = pending.subarray(end);
      if (op === 8) {
        if (size === 1) return close(1002);
        if (size >= 2) {
          const code = body.readUInt16BE();
          if (code < 1000 || [1004, 1005, 1006].includes(code) || (code > 1014 && code < 3000) || code >= 5000) return close(1002);
          if (!isUtf8(body.subarray(2))) return close(1007);
        }
        return close(body);
      }
      if (op === 9) socket.write(frame(10, body));
      if (op >= 8) continue;
      if (fragmented ? op !== 0 : op === 0) return close(1002);
      fragmented ||= op;
      if (message.length + size > maxMessage) return close(1009);
      message = Buffer.concat([message, body]);
      if (fin) {
        if (fragmented === 1 && !isUtf8(message)) return close(1007);
        fragmented = 0;
        message = Buffer.alloc(0);
      }
    }
  };
}

function attachEvents(server, service, allowedOrigin) {
  const peers = new Map();
  const previews = new Map();
  function changed() {
    service.connectedClients = peers.size;
    const wasActive = service.previewClients > 0;
    service.previewClients = previews.size;
    if (wasActive !== (previews.size > 0)) service.updatePreview();
  }
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const key = req.headers['sec-websocket-key'];
    const path = req.url.split('?')[0];
    const preview = path === '/api/v1/preview';
    if (service.closed || req.method !== 'GET' || (!preview && path !== '/api/v1/events') || !allowedOrigin(req.headers.origin) ||
        req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' ||
        !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const receive = peer(socket, preview ? previews : peers, changed);
    if (!preview) socket.write(event('snapshot', service.state));
    else if (service.previewFrame) socket.write(frame(2, service.previewFrame));
    socket.on('data', receive);
    if (head.length) receive(head);
  });
  function broadcast(state) {
    if (!peers.size) return;
    const packet = event('state', state);
    for (const [socket, close] of peers) {
      if (socket.writableLength > 1048576) close(1008);
      else socket.write(packet);
    }
  }
  function sendPreview(jpeg) {
    let packet;
    for (const socket of previews.keys()) {
      if (!socket.writable || socket.writableNeedDrain || socket.writableLength) continue;
      packet ??= frame(2, jpeg);
      socket.write(packet);
    }
    if (packet) service.previewSent();
  }
  service.on('state', broadcast);
  service.on('preview', sendPreview);
  return () => {
    service.off('state', broadcast);
    service.off('preview', sendPreview);
    for (const close of peers.values()) close(1001);
    for (const close of previews.values()) close(1001);
  };
}
module.exports = { attachEvents };
