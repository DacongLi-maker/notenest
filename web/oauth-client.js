'use strict';

// 知乎账号连接：状态展示 + 发起授权 + 断开
// 依赖 app.js 已加载（用到 loadZhihuMarket / setMarketNotes 等全局函数）

(function () {
  var authButton = document.getElementById('zhihuAuthButton');
  var authText = document.getElementById('zhihuAuthText');
  var authDot = document.getElementById('zhihuAuthDot');
  var demoNote = document.getElementById('zhihuMarketDemoNote');
  var leadEl = document.querySelector('.zhihu-lead');

  function setState(state, label) {
    if (!authButton) return;
    authButton.dataset.state = state;
    if (authText) authText.textContent = label;
    if (authDot) authDot.dataset.state = state;
  }

  function applyAuthorized(info) {
    var name = info && info.profile && info.profile.name;

    window.NN_OAUTH = { authorized: true, name: name || null };

    setState('on', name ? ('已连接 ' + name) : '已连接知乎');
    authButton.title = '已用知乎账号登录，素材来自你自己的公开数据。点击可断开';

    if (demoNote) {
      demoNote.hidden = false;
      demoNote.textContent = '已连接你的知乎账号，素材来自你自己的公开收藏与创作';
    }
    if (leadEl) {
      leadEl.textContent = '从你自己的知乎收藏与创作出发，挑点能启发你的素材';
    }
  }

  function applyAnonymous() {
    window.NN_OAUTH = { authorized: false, name: null };

    setState('off', '连接知乎');
    authButton.title = '用知乎账号登录，让素材来自你自己的收藏';

    if (demoNote) {
      demoNote.hidden = false;
      demoNote.textContent = '当前为演示版，基于作者的兴趣；连接知乎账号后，将根据你自己的数据为你挑选';
    }
    if (leadEl) {
      leadEl.textContent = '看看作者关注的方向，从里面挑点能启发你的素材';
    }
  }

  // 服务端回调后带回来的结果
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
    }, kind === 'error' ? 7000 : 3200);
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

  if (authButton) {
    authButton.addEventListener('click', async function () {
      var status = await loadStatus();

      if (status && status.authorized) {
        if (!window.confirm('断开知乎账号？断开后素材会切回作者的兴趣方向。')) return;
        try {
          await fetch('/api/oauth/logout', { method: 'POST' });
        } catch (error) {
          // 即使请求失败也刷新，让服务端状态重新决定界面
        }
        window.location.href = window.location.pathname;
        return;
      }

      if (status && status.configured === false) {
        showBanner(status.callbackConfigured === false
          ? '登录暂不可用：回调地址未配置为公网 HTTPS'
          : '登录暂不可用：应用凭证未配置', 'error');
        return;
      }

      window.location.href = '/api/oauth/start';
    });
  }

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
        showBanner('已连接知乎账号', 'ok');
        // 授权成功后重新拉一次素材，这次会带上访客自己的数据
        if (typeof window.loadZhihuMarket === 'function') window.loadZhihuMarket();
      } else {
        showBanner('连接失败：' + (outcome.reason || '未知原因'), 'error');
      }
    }
  })();
})();
