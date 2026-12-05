'use strict';

// 知乎 OAuth（Authorization Code Flow）
// 凭证分工：
//   app_id / app_key  —— 代表「本应用」，只在本文件内使用，绝不下发前端
//   access token      —— 代表「已授权的访客」，只存 Node 进程内存
//   开放平台 Access Secret —— 鉴权调用方，仍由 server.js 统一注入
//
// 协议要点（取自官方文档与实测记录）：
//   1. 授权回调参数实际是 authorization_code，不是 code（后端两种都兼容）
//   2. 换 token 的表单字段仍叫 code
//   3. 实测回调可能不返回 state，此时标记 stateVerified=false，不谎称通过 CSRF 校验
//   4. token 只有 1 小时，且没有 refresh，过期必须重新授权

const https = require('https');
const crypto = require('crypto');

const AUTHORIZE_URL = 'https://openapi.zhihu.com/authorize';
const TOKEN_URL = 'https://openapi.zhihu.com/access_token';
const USERINFO_URL = 'https://openapi.zhihu.com/user';

const SESSION_COOKIE = 'nn_oauth';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

// sid -> { token, expiresAt, profile, state, stateVerified }
const sessions = new Map();

function config() {
  return {
    appId: String((process.env.ZHIHU_OAUTH_APP_ID || '')).trim(),
    appKey: String((process.env.ZHIHU_OAUTH_APP_KEY || '')).trim(),
    redirectUri: String((process.env.ZHIHU_OAUTH_REDIRECT_URI || '')).trim()
  };
}

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m = h.match(/^172\.(\d{1,3})\./);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

// 只允许公网 HTTPS，且路径必须是 /auth/callback
function validRedirect(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !isLocalHostname(url.hostname) && url.pathname.endsWith('/auth/callback');
  } catch (e) {
    return false;
  }
}

function sessionIdOf(req) {
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map(function (s) { return s.trim(); }).filter(function (s) {
    return s.indexOf(SESSION_COOKIE + '=') === 0;
  })[0];
  if (!hit) return null;
  const id = decodeURIComponent(hit.slice(SESSION_COOKIE.length + 1));
  return sessions.has(id) ? id : null;
}

function ensureSession(req, res) {
  let id = sessionIdOf(req);

  if (!id) {
    id = crypto.randomBytes(24).toString('base64url');
    sessions.set(id, { token: null, expiresAt: 0, profile: null, state: null, stateVerified: null });
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + encodeURIComponent(id) +
      '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
  }

  return sessions.get(id);
}

// 当前请求携带的、仍然有效的 OAuth token（供 server.js 的 proxy 调用）
function tokenOf(req) {
  const id = sessionIdOf(req);
  if (!id) return null;
  const s = sessions.get(id);
  if (!s || !s.token) return null;
  if (s.expiresAt && s.expiresAt <= Date.now()) {
    s.token = null;
    s.profile = null;
    return null;
  }
  return s.token;
}

