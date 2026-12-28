'use strict';

const crypto = require('crypto');

/**
 * Minimal zero-dependency OBS WebSocket v5 client built on Node 24 native WebSocket.
 */
class ObsWsClient {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.identified = false;
    this.url = 'ws://127.0.0.1:4455';
    this.password = '';
    this.reqSeq = 1;
    this.pending = new Map();
  }

  async connect(url = 'ws://127.0.0.1:4455', password = '', timeoutMs = 4000) {
    this.disconnect();
    this.url = url;
    this.password = password || '';

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(true);
      };

      const timer = setTimeout(() => {
        if (this.ws === ws) this.disconnect();
        done(new Error('OBS WebSocket 连接超时（请确认已在 OBS 工具→WebSocket 服务器设置中启用）'));
      }, timeoutMs);

      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        return done(err);
      }
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        } catch (_) {
          return;
        }

        if (msg.op === 0) {
          // Hello -> send Identify (op: 1)
          const identifyData = { rpcVersion: 1, eventSubscriptions: 0 };
          const auth = msg.d && msg.d.authentication;
          if (auth && auth.challenge && auth.salt) {
            const secret = crypto.createHash('sha256').update(this.password + auth.salt).digest('base64');
            identifyData.authentication = crypto.createHash('sha256').update(secret + auth.challenge).digest('base64');
          }
          try {
            ws.send(JSON.stringify({ op: 1, d: identifyData }));
          } catch (err) {
            done(err);
          }
        } else if (msg.op === 2) {
          // Identified
          this.identified = true;
          done(null);
        } else if (msg.op === 7 && msg.d && msg.d.requestId) {
          // RequestResponse
          const waiter = this.pending.get(msg.d.requestId);
          if (waiter) {
            this.pending.delete(msg.d.requestId);
            clearTimeout(waiter.timer);
            const status = msg.d.requestStatus || {};
            if (status.result) {
              waiter.resolve(msg.d.responseData || {});
            } else {
              waiter.reject(new Error(status.comment || `OBS RPC Error ${status.code || ''}`));
            }
          }
        }
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws !== ws) return done(new Error('OBS 连接已取消'));
        const wasIdentified = this.identified;
        this.connected = false;
        this.identified = false;
        this._rejectAll(new Error(`OBS WebSocket 已断开 (${ev.code})`));
        if (!wasIdentified) {
          const hint = ev.code === 4009 ? 'OBS WebSocket 密码错误' : `无法连接 OBS WebSocket (${ev.code})`;
          done(new Error(hint));
        }
      });

      ws.addEventListener('error', () => {
        if (!this.identified) {
          done(new Error('无法连接到 OBS WebSocket (127.0.0.1:4455)，请确认已在 OBS 开启'));
        }
      });
    });
  }

  disconnect() {
    this.connected = false;
    this.identified = false;
    this._rejectAll(new Error('OBS WebSocket disconnected'));
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }

  _rejectAll(err) {
    for (const [, w] of this.pending) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.pending.clear();
  }

  request(requestType, requestData = {}, timeoutMs = 4000) {
    if (!this.ws || !this.identified) {
      return Promise.reject(new Error('OBS WebSocket 未连接'));
    }
    const requestId = `req_${this.reqSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS RPC 超时: ${requestType}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({
          op: 6,
          d: { requestType, requestId, requestData }
        }));
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async listInputs() {
    const res = await this.request('GetInputList', {});
    return (res.inputs || []).map((x) => ({
      name: x.inputName,
      kind: x.inputKind
    }));
  }

  async getSourceScreenshot(sourceName, width = 640, height = 400) {
    const res = await this.request('GetSourceScreenshot', {
      sourceName,
      imageFormat: 'jpg',
      imageWidth: width,
      imageHeight: height,
      imageCompressionQuality: 72
    });
    return res.imageData || '';
  }
}

module.exports = { ObsWsClient };
