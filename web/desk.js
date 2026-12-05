'use strict';

// 灵感暗格的创作对话：按钮在盒子上方，建议与聊天都出现在右侧对话框
// 依赖 app.js 里已有的 postDeepSeek / requestWritingSuggestions / startWriting 等全局函数

let deskMessages = [];
let deskThinking = false;
let deskGroup = null;
let deskAdviceItems = [];

const deskBodyEl = document.getElementById('deskBody');
const deskInputEl = document.getElementById('deskInput');
const deskSendEl = document.getElementById('deskSend');
const deskGoCreateEl = document.getElementById('deskGoCreate');

function renderDeskChat() {
  if (!deskBodyEl) {
    return;
  }

  deskBodyEl.innerHTML = '';

  if (deskMessages.length === 0 && !deskThinking) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'desk-empty';

    // 展开态下左栏已隐藏，提示语要跟着变
    var activeNow = document.getElementById('fragmentsView') &&
      document.getElementById('fragmentsView').classList.contains('is-desk-active');

    // 一只有点大只的看山，捧着一本书站在那里等你开口
    var coach = createKanshanCoach({
      large: true,
      figure: 'reading',
      motion: 'float',
      className: 'ks-coach--welcome',
      text: '跟我聊聊创作吧' +
        '<br /><span class="ks-coach-sub">在左边任意盒子上点「给点创作建议」，我们就从那一盒素材聊起</span>'
    });

    emptyEl.appendChild(coach);
    deskBodyEl.appendChild(emptyEl);
    return;
  }

  deskMessages.forEach(function (message) {
    const rowEl = document.createElement('div');
    rowEl.className = 'desk-row' + (message.role === 'user' ? ' is-user' : '');

    if (message.role !== 'user') {
      const avatarEl = document.createElement('img');
      avatarEl.className = 'desk-avatar';
      avatarEl.src = 'assets/kanshan-guide.png';
      avatarEl.alt = '刘看山';
      rowEl.appendChild(avatarEl);
    }

    const bubbleEl = document.createElement('p');
    bubbleEl.className = 'desk-bubble' + (message.status === 'error' ? ' is-error' : '');
    bubbleEl.textContent = message.text;
    rowEl.appendChild(bubbleEl);

    deskBodyEl.appendChild(rowEl);
  });

  if (deskThinking) {
    const rowEl = document.createElement('div');
    rowEl.className = 'desk-row';

    const avatarEl = document.createElement('img');
    avatarEl.className = 'desk-avatar';
    avatarEl.src = 'assets/kanshan-guide.png';
    avatarEl.alt = '刘看山';
    rowEl.appendChild(avatarEl);

    const typingEl = document.createElement('p');
    typingEl.className = 'desk-bubble desk-typing';
    typingEl.textContent = '看山正在想…';
    rowEl.appendChild(typingEl);

    deskBodyEl.appendChild(rowEl);
  }

  deskBodyEl.scrollTop = deskBodyEl.scrollHeight;
}

// 对话占据右栏：只把上方的便利贴让出来，左侧灵感盒子完全不动。
// 触发方式不是箭头按钮，而是用户点了「给点创作建议」——那一步本来就该进对话。
const deskBackEl = document.getElementById('deskBack');
const fragmentsViewEl = document.getElementById('fragmentsView');

function setDeskActive(active) {
  if (!fragmentsViewEl) {
    return;
  }

  fragmentsViewEl.classList.toggle('is-desk-active', active);

  if (deskBackEl) {
    deskBackEl.hidden = !active;
  }

  if (typeof renderDeskChat === 'function') {
    renderDeskChat();
  }

  if (active) {
    requestAnimationFrame(function () {
      if (deskBodyEl) {
        deskBodyEl.scrollTop = deskBodyEl.scrollHeight;
      }
    });
  }
}

if (deskBackEl) {
  deskBackEl.addEventListener('click', function () {
    setDeskActive(false);
  });
}

// 供 app.js 的「给点创作建议」调用
window.enterDeskMode = function () {
  setDeskActive(true);
};

// 「去创作」按钮：选中了有素材的盒子就显示，不等建议生成
function syncGoCreateButton() {
  if (!deskGoCreateEl) {
    return;
  }

  var ready = !!(deskGroup && deskGroup.fragments && deskGroup.fragments.length > 0);
  deskGoCreateEl.hidden = !ready;

  if (ready && deskGroup.topic) {
    deskGoCreateEl.textContent = '去创作「' + deskGroup.topic + '」→';
  }
}

