// ===== 创建浮动面板（两个按钮 + 可选附注输入框） =====
const popup = document.createElement('div');
popup.className = 'first-reader-popup';

// 第一行：两个按钮
const buttonRow = document.createElement('div');
buttonRow.className = 'first-reader-button-row';

// 左边的主按钮：一键存入，保持原来的行为
const saveButton = document.createElement('button');
saveButton.type = 'button';
saveButton.className = 'first-reader-save-button';
saveButton.textContent = '存进暗格';

// 右边的次按钮：展开附注输入框
const noteButton = document.createElement('button');
noteButton.type = 'button';
noteButton.className = 'first-reader-note-button';
noteButton.textContent = '＋写一句';

buttonRow.appendChild(saveButton);
buttonRow.appendChild(noteButton);

// 第二行：附注输入框（默认隐藏）
const noteBox = document.createElement('div');
noteBox.className = 'first-reader-note-box';

const noteInput = document.createElement('input');
noteInput.type = 'text';
noteInput.className = 'first-reader-note-input';
noteInput.placeholder = '写下你的疑问、经历或想法……';

// 输入框下方的「存入」按钮
const noteSaveButton = document.createElement('button');
noteSaveButton.type = 'button';
noteSaveButton.className = 'first-reader-note-save';
noteSaveButton.textContent = '存入';

noteBox.appendChild(noteInput);
noteBox.appendChild(noteSaveButton);

popup.appendChild(buttonRow);
popup.appendChild(noteBox);
document.body.appendChild(popup);

// 记录用户最近一次选中的文字（点面板时选中文字可能会被清掉，所以先存起来）
let selectedText = '';
// 记录选中区域的位置，展开/收起输入框时用来重新摆位置
let lastRect = null;
// 用来存放「0.8 秒后消失」的定时器
let hideTimer = null;

// 把面板摆到选中区域的右上方
function positionPopup(rect) {
  // 先显示出来，才能量到面板的宽高
  popup.classList.add('is-visible');

  const popupWidth = popup.offsetWidth;
  const popupHeight = popup.offsetHeight;

  let left = rect.right - popupWidth;
  let top = rect.top - popupHeight - 8;

  // 超出屏幕左上边时收进屏幕内；上方放不下就改放到选中区域下方
  if (left < 8) {
    left = 8;
  }
  if (top < 8) {
    top = rect.bottom + 8;
  }

  popup.style.left = left + 'px';
  popup.style.top = top + 'px';
}

// 隐藏整个面板，并恢复成初始状态
function hidePopup() {
  clearTimeout(hideTimer);
  popup.classList.remove('is-visible');
  buttonRow.classList.remove('is-hidden');
  noteBox.classList.remove('is-visible');
  noteInput.value = '';
  saveButton.textContent = '存进暗格';
  noteSaveButton.textContent = '存入';
}

// 展开附注输入框：先把上方的两个按钮藏起来，只留下方的「存入」
function expandNoteBox() {
  buttonRow.classList.add('is-hidden');
  noteBox.classList.add('is-visible');
  noteInput.focus();

  // 面板高度变了，重新摆一次位置，避免超出屏幕
  if (lastRect) {
    positionPopup(lastRect);
  }
}

// 收起附注输入框，把上方的按钮显示回来
function collapseNoteBox() {
  buttonRow.classList.remove('is-hidden');
  noteBox.classList.remove('is-visible');
  noteInput.value = '';
  noteSaveButton.textContent = '存入';

  // 面板高度变了，重新摆一次位置
  if (lastRect) {
    positionPopup(lastRect);
  }
}

// ===== 存入一条碎片 =====
// note 为空时不会写入 note 字段
// 注意：这里不再等 AI，先立即用本地规则分类并写入存储
function saveFragment(note) {
  // 第一步：立即用本地关键词规则给出初步分类
  const category = classifyByRules(selectedText, note);

  // 控制台调试日志：能看出这次是根据附注还是原文判断的
  let sourceLabel = '无';
  if (category.source === 'note') {
    sourceLabel = 'note';
  } else if (category.source === 'text') {
    sourceLabel = 'text';
  }
  console.log(
    '分类依据: ' + sourceLabel +
    ' | 判定: ' + category.kind +
    ' | 置信度: ' + category.confidence
  );

  // 组装要保存的这条碎片
  const fragment = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), // 唯一 id
    text: selectedText, // 选中的原文
    url: location.href, // 当前页面网址
    title: document.title, // 当前页面标题
    createdAt: Date.now(), // 存入时间戳（毫秒）
    kind: category.kind, // 初步分类结果：question / experience / opinion / undecided
    confidence: category.confidence // 初步分类置信度
  };

  // 用户写了附注才存 note 字段
  if (note) {
    fragment.note = note;
  }

  // 先读出已有的碎片数组，再把新的追加到末尾
  chrome.storage.local.get({ fragments: [] }, function (result) {
    const fragments = result.fragments;

    fragments.push(fragment);

    chrome.storage.local.set({ fragments: fragments }, function () {
      // 在控制台打印当前一共存了几条
      console.log('碎片已存入，当前共 ' + fragments.length + ' 条');

      // 第二步：碎片已经存好了，再在后台补 AI 分类
      // 不管 AI 多慢，都不会影响上面的「已存」反馈
      requestAIClassification(fragment.id, selectedText, note);
    });
  });
}

