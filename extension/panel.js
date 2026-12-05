// 面板里的三个元素
const listEl = document.getElementById('list'); // 卡片列表区域
const countEl = document.getElementById('count'); // 右上角的「共 X 条」
const clearButton = document.getElementById('clearButton'); // 清空按钮
const exportButton = document.getElementById('exportButton'); // 导出按钮
const syncButton = document.getElementById('syncButton'); // 同步到工作台按钮
const syncStatus = document.getElementById('syncStatus'); // 同步结果提示

// 设置区相关的元素
const settingsButton = document.getElementById('settingsButton'); // 展开/收起设置
const settingsPanel = document.getElementById('settingsPanel'); // 设置区
const deepseekKeyInput = document.getElementById('deepseekKeyInput'); // key 输入框
const saveKeyButton = document.getElementById('saveKeyButton'); // 保存 key
const settingsStatus = document.getElementById('settingsStatus'); // 当前分类状态

// 拼装骨架弹层相关元素
const skeletonOverlay = document.getElementById('skeletonOverlay');
const skeletonTitle = document.getElementById('skeletonTitle');
const skeletonBody = document.getElementById('skeletonBody');
const skeletonClose = document.getElementById('skeletonClose');

// 顶部标签与「草稿自检」页相关元素
const tabFragments = document.getElementById('tabFragments');
const tabReview = document.getElementById('tabReview');
const reviewView = document.getElementById('reviewView');
const panelFooter = document.getElementById('panelFooter');
const draftInput = document.getElementById('draftInput');
const referenceArea = document.getElementById('referenceArea');
const referenceBody = document.getElementById('referenceBody');
const referenceToggle = document.getElementById('referenceToggle');
const referenceAdvice = document.getElementById('referenceAdvice');
const referenceFragments = document.getElementById('referenceFragments');
const draftReviewButton = document.getElementById('draftReviewButton');
const draftResult = document.getElementById('draftResult');

// 草稿自检后续对话相关元素
const draftChat = document.getElementById('draftChat');
const chatMessages = document.getElementById('chatMessages');
const chatInput = document.getElementById('chatInput');
const chatSendButton = document.getElementById('chatSendButton');

// 对话历史（发给 AI，让它记得上下文）
let chatHistory = [];

// 第一轮检查的结果，对话时要一起发给 AI
let lastDraftReview = null;

// 是否正在等待 AI 回复
let chatLoading = false;

// 草稿自检是否正在请求中（避免重复点击）
let draftReviewLoading = false;

// 上一次成功检查时的草稿内容，用于下次对比「改好了什么」
let lastReviewedDraft = '';

// 五种分类对应的标签文字
const KIND_LABELS = {
  question: '❓ 问题',
  experience: '📖 经历',
  fact: '📊 事实',
  opinion: '💡 观点',
  undecided: '⬜ 未定'
};

// 把时间戳变成 11/21 这样的日期格式
function formatDate(timestamp) {
  const date = new Date(timestamp);
  return date.getMonth() + 1 + '/' + date.getDate();
}

// 直接统计某个组里某一类的碎片数量（不估算、不写死）
function countKind(fragments, kind) {
  return fragments.filter(function (fragment) {
    return fragment.kind === kind;
  }).length;
}

// 统计一个组里有几个不同类别（undecided 不计入，最多 4 类）
function countDistinctKinds(fragments) {
  const kinds = ['question', 'experience', 'fact', 'opinion'];
  return kinds.filter(function (kind) {
    return countKind(fragments, kind) > 0;
  }).length;
}

// 每个主题组的 AI 建议状态，key 由组内碎片 id 拼成
// 值：{ status: 'loading' | 'done' | 'error', items: [], message: '' }
const adviceState = {};

// 最近一次渲染的碎片数组，AI 建议回来时用它重新渲染
let lastFragments = [];

// 生成一个组的唯一 key（碎片 id 排序后拼接）
function getGroupKey(group) {
  return group.fragments.map(function (fragment) {
    return fragment.id;
  }).sort().join(',');
}

// 删除一条碎片（按 id 从数组里过滤掉）
function deleteFragment(id) {
  chrome.storage.local.get({ fragments: [] }, function (result) {
    const rest = result.fragments.filter(function (fragment) {
      return fragment.id !== id;
    });

    chrome.storage.local.set({ fragments: rest }, function () {
      // 存好后立即刷新列表
      render(rest);
    });
  });
}