// 盒子上方按钮：只基于这一盒素材生成建议，送进右侧对话
async function requestDeskAdvice(group) {
  if (deskThinking || !group || group.fragments.length === 0) {
    return;
  }

  deskGroup = group;
  deskMessages = [];
  deskAdviceItems = [];

  // 只要选中了这一盒，随时可以去创作 —— 不依赖是否生成过建议
  syncGoCreateButton();

  if (!getApiKey() && !useBackendAI()) {
    deskMessages.push({ role: 'ai', status: 'error', text: '请先在设置里填入 key，或启动本地代理。' });
    renderDeskChat();
    return;
  }

  deskThinking = true;
  renderDeskChat();

  try {
    const suggestions = await requestWritingSuggestions(group.fragments);
    deskThinking = false;
    deskAdviceItems = Array.isArray(suggestions) ? suggestions : [];

    adviceState[getGroupKey(group)] = { status: 'done', items: deskAdviceItems };

    deskMessages.push({
      role: 'ai',
      text:
        '围绕「' + group.topic + '」这一盒，我想到几个可以往下写的地方：\n\n' +
        deskAdviceItems.map(function (item, index) {
          return (index + 1) + '. ' + item;
        }).join('\n') +
        '\n\n你想先聊哪一个？'
    });

    renderDeskChat();
    syncGoCreateButton();
  } catch (error) {
    deskThinking = false;
    deskMessages.push({
      role: 'ai',
      status: 'error',
      text: '获取建议失败：' + (error && error.message ? error.message : '未知错误')
    });
    renderDeskChat();
  }
}

// 追问：纯文本回合，不解析 JSON
async function requestDeskReply(group, history, text) {
  const fragmentLines = group.fragments.map(function (fragment) {
    const label = KIND_LABELS[fragment.kind] || '未定';
    return '[' + label + '] ' + fragment.text;
  }).join('\n');

  const messages = [
    {
      role: 'system',
      content:
        '你是刘看山，坐在用户旁边一起整理素材的创作伙伴。' +
        '只基于给出的素材聊思路：可以提问、提醒盲点、给结构建议，但不替用户写正文，也不判断对错，判断权留给用户。' +
        '回答用中文纯文本，3 到 6 句，具体、克制，不列长清单。'
    },
    {
      role: 'user',
      content:
        '这个盒子的素材：\n' + fragmentLines +
        (deskAdviceItems.length
          ? '\n\n刚才给出的建议：\n' + deskAdviceItems.map(function (item) { return '· ' + item; }).join('\n')
          : '')
    }
  ];

  history.forEach(function (message) {
    // 错误提示不是真实对话，不发给模型
    if (message.status === 'error') {
      return;
    }
    messages.push({
      role: message.role === 'user' ? 'user' : 'assistant',
      content: message.text
    });
  });

  messages.push({ role: 'user', content: text });

  // 第 4 个参数 plainText = true：这是纯文本对话，不能要求 JSON
  // 否则会带上 response_format: json_object，而 prompt 里没有 "json" 字样，DeepSeek 直接返回 400
  return postDeepSeek(messages, 800, 30000, true);
}

async function sendDeskMessage() {
  if (deskThinking) {
    return;
  }

  const text = deskInputEl.value.trim();

  if (!text) {
    deskInputEl.focus();
    return;
  }

  if (!deskGroup) {
    deskMessages.push({ role: 'ai', status: 'error', text: '先在左边挑一个盒子，点「给点创作建议」。' });
    renderDeskChat();
    return;
  }

  const history = deskMessages.slice();

  deskInputEl.value = '';
  deskThinking = true;
  deskMessages.push({ role: 'user', text: text });
  renderDeskChat();

  try {
    const reply = await requestDeskReply(deskGroup, history, text);
    deskThinking = false;
    deskMessages.push({ role: 'ai', text: reply });
    renderDeskChat();
    deskInputEl.focus();
  } catch (error) {
    deskThinking = false;
    deskMessages.push({
      role: 'ai',
      status: 'error',
      text: '回应失败：' + (error && error.message ? error.message : '未知错误')
    });
    renderDeskChat();
  }
}

if (deskSendEl) {
  deskSendEl.addEventListener('click', sendDeskMessage);
}

if (deskInputEl) {
  deskInputEl.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      sendDeskMessage();
    }
  });
}

if (deskGoCreateEl) {
  deskGoCreateEl.addEventListener('click', function () {
    if (!deskGroup) {
      return;
    }

    if (deskAdviceItems.length > 0) {
      adviceState[getGroupKey(deskGroup)] = { status: 'done', items: deskAdviceItems };
    }

    startWriting(deskGroup);
  });
}

syncGoCreateButton();
renderDeskChat();