// 在后台请求 AI 分类（不阻塞存入流程）
function requestAIClassification(id, text, note) {
  // 先看用户有没有填 key；没填就保留本地规则结果，不发请求
  chrome.storage.local.get({ deepseekKey: '' }, function (result) {
    const apiKey = (result.deepseekKey || '').trim();

    if (!apiKey) {
      return;
    }

    classifyByAI(text, note)
      .then(function (aiResult) {
        // 成功后把这一条的分类结果更新进存储
        updateFragmentCategory(id, aiResult);
      })
      .catch(function (error) {
        // 超时 / 断网 / 返回格式不对：保留本地规则结果
        console.warn('[灵感暗格] AI 补分类失败，保留本地规则结果：', error);
      });
  });
}

// 按 id 找到对应碎片，更新它的 kind 和 confidence
function updateFragmentCategory(id, aiResult) {
  chrome.storage.local.get({ fragments: [] }, function (result) {
    const fragments = result.fragments;

    let found = false;
    fragments.forEach(function (fragment) {
      if (fragment.id === id) {
        fragment.kind = aiResult.kind;
        fragment.confidence = aiResult.confidence;
        found = true;
      }
    });

    // 碎片可能在等待 AI 期间被删掉了，找不到就什么都不做
    if (!found) {
      return;
    }

    chrome.storage.local.set({ fragments: fragments }, function () {
      console.log(
        'AI 分类已补上 | 判定: ' + aiResult.kind +
        ' | 置信度: ' + aiResult.confidence
      );
    });
  });
}

// ===== 监听鼠标松开：判断有没有选中文字 =====
document.addEventListener('mouseup', function (event) {
  // 点在面板自身上时不做处理（否则面板会先被隐藏，点击事件就丢失了）
  if (popup.contains(event.target)) {
    return;
  }

  // 用 window.getSelection() 拿到用户选中的文字
  const selection = window.getSelection();
  const text = selection ? selection.toString().trim() : '';

  // 没有选中文字（或只有空格）就不显示面板
  if (!text) {
    hidePopup();
    return;
  }

  // 记下选中的文字和位置
  selectedText = text;
  lastRect = selection.getRangeAt(0).getBoundingClientRect();

  // 每次新选中都从「两个按钮」的状态开始
  // 顺便取消上一次「已存」遗留的自动消失定时器
  clearTimeout(hideTimer);
  buttonRow.classList.remove('is-hidden');
  noteBox.classList.remove('is-visible');
  noteInput.value = '';
  saveButton.textContent = '存进暗格';
  noteSaveButton.textContent = '存入';

  positionPopup(lastRect);
});

// ===== 点「存进暗格」：直接存，不弹任何输入框 =====
saveButton.addEventListener('click', function (event) {
  event.stopPropagation();

  saveFragment('');

  // 按钮文字变成「已存」，0.8 秒后面板消失
  saveButton.textContent = '已存';
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hidePopup, 800);
});

// ===== 点「＋写一句」：在按钮下方展开输入框 =====
noteButton.addEventListener('click', function (event) {
  event.stopPropagation();
  expandNoteBox();
});

// ===== 点「存入」：把附注一起存进去 =====
noteSaveButton.addEventListener('click', function (event) {
  event.stopPropagation();

  saveFragment(noteInput.value.trim());

  // 按钮文字变成「已存」，0.8 秒后面板消失
  noteSaveButton.textContent = '已存';
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hidePopup, 800);
});

// ===== 输入框快捷键：回车存入，Esc 收起 =====
noteInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    noteSaveButton.click();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    collapseNoteBox();
  }
});

// ===== 点击页面其他地方时，隐藏面板 =====
document.addEventListener('mousedown', function (event) {
  if (popup.contains(event.target)) {
    return;
  }
  hidePopup();
});