// 生成组头部的一小格统计：❓1 / 📖2 / 💡0（数量为 0 时变灰，但不隐藏）
function createStat(icon, count) {
  const statEl = document.createElement('span');
  statEl.className = 'topic-stat' + (count === 0 ? ' is-zero' : '');
  statEl.textContent = icon + count;
  return statEl;
}

// 生成「偏」状态下的缺口提示文字
function buildMissingHint(questionCount, experienceCount, opinionCount) {
  const missingQuestion = questionCount === 0;
  const missingExperience = experienceCount === 0;
  const missingOpinion = opinionCount === 0;

  // 三类都缺（全是未定碎片）时的兜底
  if (missingQuestion && missingExperience && missingOpinion) {
    return '还缺疑问、经历和观点';
  }

  // 同时缺两类时，把两类的名字拼起来说
  if (missingExperience && missingOpinion) {
    return '还缺经历和观点';
  }
  if (missingQuestion && missingExperience) {
    return '还缺疑问和经历';
  }
  if (missingQuestion && missingOpinion) {
    return '还缺疑问和观点';
  }

  // 只缺一类时，用更具体的说法
  if (missingQuestion) {
    return '还缺一个切入的疑问';
  }
  // 只缺这一桶（经历 + 事实）时，说明两者都还缺
  if (missingExperience) {
    return '还缺经历或事实';
  }
  if (missingOpinion) {
    return '还缺你自己的判断';
  }

  return '';
}

// 生成一个主题组的头部：主题名 + 三类数量 + 状态（偏的时候再加一行缺口提示）
function createTopicHead(group) {
  // 外层容器：上面是进度条那一行，下面可能还有一行缺口提示
  const headerEl = document.createElement('div');
  headerEl.className = 'topic-header';

  const headEl = document.createElement('div');
  headEl.className = 'topic-head';

  // 主题名取组内出现最多的关键词（由 engine.js 的 groupByTopic 算好）
  const nameEl = document.createElement('span');
  nameEl.className = 'topic-name';
  nameEl.textContent = group.topic;
  nameEl.title = group.topic;

  // 三个数字直接由数组 filter 统计得出
  // 第二个桶 = 经历 + 事实（两者合并计数，图标仍用 📖）
  const questionCount = countKind(group.fragments, 'question');
  const experienceCount = group.fragments.filter(function (fragment) {
    return fragment.kind === 'experience' || fragment.kind === 'fact';
  }).length;
  const opinionCount = countKind(group.fragments, 'opinion');

  const statsEl = document.createElement('span');
  statsEl.className = 'topic-stats';
  statsEl.appendChild(createStat('❓', questionCount));
  statsEl.appendChild(createStat('📖', experienceCount));
  statsEl.appendChild(createStat('💡', opinionCount));

  // 状态文字：齐 / 偏 / 少 —— 判定规则保持不变
  const total = group.fragments.length;
  let statusText = '再攒攒';
  let statusClass = 'status-few';

  if (questionCount >= 1 && experienceCount >= 1 && opinionCount >= 1) {
    statusText = '可以拼一篇了';
    statusClass = 'status-full';
  } else if (total >= 3) {
    statusText = '还差点料';
    statusClass = 'status-partial';
  }

  // 三颗圆点按「有没有这一类」独立点亮，与上面的文字判定无关
  // 第一颗 = 问题，第二颗 = 经历/事实，第三颗 = 观点
  const dotFlags = [questionCount > 0, experienceCount > 0, opinionCount > 0];
  const dotsEl = document.createElement('span');
  dotsEl.className = 'topic-dots';

  dotFlags.forEach(function (isOn) {
    const dotEl = document.createElement('span');
    dotEl.className = 'topic-dot ' + (isOn ? 'is-on' : 'is-off');
    dotEl.textContent = isOn ? '●' : '○';
    dotsEl.appendChild(dotEl);
  });

  const statusTextEl = document.createElement('span');
  statusTextEl.className = 'topic-status-text';
  statusTextEl.textContent = statusText;

  const statusEl = document.createElement('span');
  statusEl.className = 'topic-status ' + statusClass;
  statusEl.appendChild(dotsEl);
  statusEl.appendChild(statusTextEl);

  headEl.appendChild(nameEl);
  headEl.appendChild(statsEl);
  headEl.appendChild(statusEl);
  headerEl.appendChild(headEl);

  // 状态是「偏」时，在进度条下方用小灰字说明还缺什么
  if (statusClass === 'status-partial') {
    const hintEl = document.createElement('div');
    hintEl.className = 'topic-hint';
    hintEl.textContent = buildMissingHint(questionCount, experienceCount, opinionCount);
    headerEl.appendChild(hintEl);
  }

  // 按「不同类别的个数」决定要不要提示：
  // 1 类不提示；2-3 类提示「差不多可以动笔」；4 类提示「凑齐完整回答的料」
  const distinctCount = countDistinctKinds(group.fragments);

  if (distinctCount >= 2) {
    const readyEl = document.createElement('div');
    readyEl.className = 'topic-ready';

    const readyText = document.createElement('span');
    readyText.className = 'topic-ready-text';
    readyText.textContent = distinctCount >= 4
      ? '✦ 围绕「' + group.topic + '」你凑齐了一篇完整回答的料'
      : '✦ 围绕「' + group.topic + '」你差不多可以动笔了';

    // 按钮放在同一行
    const actionsEl = document.createElement('div');
    actionsEl.className = 'topic-ready-actions';

    // 「看看能怎么拼」只在四类齐全时出现
    if (distinctCount >= 4) {
      const skeletonButton = document.createElement('button');
      skeletonButton.type = 'button';
      skeletonButton.className = 'topic-ready-button';
      skeletonButton.textContent = '看看能怎么拼';
      skeletonButton.addEventListener('click', function () {
        openSkeleton(group);
      });
      actionsEl.appendChild(skeletonButton);
    }

    // 「给点建议」两档提示条都有
    const adviceButton = document.createElement('button');
    adviceButton.type = 'button';
    adviceButton.className = 'topic-advice-button';
    adviceButton.textContent = '给点建议';
    adviceButton.addEventListener('click', function () {
      requestAdvice(group);
    });
    actionsEl.appendChild(adviceButton);

    readyEl.appendChild(readyText);
    readyEl.appendChild(actionsEl);
    headerEl.appendChild(readyEl);
  }

  // 如果这个组已经请求过建议，把结果显示在提示条下方
  const advice = adviceState[getGroupKey(group)];
  if (advice) {
    headerEl.appendChild(createAdviceBox(advice, group));
  }

  return headerEl;
}

