'use strict';

// 知乎 OAuth（Authorization Code Flow）
//
// 凭证分工：
//   app_id / app_key       —— 代表「本应用」，只在服务端使用，绝不下发前端
//   access token           —— 代表「已授权的访客」，加密后放 HttpOnly Cookie
//   开放平台 Access Secret —— 鉴权调用方，由 server.js 统一注入
//
// 为什么用 Cookie 而不是内存 Map：
//   本产品部署在云函数上，同一访客的连续请求可能落到不同实例。
//   内存会话会随实例回收而丢失，导致「刚授权成功、刷新就变回未登录」。
//   把会话加密后放进 Cookie，任何实例都能独立解开，不依赖实例存活。
//
// 协议要点（取自官方文档与实测记录）：
//   1. 授权回调参数实际是 authorization_code，不是 code（两种都兼容）
//   2. 换 token 的表单字段仍叫 code
//   3. 实测回调可能不返回 state，此时标记 stateVerified=false，不谎称通过 CSRF 校验
//   4. token 只有 1 小时，且没有 refresh，过期必须重新授权

const https = require('https');
const crypto = require('crypto');

const AUTHORIZE_URL = 'https://openapi.zhihu.com/authorize';
const TOKEN_URL = 'https://openapi.zhihu.com/access_token';
const USERINFO_URL = 'https://openapi.zhihu.com/user';

const SESSION_COOKIE = 'nn_sess';
const STATE_COOKIE = 'nn_state';
const SESSION_TTL_SEC = 8 * 60 * 60;

function config() {
  return {
    appId: String(process.env.ZHIHU_OAUTH_APP_ID || '').trim(),
    appKey: String(process.env.ZHIHU_OAUTH_APP_KEY || '').trim(),
    redirectUri: String(process.env.ZHIHU_OAUTH_REDIRECT_URI || '').trim()
  };
}

// 会话加密密钥由 app_key 派生：只存在于服务端，泄露 cookie 也解不开内容
function sessionCipherKey() {
  const conf = config();
  return crypto.createHash('sha256')
    .update('notenest-oauth-session|' + (conf.appKey || 'unset'))
    .digest();
}

function seal(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionCipherKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, data]).toString('base64url');
}

function unseal(text) {
  try {
    const raw = Buffer.from(String(text), 'base64url');
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', sessionCipherKey(), iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(out);
  } catch (e) {
    return null;
  }
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map(function (s) { return s.trim(); }).filter(function (s) {
    return s.indexOf(name + '=') === 0;
  })[0];
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
}

function setCookie(res, name, value, maxAge) {
  const parts = [
    name + '=' + encodeURIComponent(value),
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=' + maxAge
  ];
  // 部署在 HTTPS 上时加 Secure；本地 HTTP 预览不加，否则浏览器不保存
  const conf = config();
  if (/^https:/.test(conf.redirectUri)) parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing.slice() : [existing]) : [];
  list.push(parts.join('; '));
  res.setHeader('Set-Cookie', list);
}

function clearCookie(res, name) {
  const parts = [name + '=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (/^https:/.test(config().redirectUri)) parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing.slice() : [existing]) : [];
  list.push(parts.join('; '));
  res.setHeader('Set-Cookie', list);
}

function readSession(req) {
  const raw = cookieValue(req, SESSION_COOKIE);
  if (!raw) return null;
  const payload = unseal(raw);
  if (!payload || typeof payload !== 'object') return null;
  if (payload.exp && payload.exp <= Date.now()) return null;
  return payload;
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

// 当前请求携带的、仍然有效的 OAuth token（供 server.js 的 proxy 调用）
function tokenOf(req) {
  const s = readSession(req);
  return s && s.token ? s.token : null;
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
  const source = (obj && (obj.data || obj.Data || obj)) || {};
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
    const message = pick(result.body, ['message', 'Message'])
      || (typeof result.body === 'string' ? result.body : '')
      || ('换取 token 失败（HTTP ' + result.status + '）');
    throw new Error(String(message).slice(0, 160));
  }

  return {
    token: String(token),
    expiresIn: Number(pick(result.body, ['expires_in', 'expiresIn'])) || 3600
  };
}

// 账号资料没有正式响应 schema，读不到就不显示，绝不猜字段。
// Authorization 必须是开放平台 Access Secret（鉴权调用方），
// X-OAuth-Token 才是被代表的用户；app_key 只用于换取 token，此处不用。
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
  const s = readSession(req);

  return {
    configured: Boolean(conf.appId && conf.appKey && validRedirect(conf.redirectUri)),
    callbackConfigured: validRedirect(conf.redirectUri),
    authorized: Boolean(s && s.token),
    redirectUri: conf.redirectUri || null,
    profile: (s && s.profile) || null,
    stateVerified: s ? Boolean(s.stateVerified) : null,
    expiresAt: s && s.exp ? new Date(s.exp).toISOString() : null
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

  const state = crypto.randomBytes(24).toString('base64url');
  // state 单独放短期 cookie，10 分钟内有效
  setCookie(res, STATE_COOKIE, state, 600);

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('redirect_uri', conf.redirectUri);
  url.searchParams.set('app_id', conf.appId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);

  return url.toString();
}

async function callback(req, res, query, accessSecret) {
  const conf = config();

  const code = query.get('authorization_code') || query.get('code');
  const returnedState = query.get('state');
  const expectedState = cookieValue(req, STATE_COOKIE);

  if (!code) {
    throw new Error('回调缺少授权码，可能是你取消了授权');
  }
  if (returnedState && expectedState && returnedState !== expectedState) {
    throw new Error('state 校验失败，请重新发起授权');
  }

  const result = await exchangeToken(code);

  let profile = null;
  try {
    profile = await fetchProfile(result.token, accessSecret);
  } catch (e) {
    profile = null;
  }

  const payload = {
    token: result.token,
    exp: Date.now() + result.expiresIn * 1000,
    profile: profile,
    stateVerified: Boolean(returnedState)
  };

  setCookie(res, SESSION_COOKIE, seal(payload), SESSION_TTL_SEC);
  clearCookie(res, STATE_COOKIE);

  return { expiresIn: result.expiresIn };
}

function logout(req, res) {
  clearCookie(res, SESSION_COOKIE);
  clearCookie(res, STATE_COOKIE);
}

module.exports = { status: status, start: start, callback: callback, logout: logout, tokenOf: tokenOf };
