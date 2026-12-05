'use strict';

// 工作台页面的自动同步桥
//
// 作用：只要装了本插件，打开/停留在工作台页面时，暗格里的碎片会自动投递过去，
//      不需要再点插件面板里的「同步到工作台」。
//
// 为什么用 content script 而不是 externally_connectable：
//   externally_connectable 要求网页知道固定的扩展 ID，而扩展 ID 在没有 key 字段时
//   会随加载路径变化，换台电脑就失效。content script 由浏览器按 matches 自动注入，
//   不依赖 ID，也不需要在网页里硬编码任何东西。
//
// 实现方式：把数据 postMessage 给页面，页面已有的监听器会接住并合并去重。
//   这不绕过页面原有的校验逻辑，数据仍要过 app !== 'first-reader' 那几道检查。

(function () {
  // 同一页面可能被注入多次（前进后退缓存等），只跑一遍
  if (window.__notenestBridgeReady) {
    return;
  }
  window.__notenestBridgeReady = true;

  var lastSentAt = 0;

  async function push(reason) {
    try {
      if (!chrome || !chrome.storage || !chrome.storage.local) {
        return;
      }

      var result = await chrome.storage.local.get({ fragments: [] });
      var fragments = result.fragments || [];

      // 暗格是空的就不打扰页面
      if (fragments.length === 0) {
        return;
      }

      lastSentAt = Date.now();

      window.postMessage({
        type: 'first-reader-sync',
        data: {
          app: 'first-reader',
          version: 1,
          exportedAt: Date.now(),
          fragments: fragments
        },
        auto: true,
        reason: reason || 'load'
      }, '*');
    } catch (error) {
      // 任何失败都静默处理：插件不该影响工作台页面本身能不能用
    }
  }

  // 1) 页面加载后推一次。
  //    document_idle 时 app.js 已执行完、监听器已注册，这里再等一拍更稳。
  setTimeout(function () { push('load'); }, 300);

  // 2) 用户在插件里新存了碎片 —— 已打开的工作台页面自动跟上
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes.fragments) {
        return;
      }
      // 变化太密集时合并一次，避免连续写入触发多次渲染
      var now = Date.now();
      if (now - lastSentAt < 400) {
        clearTimeout(window.__notenestBridgeTimer);
        window.__notenestBridgeTimer = setTimeout(function () { push('changed'); }, 400);
        return;
      }
      push('changed');
    });
  } catch (error) {
    // 老版本浏览器没有 onChanged 时忽略
  }

  // 3) 页面主动求助（例如用户点了「从插件拉取」）：按需再推一次
  window.addEventListener('message', function (event) {
    if (event.source !== window) {
      return;
    }
    var message = event.data;
    if (message && message.type === 'first-reader-request-sync') {
      push('request');
    }
  });

  // 4) 从别的标签页切回来时也补一次，覆盖「在知乎存完碎片再切回来」的场景
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      push('visible');
    }
  });
})();