// 把一条碎片渲染成一张卡片
function createCard(fragment) {
  const card = document.createElement('div');
  card.className = 'fragment-card';

  // 点击卡片：在新标签页打开这条碎片的原文网址
  card.addEventListener('click', function () {
    chrome.tabs.create({ url: fragment.url });
  });

  // 左上角的分类标签（以前存的、没有 kind 的数据按「未定」显示）
  const kind = KIND_LABELS[fragment.kind] ? fragment.kind : 'undecided';
  const kindEl = document.createElement('span');
  kindEl.className = 'fragment-kind fragment-kind-' + kind;
  kindEl.textContent = KIND_LABELS[kind];

  // 卡片正文：划选的文字
  const textEl = document.createElement('p');
  textEl.className = 'fragment-text';
  textEl.textContent = fragment.text;

  // 卡片底部：页面标题 + 存入日期
  const sourceEl = document.createElement('div');
  sourceEl.className = 'fragment-source';
  sourceEl.textContent = fragment.title + ' · ' + formatDate(fragment.createdAt);

  // 右上角的删除按钮
  const deleteButton = document.createElement('button');
  deleteButton.type = 'button';
  deleteButton.className = 'fragment-delete';
  deleteButton.textContent = '×';
  deleteButton.title = '删除这条碎片';
  deleteButton.addEventListener('click', function (event) {
    // 阻止冒泡，避免同时触发卡片的「打开原文」点击
    event.stopPropagation();
    deleteFragment(fragment.id);
  });

  card.appendChild(kindEl);
  card.appendChild(textEl);

  // 如果有附注，就在原文下方单独显示（✎ 图标 + 浅色竖线，样式在 panel.css 里）
  if (fragment.note) {
    const noteEl = document.createElement('div');
    noteEl.className = 'fragment-note';
    noteEl.textContent = '✎ ' + fragment.note;
    card.appendChild(noteEl);
  }

  card.appendChild(sourceEl);
  card.appendChild(deleteButton);

  return card;
}

