'use strict';

// 知乎账号登录：状态展示 + 首屏引导卡 + 发起授权 + 断开
//
// 设计选择：不做「打开页面自动跳授权页」。
// 原因有三：浏览器会拦截非用户触发的跳转；评委打开链接会被直接弹走、看不到产品；
// 授权本身需要用户明确点击才算知情同意。所以做成「首屏显眼卡片 + 顶部实心按钮」，
// 两步都能一键直达知乎授权页。

(function () {
  var authButton = document.getElementById('zhihuAuthButton');
  var authText = document.getElementById('zhihuAuthText');
  var authDot = document.getElementById('zhihuAuthDot');

  var loginCard = document.getElementById('zhihuLoginCard');
  var loginCta = document.getElementById('zhihuLoginCta');

  var demoNote = document.getElementById('zhihuMarketDemoNote');
  var leadEl = document.querySelector('.zhihu-lead');

  var CARD_DISMISS_KEY = 'notenest.oauth.card.dismissed';

  // ---------- 授权跳转 ----------
  var starting = false;

  async function beginLogin() {
    if (starting) return;
    starting = true;

    var status = null;
    try {
      var response = await fetch('/api/oauth/status', { headers: { Accept: 'application/json' } });
      if (response.ok) status = await response.json();
    } catch (error) {
      status = null;
    }

    if (status && status.configured === false) {
      starting = false;
      showBanner(
        status.callbackConfigured === false
          ? '登录暂不可用：回调地址还未配置为公网 HTTPS'
          : '登录暂不可用：应用凭证尚未配置',
        'error'
      );
      return;
    }

    window.location.href = '/api/oauth/start';
  }

  // ---------- 界面状态 ----------
  function setTopButton(state, label) {
    if (!authButton) return;
    authButton.dataset.state = state;
    if (authText) authText.textContent = label;
    if (authDot) authDot.dataset.state = state;
    authButton.title = state === 'on'
      ? '已用知乎账号登录，素材来自你自己的公开数据。点击可断开'
      : '用知乎账号登录，让素材来自你自己的收藏';
  }

  function cardDismissed() {
    try {
      return window.sessionStorage.getItem(CARD_DISMISS_KEY) === '1';
    } catch (error) {
      return false;
    }
  }

  function dismissCard() {
    try {
      window.sessionStorage.setItem(CARD_DISMISS_KEY, '1');
    } catch (error) {
      // 隐私模式下写不进去，忽略即可
    }
    if (loginCard) loginCard.hidden = true;
  }

  function showCard() {
    if (!loginCard || cardDismissed()) return;
    loginCard.hidden = false;
  }

  function applyAuthorized(info) {
    var name = info && info.profile && info.profile.name;

    window.NN_OAUTH = { authorized: true, name: name || null };

    setTopButton('on', name ? ('已登录 · ' + name) : '已登录知乎');

    if (loginCard) loginCard.hidden = true;

    if (demoNote) {
      demoNote.hidden = false;
      demoNote.textContent = '素材来自你自己的公开收藏与创作';
    }
    if (leadEl) {
      leadEl.textContent = '从你自己的知乎收藏与创作出发，挑点能启发你的素材';
    }
  }

  function applyAnonymous() {
    window.NN_OAUTH = { authorized: false, name: null };

    setTopButton('off', '用知乎账号登录');
    showCard();

    if (demoNote) {
      demoNote.hidden = false;
      demoNote.textContent = '当前为演示版，先给你看作者的兴趣方向；登录知乎后换成你自己的';
    }
    if (leadEl) {
      leadEl.textContent = '看看作者关注的方向，从里面挑点能启发你的素材';
    }
  }

  // ---------- 回调结果 ----------
  function readQueryResult() {
    var params = new URLSearchParams(window.location.search);
    var result = params.get('oauth');
    if (!result) return null;

    var reason = params.get('reason') || '';
    params.delete('oauth');
    params.delete('reason');
    var rest = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (rest ? '?' + rest : ''));

    return { result: result, reason: reason };
  }

  function showBanner(text, kind) {
    var el = document.createElement('div');
    el.className = 'zhihu-auth-banner' + (kind === 'error' ? ' is-error' : '');
    el.textContent = text;
    document.body.appendChild(el);

    setTimeout(function () {
      el.classList.add('is-out');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 400);
    }, kind === 'error' ? 7000 : 3000);
  }

  async function loadStatus() {
    try {
      var response = await fetch('/api/oauth/status', { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('status ' + response.status);
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  // ---------- 事件绑定 ----------
  if (authButton) {
    authButton.addEventListener('click', async function () {
      var status = await loadStatus();

      if (status && status.authorized) {
        if (!window.confirm('断开知乎账号？断开后素材会切回作者的示例方向。')) return;
        try {
          await fetch('/api/oauth/logout', { method: 'POST' });
        } catch (error) {
          // 即使失败也刷新，让服务端状态重新决定界面
        }
        window.location.href = window.location.pathname;
        return;
      }

      beginLogin();
    });
  }

  if (loginCta) {
    loginCta.addEventListener('click', beginLogin);
  }

  var closeBtn = document.getElementById('zhihuLoginClose');
  if (closeBtn) {
    closeBtn.addEventListener('click', dismissCard);
  }

  // ---------- 启动 ----------
  (async function boot() {
    var outcome = readQueryResult();
    var status = await loadStatus();

    if (status && status.authorized) {
      applyAuthorized(status);
    } else {
      applyAnonymous();
    }

    if (outcome) {
      if (outcome.result === 'ok') {
        showBanner('已用知乎账号登录', 'ok');
        // 授权后素材要按「你」重新取一次，绕过「只跑一次」保护。
        // 必须先跑这里再发 authready，否则两个入口会各拉一次。
        if (typeof window.reloadZhihuMarket === 'function') {
          window.reloadZhihuMarket();
        }
      } else {
        showBanner('登录失败：' + (outcome.reason || '未知原因'), 'error');
      }
    }

    // 通知 app.js：授权状态已确定，可以按正确的口径拉素材了。
    // 若上面已经重拉过，startMarket 里的保护会跳过，不会重复请求。
    window.NN_OAUTH_READY = true;
    window.dispatchEvent(new Event('notenest:authready'));
  })();
})();