function requestJson(options, body) {
  return new Promise(function (resolve, reject) {
    const req = https.request(options, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (e) {
          reject(new Error('知乎返回了无法解析的响应（HTTP ' + res.statusCode + '）'));
          return;
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', function () { reject(new Error('连接知乎服务失败')); });
    req.setTimeout(20000, function () { req.destroy(new Error('请求知乎超时')); });
    if (body) req.write(body);
    req.end();
  });
}

function pick(obj, keys) {
  const source = obj && (obj.data || obj.Data || obj) || {};
  for (let i = 0; i < keys.length; i += 1) {
    if (source[keys[i]] !== undefined && source[keys[i]] !== null) return source[keys[i]];
  }
  return undefined;
}

async function exchangeToken(code) {
  const conf = config();
  const form = new URLSearchParams({
    app_id: conf.appId,
    app_key: conf.appKey,
    grant_type: 'authorization_code',
    redirect_uri: conf.redirectUri,
    code: code
  }).toString();

  const result = await requestJson({
    protocol: 'https:',
    hostname: 'openapi.zhihu.com',
    port: 443,
    path: '/access_token',
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(form),
      Accept: 'application/json'
    }
  }, form);

  const token = pick(result.body, ['access_token', 'accessToken']);
  if (!token) {
    const message = pick(result.body, ['message', 'Message']) || ('换取 token 失败（HTTP ' + result.status + '）');
    throw new Error(String(message).slice(0, 160));
  }

  return {
    token: String(token),
    expiresIn: Number(pick(result.body, ['expires_in', 'expiresIn'])) || 3600
  };
}

// 账号资料没有正式响应 schema，读不到就不显示，绝不猜字段
// 注意：Authorization 必须是开放平台 Access Secret（鉴权调用方），
//       X-OAuth-Token 才是被代表的用户；app_key 只用于换取 token，此处不用。
async function fetchProfile(token, accessSecret) {
  if (!accessSecret) return null;

  const result = await requestJson({
    protocol: 'https:',
    hostname: 'openapi.zhihu.com',
    port: 443,
    path: '/user',
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + accessSecret,
      'X-OAuth-Token': token,
      'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
      Accept: 'application/json'
    }
  });

  const source = (result.body && (result.body.data || result.body.Data || result.body.user)) || null;
  if (!source || typeof source !== 'object') return null;

  return {
    name: source.name || source.Fullname || source.fullname || null,
    avatarUrl: source.avatar_url || source.AvatarUrl || null,
    headline: source.headline || source.Headline || null
  };
}

function status(req, res) {
  const conf = config();
  const s = ensureSession(req, res);

  if (s.expiresAt && s.expiresAt <= Date.now() && s.token) {
    s.token = null;
    s.profile = null;
  }

  return {
    configured: Boolean(conf.appId && conf.appKey && validRedirect(conf.redirectUri)),
    callbackConfigured: validRedirect(conf.redirectUri),
    authorized: Boolean(s.token),
    redirectUri: conf.redirectUri || null,
    profile: s.profile,
    stateVerified: s.stateVerified,
    expiresAt: s.expiresAt ? new Date(s.expiresAt).toISOString() : null
  };
}

function start(req, res) {
  const conf = config();

  if (!conf.appId || !conf.appKey) {
    throw new Error('OAuth 未配置，请先补齐 app_id 与 app_key');
  }
  if (!validRedirect(conf.redirectUri)) {
    throw new Error('回调地址必须是公网 HTTPS 且以 /auth/callback 结尾');
  }

  const s = ensureSession(req, res);
  s.state = crypto.randomBytes(24).toString('base64url');

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('redirect_uri', conf.redirectUri);
  url.searchParams.set('app_id', conf.appId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', s.state);

  return url.toString();
}

async function callback(req, res, query, accessSecret) {
  const conf = config();
  const s = ensureSession(req, res);

  const code = query.get('authorization_code') || query.get('code');
  const returnedState = query.get('state');

  if (!code) {
    throw new Error('回调缺少授权码，可能是你取消了授权');
  }
  if (returnedState && returnedState !== s.state) {
    throw new Error('state 校验失败，请重新发起授权');
  }

  const result = await exchangeToken(code);

  s.token = result.token;
  s.expiresAt = Date.now() + result.expiresIn * 1000;
  s.stateVerified = Boolean(returnedState);
  s.state = null;

  try {
    s.profile = await fetchProfile(result.token, accessSecret);
  } catch (e) {
    s.profile = null;
  }

  return { expiresIn: result.expiresIn };
}

function logout(req, res) {
  const s = ensureSession(req, res);
  s.token = null;
  s.expiresAt = 0;
  s.profile = null;
  s.state = null;
  s.stateVerified = null;
}

module.exports = { status: status, start: start, callback: callback, logout: logout, tokenOf: tokenOf };