// 生成骨架里的一条原文（text 原样显示；有 note 也原样附在下面）
function createSkeletonItem(fragment, roleLabel) {
  const itemEl = document.createElement('div');
  itemEl.className = 'skeleton-item';

  // 论据需要标注来源：「你的亲身经历」/「可引用的事实」
  if (roleLabel) {
    const roleEl = document.createElement('div');
    roleEl.className = 'skeleton-role';
    roleEl.textContent = roleLabel;
    itemEl.appendChild(roleEl);
  }

  const textEl = document.createElement('div');
  textEl.className = 'skeleton-text';
  textEl.textContent = fragment.text; // 用户原话，一字不改
  itemEl.appendChild(textEl);

  if (fragment.note) {
    const noteEl = document.createElement('div');
    noteEl.className = 'skeleton-note';
    noteEl.textContent = '✎ ' + fragment.note; // 附注也原样显示
    itemEl.appendChild(noteEl);
  }

  return itemEl;
}

// 往骨架里加一节；这一节没有内容就整节不显示
function addSkeletonSection(title, items) {
  if (items.length === 0) {
    return;
  }

  const sectionEl = document.createElement('section');
  sectionEl.className = 'skeleton-section';

  const titleEl = document.createElement('h3');
  titleEl.className = 'skeleton-section-title';
  titleEl.textContent = title;
  sectionEl.appendChild(titleEl);

  items.forEach(function (item) {
    // 论据是 { fragment, label }，其他两类直接是碎片对象
    if (item.fragment) {
      sectionEl.appendChild(createSkeletonItem(item.fragment, item.label));
    } else {
      sectionEl.appendChild(createSkeletonItem(item, ''));
    }
  });

  skeletonBody.appendChild(sectionEl);
}

// 打开某一组的拼装骨架
function openSkeleton(group) {
  // 排列逻辑在 engine.js 的 assembleSkeleton 里，这里只负责展示
  const skeleton = assembleSkeleton(group.fragments);

  skeletonTitle.textContent = '拼装骨架 · ' + group.topic;
  skeletonBody.innerHTML = '';

  addSkeletonSection('从这个疑问切入', skeleton.questions);
  addSkeletonSection('用这些作为论据', skeleton.evidence);
  addSkeletonSection('得出你的判断', skeleton.opinions);

  skeletonOverlay.classList.add('is-open');
}

// 关闭骨架，回到暗格列表
function closeSkeleton() {
  skeletonOverlay.classList.remove('is-open');
}

// 生成 AI 建议展示块（在该组下方）
function createAdviceBox(advice, group) {
  const boxEl = document.createElement('div');
  boxEl.className = 'advice-box';

  // 顶部固定小灰字
  const noteEl = document.createElement('p');
  noteEl.className = 'advice-note';
  noteEl.textContent = '仅供参考，怎么写由你决定';
  boxEl.appendChild(noteEl);

  if (advice.status === 'loading') {
    const loadingEl = document.createElement('p');
    loadingEl.className = 'advice-loading';
    loadingEl.textContent = '思考中…';
    boxEl.appendChild(loadingEl);
    return boxEl;
  }

  if (advice.status === 'error') {
    const errorEl = document.createElement('p');
    errorEl.className = 'advice-error';
    errorEl.textContent = advice.message;
    boxEl.appendChild(errorEl);
  } else {
    // 成功：恰好三条建议
    const adviceList = document.createElement('ol');
    adviceList.className = 'advice-list';
    advice.items.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = item;
      adviceList.appendChild(itemEl);
    });
    boxEl.appendChild(adviceList);
  }

  // 建议下方加「去创作」按钮（加载中不显示）
  const createButton = document.createElement('button');
  createButton.type = 'button';
  createButton.className = 'topic-create-button';
  createButton.textContent = '✍ 去创作';
  createButton.addEventListener('click', function () {
    startWriting(group);
  });
  boxEl.appendChild(createButton);

  return boxEl;
}

// 点「去创作」：把这一组的创作建议和碎片放到草稿页上方的参考区
// 文本框保持空白；只用用户存下的原话和已有的 AI 建议，不生成任何新句子
function startWriting(group) {
  renderReference(group);

  // 切换到草稿自检页
  switchView('review');
}

