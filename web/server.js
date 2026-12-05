'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const oauth = require('./oauth');

const PORT = process.env.PORT || 9000;
const ROOT = __dirname;

const IP_LIMIT = 120;
const ALL_LIMIT = 500;
const BODY_LIMIT = 2 * 1024 * 1024;
const ipUsage = new Map();
const allUsage = new Map();

function dayKey() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

// 云函数部署在网关后面时，socket 里永远是网关内网地址，
// 必须优先读网关透传的真实访客 IP，否则所有人共用一个额度桶。
function ipOf(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) {
    // 取最左侧，即最初发起请求的客户端
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }

  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();

  const ip = req.socket.remoteAddress || 'unknown';
  return ip.indexOf('::ffff:') === 0 ? ip.slice(7) : ip;
}

function allow(ip) {
  const day = dayKey();
  const k = day + '|' + ip;
  const nIp = ipUsage.get(k) || 0;
  const nAll = allUsage.get(day) || 0;
  if (nIp >= IP_LIMIT || nAll >= ALL_LIMIT) return false;
  ipUsage.set(k, nIp + 1);
  allUsage.set(day, nAll + 1);
  return true;
}

let keys = { deepseekKey: '', zhihuKey: '' };

// 只保留可安全放进请求头的 ASCII 字符（占位值含中文时也不会崩）
function cleanKey(value) {
  return typeof value === 'string' ? value.replace(/[^\x20-\x7E]/g, '').trim() : '';
}

try {
  const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'server-keys.json'), 'utf8'));
  keys.deepseekKey = cleanKey(saved.deepseekKey);
  keys.zhihuKey = cleanKey(saved.zhihuKey);

  // OAuth 配置：本地从 server-keys.json 读，部署时优先用平台环境变量
  const savedOAuth = saved.oauth || {};
  if (!process.env.ZHIHU_OAUTH_APP_ID) process.env.ZHIHU_OAUTH_APP_ID = cleanKey(savedOAuth.appId);
  if (!process.env.ZHIHU_OAUTH_APP_KEY) process.env.ZHIHU_OAUTH_APP_KEY = cleanKey(savedOAuth.appKey);
  if (!process.env.ZHIHU_OAUTH_REDIRECT_URI) process.env.ZHIHU_OAUTH_REDIRECT_URI = cleanKey(savedOAuth.redirectUri);
} catch (e) {
  console.warn('[notenest] server-keys.json not found');
}

const ROUTES = {
  '/api/deepseek': { method: 'POST', kind: 'deepseek', target: 'https://api.deepseek.com/chat/completions' },
  '/api/zhihu/hot': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/content/hot_list' },
  '/api/zhihu/search': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/content/zhihu_search' },
  '/api/zhihu/recommend': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/user/question_recommendations' },
  '/api/zhihu/me-contents': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/user/contents' },
  '/api/zhihu/favorites': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/user/favlists' },
  '/api/zhihu/favorites-items': { method: 'GET', kind: 'zhihu', target: 'https://developer.zhihu.com/api/v1/user/favlist_contents' }
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  });
  res.end(text);
}

function redirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer'
  });
  res.end();
}

function readBody(req, done) {
  const parts = [];
  let size = 0;
  let failed = false;
  req.on('data', function (chunk) {
    if (failed) return;
    size += chunk.length;
    if (size > BODY_LIMIT) {
      failed = true;
      done(true, null);
      req.destroy();
      return;
    }
    parts.push(chunk);
  });
  req.on('end', function () {
    if (!failed) done(false, Buffer.concat(parts));
  });
  req.on('error', function () {
    if (!failed) {
      failed = true;
      done(true, null);
    }
  });
}