// 渲染草稿页上方的参考区：创作建议 + 按类别分组的碎片卡片
function renderReference(group) {
  const advice = adviceState[getGroupKey(group)];

  // ---- 第一块：创作建议（只读） ----
  referenceAdvice.innerHTML = '';

  if (advice && advice.status === 'done') {
    const adviceList = document.createElement('ol');
    adviceList.className = 'reference-advice-list';
    advice.items.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = item;
      adviceList.appendChild(itemEl);
    });
    referenceAdvice.appendChild(adviceList);
  } else if (advice && advice.status === 'error') {
    const errorEl = document.createElement('p');
    errorEl.className = 'reference-advice-error';
    errorEl.textContent = advice.message;
    referenceAdvice.appendChild(errorEl);
  } else if (advice && advice.status === 'loading') {
    const loadingEl = document.createElement('p');
    loadingEl.className = 'reference-advice-loading';
    loadingEl.textContent = '思考中…';
    referenceAdvice.appendChild(loadingEl);
  } else {
    const noneEl = document.createElement('p');
    noneEl.className = 'reference-advice-loading';
    noneEl.textContent = '这一组还没有创作建议';
    referenceAdvice.appendChild(noneEl);
  }

  // ---- 第二块：灵感碎片，按类别分组成小卡片（只读） ----
  referenceFragments.innerHTML = '';

  const kindGroups = [
    { kind: 'question', title: '❓ 问题' },
    { kind: 'experience', title: '📖 经历' },
    { kind: 'fact', title: '📊 事实' },
    { kind: 'opinion', title: '💡 观点' },
    { kind: 'undecided', title: '⬜ 未定' }
  ];

  kindGroups.forEach(function (kindGroup) {
    const items = group.fragments.filter(function (fragment) {
      return fragment.kind === kindGroup.kind;
    });

    // 这一类没有碎片就不显示
    if (items.length === 0) {
      return;
    }

    const groupEl = document.createElement('div');
    groupEl.className = 'reference-group';

    const titleEl = document.createElement('h4');
    titleEl.className = 'reference-group-title';
    titleEl.textContent = kindGroup.title;
    groupEl.appendChild(titleEl);

    items.forEach(function (fragment) {
      const cardEl = document.createElement('div');
      cardEl.className = 'reference-card';

      // 原文：正常字色，只读
      const textEl = document.createElement('p');
      textEl.className = 'reference-card-text';
      textEl.textContent = fragment.text;
      cardEl.appendChild(textEl);

      // 有附注就放在原文下方（✎ 开头、字色稍深），没有就只显示原文
      if (fragment.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'reference-card-note';
        noteEl.textContent = '✎ ' + fragment.note;
        cardEl.appendChild(noteEl);
      }

      groupEl.appendChild(cardEl);
    });

    referenceFragments.appendChild(groupEl);
  });

  // 每次打开都默认展开
  referenceArea.hidden = false;
  referenceBody.hidden = false;
  referenceToggle.textContent = '▾ 收起参考区';
}

// 点「给点建议」：先确认有 key，再请求后台 AI
function requestAdvice(group) {
  const key = getGroupKey(group);

  chrome.storage.local.get({ deepseekKey: '' }, function (result) {
    const apiKey = (result.deepseekKey || '').trim();

    // 没填 key：直接在该组下方提示，不发请求
    if (!apiKey) {
      adviceState[key] = { status: 'error', message: '请先在设置里填入 key' };
      render(lastFragments);
      return;
    }

    // 调用中
    adviceState[key] = { status: 'loading' };
    render(lastFragments);

    requestWritingSuggestions(group.fragments)
      .then(function (suggestions) {
        adviceState[key] = { status: 'done', items: suggestions };
        render(lastFragments);
      })
      .catch(function (error) {
        adviceState[key] = {
          status: 'error',
          message: '获取建议失败：' + (error && error.message ? error.message : '未知错误')
        };
        render(lastFragments);
      });
  });
}

// 把碎片数组渲染成「主题分组 + 卡片」的列表
function render(fragments) {
  // 记住这次渲染的数据，AI 建议返回后据此刷新
  lastFragments = fragments;

  // 先清空旧内容
  listEl.innerHTML = '';

  // 条数直接从数组算出来
  countEl.textContent = '共 ' + fragments.length + ' 条';

  // 空的时候显示提示文字
  if (fragments.length === 0) {
    const tip = document.createElement('p');
    tip.className = 'empty-tip';
    tip.textContent = '还没有存过碎片。在知乎页面上选中一句话，点「存进暗格」。';
    listEl.appendChild(tip);
    return;
  }

  // 按主题分组（分组规则在 engine.js 里）
  const groups = groupByTopic(fragments);

  // 组内按存入时间倒序；组之间也按最新一条的时间倒序
  groups.forEach(function (group) {
    group.fragments.sort(function (a, b) {
      return b.createdAt - a.createdAt;
    });
    group.latestAt = group.fragments[0].createdAt;
  });

  groups.sort(function (a, b) {
    return b.latestAt - a.latestAt;
  });

  // 一组一组地画出来
  groups.forEach(function (group) {
    const groupEl = document.createElement('section');
    groupEl.className = 'topic-group';

    groupEl.appendChild(createTopicHead(group));

    group.fragments.forEach(function (fragment) {
      groupEl.appendChild(createCard(fragment));
    });

    listEl.appendChild(groupEl);
  });
}

// 从 chrome.storage.local 读取碎片并显示
function loadFragments() {
  chrome.storage.local.get({ fragments: [] }, function (result) {
    render(result.fragments);
  });
}

// 点「清空暗格」：先确认，确认后才清空
clearButton.addEventListener('click', function () {
  if (!confirm('确定要清空暗格吗？清空后无法恢复。')) {
    return;
  }

  chrome.storage.local.set({ fragments: [] }, function () {
    render([]);
  });
});

// 生成导出文件名，日期按当天生成，例如 first-reader-fragments-2026-11-26.json
function buildExportFileName() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');

  return 'first-reader-fragments-' + now.getFullYear() + '-' + month + '-' + day + '.json';
}

// 点「导出」：把碎片原样打包成 JSON 文件下载
exportButton.addEventListener('click', function () {
  chrome.storage.local.get({ fragments: [] }, function (result) {
    const fragments = result.fragments || [];

    // 空暗格不导出
    if (fragments.length === 0) {
      alert('暗格是空的，没有可导出的碎片');
      return;
    }

    // 固定外层结构，碎片对象原样放进来
    const payload = {
      app: 'first-reader',
      version: 1,
      exportedAt: Date.now(),
      fragments: fragments
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const link = document.createElement('a');
    link.href = url;
    link.download = buildExportFileName();
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    // 下载开始后释放临时地址
    URL.revokeObjectURL(url);
  });
});

// 判断当前标签页是不是工作台网页
function isWorkspaceUrl(url) {
  if (!url) {
    return false;
  }

  return (
    url.indexOf('aiworks.site') !== -1 ||
    url.indexOf('localhost') !== -1 ||
    url.indexOf('127.0.0.1') !== -1
  );
}

// 点「同步到工作台」：把碎片直接投递到当前打开的工作台网页
syncButton.addEventListener('click', async function () {
  syncStatus.textContent = '';

  try {
    // 取当前标签页
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];

    if (!tab || !tab.id) {
      syncStatus.textContent = '找不到当前标签页，请刷新页面后重试';
      return;
    }

    // 读本地碎片
    const result = await chrome.storage.local.get({ fragments: [] });
    const fragments = result.fragments || [];

    if (fragments.length === 0) {
      syncStatus.textContent = '暗格是空的，没有可同步的碎片';
      return;
    }

    // 外层结构固定，碎片原样放进去
    const payload = {
      app: 'first-reader',
      version: 1,
      exportedAt: Date.now(),
      fragments: fragments
    };

    // 先判断当前页是不是工作台。
    // 正常情况 tab.url 可读；若浏览器未返回 url（权限未生效），
    // 退回「直接试注入」的路径，注入失败再提示，避免误判成「没打开工作台」。
    const url = tab.url || tab.pendingUrl || '';

    if (url && !isWorkspaceUrl(url)) {
      syncStatus.textContent = '当前页不是工作台，请先打开工作台网页再点同步';
      return;
    }

    try {
      // 注入脚本：用 func 形式，数据通过 args 传入，不拼字符串
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function (data) {
          window.postMessage({ type: 'first-reader-sync', data: data }, '*');
        },
        args: [payload]
      });
    } catch (injectError) {
      // 注入被拒，通常就是当前页不是工作台（或没权限）
      syncStatus.textContent = '当前页不是工作台，请先打开工作台网页再点同步';
      return;
    }

    syncStatus.textContent = '已发送！切回工作台网页看看';
  } catch (error) {
    syncStatus.textContent = '同步失败：' + (error && error.message ? error.message : error);
  }
});

// 读取本地保存的 key，更新输入框和状态文字
function updateAIStatus() {
  chrome.storage.local.get({ deepseekKey: '' }, function (result) {
    const key = (result.deepseekKey || '').trim();

    // 把已保存的 key 回填到输入框（password 类型不会明文显示）
    deepseekKeyInput.value = key;

    if (key) {
      settingsStatus.textContent = '✅ AI 分类已启用';
      settingsStatus.classList.add('is-enabled');
    } else {
      settingsStatus.textContent = '使用本地规则分类';
      settingsStatus.classList.remove('is-enabled');
    }
  });
}