function proxy(route, reqUrl, body, res, visitorToken) {
  const incoming = new URL(reqUrl, 'http://local');
  const target = new URL(route.target);
  target.search = incoming.search;

  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (route.kind === 'deepseek') {
    headers.Authorization = 'Bearer ' + keys.deepseekKey;
    if (body) headers['Content-Length'] = body.length;
  } else {
    headers.Authorization = 'Bearer ' + keys.zhihuKey;
    headers['X-Request-Timestamp'] = String(Math.floor(Date.now() / 1000));

    // 访客已授权：在同一请求上补 X-OAuth-Token，
    // /api/v1/user/* 返回的就是这位访客自己的公开数据，而不是密钥所属账号的。
    // 只有用户数据类接口才带；内容搜索、热榜仍用调用方身份。
    if (visitorToken && route.target.indexOf('/api/v1/user/') !== -1) {
      headers['X-OAuth-Token'] = visitorToken;
    }
  }

  const lib = target.protocol === 'https:' ? https : http;
  const upstream = lib.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    path: target.pathname + target.search,
    method: route.method,
    headers: headers
  }, function (up) {
    res.writeHead(up.statusCode || 502, {
      'Content-Type': up.headers['content-type'] || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    up.pipe(res);
  });

  upstream.on('error', function () {
    if (!res.headersSent) json(res, 502, { error: 'upstream_error', message: '上游服务暂不可用' });
    else res.end();
  });

  if (body && body.length) upstream.write(body);
  upstream.end();
}

function serveFile(pathname, res) {
  let file = '';
  if (pathname === '/') file = path.join(ROOT, 'index.html');
  else if (pathname === '/index.html' || pathname === '/app.js' || pathname === '/app.css' ||
           pathname === '/desk.js' || pathname === '/oauth-client.js') file = path.join(ROOT, pathname.slice(1));
  else if (pathname.indexOf('/assets/') === 0) {
    file = path.normalize(path.join(ROOT, pathname));
    if (file.indexOf(path.join(ROOT, 'assets') + path.sep) !== 0) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
  } else {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  fs.readFile(file, function (err, data) {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

const server = http.createServer(function (req, res) {
  // 前端与后端同源，无需 CORS 头。
  // 不做通配放行，避免任意第三方站点从访客浏览器消耗额度。

  const pathname = new URL(req.url, 'http://local').pathname;

  // ===== 知乎 OAuth（不计入访客体验额度，也不走 API 路由表）=====
  if (pathname === '/api/oauth/status' && req.method === 'GET') {
    json(res, 200, Object.assign({ ok: true }, oauth.status(req, res)));
    return;
  }

  if (pathname === '/api/oauth/start' && req.method === 'GET') {
    try {
      redirect(res, oauth.start(req, res));
    } catch (error) {
      redirect(res, '/?oauth=error&reason=' + encodeURIComponent(error.message));
    }
    return;
  }

  if (pathname === '/auth/callback' && req.method === 'GET') {
    oauth.callback(req, res, new URL(req.url, 'http://local').searchParams, keys.zhihuKey)
      .then(function () { redirect(res, '/?oauth=ok'); })
      .catch(function (error) {
        redirect(res, '/?oauth=error&reason=' + encodeURIComponent(error.message));
      });
    return;
  }

  if (pathname === '/api/oauth/logout' && req.method === 'POST') {
    oauth.logout(req, res);
    json(res, 200, { ok: true });
    return;
  }

  const route = ROUTES[pathname];

  if (req.method === 'OPTIONS' && pathname.indexOf('/api/') === 0) {
    res.writeHead(204);
    res.end();
    return;
  }

  if (!route) {
    if (pathname.indexOf('/api/') === 0) json(res, 404, { error: 'not_found', message: '接口不存在' });
    else serveFile(pathname, res);
    return;
  }

  if (req.method !== route.method) {
    json(res, 405, { error: 'method_not_allowed', message: '请求方法不支持' });
    return;
  }

  if (!allow(ipOf(req))) {
    json(res, 429, { error: 'rate_limited', message: '今天体验额度已用完，明天再来' });
    return;
  }

  if (route.method === 'POST') {
    readBody(req, function (bad, body) {
      if (bad) json(res, 413, { error: 'too_large', message: '请求体过大' });
      else proxy(route, req.url, body, res, oauth.tokenOf(req));
    });
    return;
  }

  proxy(route, req.url, null, res, oauth.tokenOf(req));
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[notenest] listening on 0.0.0.0:' + PORT);
});