// 点「设置」展开 / 收起设置区
settingsButton.addEventListener('click', function () {
  settingsPanel.classList.toggle('is-open');
});

// 点「保存」把用户填的 key 存进本地存储（代码里没有任何写死的 key）
saveKeyButton.addEventListener('click', function () {
  const key = deepseekKeyInput.value.trim();

  chrome.storage.local.set({ deepseekKey: key }, function () {
    updateAIStatus();
  });
});

// 监听存储变化：后台补完 AI 分类写回时，卡片标签自动更新
chrome.storage.onChanged.addListener(function (changes, areaName) {
  if (areaName !== 'local' || !changes.fragments) {
    return;
  }

  // 记住滚动位置，刷新后恢复，避免列表突然跳回顶部
  const scrollTop = listEl.scrollTop;
  render(changes.fragments.newValue || []);
  listEl.scrollTop = scrollTop;
});

// 骨架弹层：点 ×、点遮罩、按 Esc 都能关闭
skeletonClose.addEventListener('click', closeSkeleton);
skeletonOverlay.addEventListener('click', function (event) {
  if (event.target === skeletonOverlay) {
    closeSkeleton();
  }
});
document.addEventListener('keydown', function (event) {
  if (event.key === 'Escape' && skeletonOverlay.classList.contains('is-open')) {
    closeSkeleton();
  }
});

// 切换「灵感暗格 / 草稿自检」两个页面
function switchView(viewName) {
  const isReview = viewName === 'review';

  tabFragments.classList.toggle('is-active', !isReview);
  tabReview.classList.toggle('is-active', isReview);

  // 用 hidden 属性显示/隐藏两个页面（简单直接，没有动画）
  listEl.hidden = isReview;
  panelFooter.hidden = isReview;
  countEl.hidden = isReview;
  reviewView.hidden = !isReview;
}

// 渲染草稿自检的结果区域：加载中 / 出错 / 质疑列表
function renderDraftResult(state) {
  draftResult.innerHTML = '';

  if (state.status === 'loading') {
    const loadingEl = document.createElement('p');
    loadingEl.className = 'draft-loading';
    loadingEl.textContent = 'AI 正在读你的草稿…';
    draftResult.appendChild(loadingEl);
    return;
  }

  if (state.status === 'error') {
    const errorEl = document.createElement('p');
    errorEl.className = 'draft-error';
    errorEl.textContent = state.message;
    draftResult.appendChild(errorEl);
    return;
  }

  // 成功：先显示「改好了什么」的正反馈（绿色），再显示三类问题
  const improvements = state.result.improvements || [];

  if (improvements.length > 0) {
    const goodBox = document.createElement('div');
    goodBox.className = 'draft-improvements';

    const goodTitle = document.createElement('p');
    goodTitle.className = 'draft-improvements-title';
    goodTitle.textContent = '✓ 这一版改好了这些';
    goodBox.appendChild(goodTitle);

    const goodList = document.createElement('ul');
    goodList.className = 'draft-improvements-list';
    improvements.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = '✓ ' + item;
      goodList.appendChild(itemEl);
    });
    goodBox.appendChild(goodList);
    draftResult.appendChild(goodBox);
  }

  const categories = [
    { key: 'warnings', title: '⚠ 需要注意的表达' },
    { key: 'questions', title: '? 可能被追问的地方' },
    { key: 'textIssues', title: '✎ 文字问题' }
  ];

  // 统计还有多少条问题，用来判断是不是全部解决了
  let issueCount = 0;

  categories.forEach(function (category) {
    const items = state.result[category.key];
    if (!items || items.length === 0) {
      return;
    }

    issueCount += items.length;

    const sectionEl = document.createElement('section');
    sectionEl.className = 'draft-section';

    const titleEl = document.createElement('h3');
    titleEl.className = 'draft-section-title draft-section-' + category.key;
    titleEl.textContent = category.title;
    sectionEl.appendChild(titleEl);

    const sectionList = document.createElement('ol');
    sectionList.className = 'draft-list';
    items.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = item;
      sectionList.appendChild(itemEl);
    });

    sectionEl.appendChild(sectionList);
    draftResult.appendChild(sectionEl);
  });

  // 三类问题都没有：明确肯定这一版
  if (issueCount === 0) {
    const solvedEl = document.createElement('p');
    solvedEl.className = 'draft-solved';
    solvedEl.textContent = '这一版已经站得住了，可以去发布了';
    draftResult.appendChild(solvedEl);
  }
}

// 清空对话（重新检查草稿时调用）
function clearChat() {
  chatHistory = [];
  lastDraftReview = null;
  chatLoading = false;
  chatMessages.innerHTML = '';
  draftChat.hidden = true;
  chatSendButton.disabled = false;
  chatInput.value = '';
}

// 往对话区追加一个气泡
function appendChatBubble(role, text, extraClass) {
  const bubbleEl = document.createElement('div');
  bubbleEl.className = 'chat-bubble chat-' + role + (extraClass ? ' ' + extraClass : '');
  bubbleEl.textContent = text;
  chatMessages.appendChild(bubbleEl);

  // 自动滚到最新一条
  chatMessages.scrollTop = chatMessages.scrollHeight;

  return bubbleEl;
}

// 发送一条对话消息，把历史一起发给 AI
function sendChatMessage() {
  if (chatLoading) {
    return;
  }

  const message = chatInput.value.trim();

  // 空消息或还没检查过草稿就不发
  if (!message || !lastReviewedDraft || !lastDraftReview) {
    return;
  }

  chatInput.value = '';
  appendChatBubble('user', message);

  chatLoading = true;
  chatSendButton.disabled = true;

  const loadingBubble = appendChatBubble('assistant', '正在想…', 'is-loading');

  requestDraftChat(lastReviewedDraft, lastDraftReview, chatHistory, message)
    .then(function (reply) {
      loadingBubble.remove();
      appendChatBubble('assistant', reply);

      // 成功后再把这一轮写进历史
      chatHistory.push({ role: 'user', content: message });
      chatHistory.push({ role: 'assistant', content: reply });

      chatLoading = false;
      chatSendButton.disabled = false;
    })
    .catch(function (error) {
      loadingBubble.remove();
      appendChatBubble(
        'assistant',
        '对话失败：' + (error && error.message ? error.message : '未知错误'),
        'is-error'
      );

      chatLoading = false;
      chatSendButton.disabled = false;
    });
}

// 点「让 AI 挑挑刺」
function runDraftReview() {
  if (draftReviewLoading) {
    return;
  }

  const draft = draftInput.value.trim();

  // 空草稿不发请求
  if (!draft) {
    renderDraftResult({ status: 'error', message: '先粘贴一段草稿再试' });
    return;
  }

  chrome.storage.local.get({ deepseekKey: '' }, function (result) {
    const apiKey = (result.deepseekKey || '').trim();

    // 没填 key 时明确提示，不发请求
    if (!apiKey) {
      renderDraftResult({
        status: 'error',
        message: '请先在设置里填入 key（切回「灵感暗格」，点底部「设置」）'
      });
      return;
    }

    draftReviewLoading = true;

    // 新一轮检查：清空上一轮的对话，避免上下文对不上
    clearChat();
    renderDraftResult({ status: 'loading' });

    // 把上一次检查的草稿一起发过去，让 AI 对比出改好了哪些地方
    requestDraftFeedback(draft, lastReviewedDraft)
      .then(function (result) {
        draftReviewLoading = false;

        // 记住这次的草稿，作为下一次对比的基准
        lastReviewedDraft = draft;

        // 记住第一轮结果，后续对话要一起发给 AI
        lastDraftReview = result;

        renderDraftResult({ status: 'done', result: result });

        // 第一轮质疑出来后，显示对话区
        draftChat.hidden = false;

        // 第一次检查成功后，按钮改为「改好了，再检查一次」
        draftReviewButton.textContent = '改好了，再检查一次';
      })
      .catch(function (error) {
        draftReviewLoading = false;
        renderDraftResult({
          status: 'error',
          message: '挑刺失败：' + (error && error.message ? error.message : '未知错误')
        });
      });
  });
}

// 顶部两个标签的切换
tabFragments.addEventListener('click', function () {
  switchView('fragments');
});
tabReview.addEventListener('click', function () {
  switchView('review');
});

// 草稿自检按钮
draftReviewButton.addEventListener('click', runDraftReview);

// 对话区：点发送按钮或按回车发送
chatSendButton.addEventListener('click', sendChatMessage);
chatInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    sendChatMessage();
  }
});

// 参考区的折叠 / 展开
referenceToggle.addEventListener('click', function () {
  const isCollapsed = !referenceBody.hidden;

  referenceBody.hidden = isCollapsed;
  referenceToggle.textContent = isCollapsed ? '▸ 展开参考区' : '▾ 收起参考区';
});

// 面板一打开就读取一次数据
loadFragments();

// 同时读取一次 key，显示当前分类状态
updateAIStatus();
