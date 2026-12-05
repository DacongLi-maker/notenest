// ============================================================
// notenest —— 独立网页版
// 逻辑来自 Chrome 插件（engine.js / panel.js / background.js），
// 只把「划选录入」换成「手敲 + 贴一段话让 AI 拆」，
// 存储从 chrome.storage 换成 localStorage。
// 约束保持不变：AI 不代写正文、不判观点对错。
// ============================================================

// ===== 关键词常量（以后想调整分类规则，改这里就行）=====
const QUESTION_KEYWORDS = [
  '为什么', '怎么', '如何', '是不是', '有没有', '吗', '呢', '？', '?'
];

const EXPERIENCE_KEYWORDS = [
  '我', '当时', '那年', '我们', '亲身', '经历', '记得', '遇到过', '待过'
];

const OPINION_KEYWORDS = [
  '其实', '应该', '根本', '本质', '问题在于', '不是', '而是', '认为',
  '关键是', '显然', '未必'
];

const FACT_KEYWORDS = [
  '得过', '拿过', '获得', '曾经', '历史上', '数据显示', '根据', '统计',
  '年', '届', '第一', '纪录'
];

const CONFIDENCE_STEP = 0.3;

const ALLOWED_KINDS = ['question', 'experience', 'fact', 'opinion', 'undecided'];

// AI 必须在这四类里选一个，不允许「未定」。
// 「未定」只保留给「请求失败」这一种情况，不再作为 AI 的合法答案。
const AI_KINDS = ['question', 'experience', 'fact', 'opinion'];

const KIND_LABELS = {
  question: '❓ 问题',
  experience: '📖 经历',
  fact: '📊 事实',
  opinion: '💡 观点',
  undecided: '⬜ 未定'
};

const KIND_NAMES = {
  question: '问题',
  experience: '经历',
  fact: '事实',
  opinion: '观点',
  undecided: '未定'
};

// ===== 存储（localStorage，代替插件的 chrome.storage.local）=====
const STORAGE_FRAGMENTS = 'workbench.fragments';
// 墓碑：网页里删过的碎片 id。
// 插件每次打开页面都会全量重推，不记下来就会出现「删了刷新又回来」。
const STORAGE_DELETED_IDS = 'workbench.deletedIds';
const STORAGE_API_KEY = 'workbench.deepseekKey';
// 知乎开放平台的 Access Secret 与「每日推荐次数」记录
const STORAGE_ZHIHU_KEY = 'zhihuKey';
const STORAGE_ZHIHU_USAGE = 'zhihuUsage';
// 草稿正文（只存正文，不含 AI 质疑/对话）
const STORAGE_DRAFT = 'notenest.draft';

function loadFragments() {
  try {
    const raw = localStorage.getItem(STORAGE_FRAGMENTS);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}

// 墓碑：读过哪些 id 被删过
function loadDeletedIds() {
  try {
    const raw = localStorage.getItem(STORAGE_DELETED_IDS);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}

function saveDeletedIds(list) {
  try {
    // 只留最近 500 条，避免无限膨胀
    const trimmed = list.slice(-500);
    localStorage.setItem(STORAGE_DELETED_IDS, JSON.stringify(trimmed));
  } catch (error) {
    /* 存不进去不影响主流程 */
  }
}

function markDeleted(id) {
  if (id === undefined || id === null || id === '') {
    return;
  }
  const list = loadDeletedIds();
  const key = String(id);
  if (list.indexOf(key) === -1) {
    list.push(key);
    saveDeletedIds(list);
  }
}

function saveFragments(list) {
  try {
    localStorage.setItem(STORAGE_FRAGMENTS, JSON.stringify(list));
  } catch (error) {
    console.warn('[notenest] 保存失败：', error);
  }
}

// 从本地存储读取用户自己填的 DeepSeek key（代码里不写死任何 key）
// 安全版：前端不再持有任何密钥。
// 密钥只存在服务端 server-keys.json，浏览器永远拿不到、也不发送。
// 保留这两个函数仅为兼容旧调用点，恒定返回空字符串。
function getApiKey() {
  return '';
}

// 从本地存储读取知乎 Access Secret（同样不写死）
function getZhihuKey() {
  return '';
}

// ===== 后端代理开关 =====
// 开启后：没填 key 的请求走同源 /api 代理，key 只留在服务器
const BACKEND_ENABLED = true;

function isUsingBackend() {
  return BACKEND_ENABLED;
}

// 部署后与页面同源用相对路径；本地用 8000 等静态端口时指向 127.0.0.1:9000
function backendBaseUrl() {
  if (!isUsingBackend()) {
    return '';
  }

  if (location.protocol === 'file:') {
    return 'http://127.0.0.1:9000';
  }

  if (location.port && location.port !== '9000' &&
      (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    return 'http://127.0.0.1:9000';
  }

  return '';
}

// 安全版：一律走后端代理，不存在"前端自带 key 直连"这条路
function useBackendAI() {
  return true;
}

function useBackendZhihu() {
  return true;
}

// 429 时统一读出「今天体验额度已用完，明天再来」
async function readRateLimitMessage(response) {
  if (response.status !== 429) {
    return '';
  }

  try {
    const data = await response.clone().json();
    if (data && data.error === 'rate_limited') {
      return data.message || '今天体验额度已用完，明天再来';
    }
  } catch (error) {
    // 忽略解析失败，用默认文案
  }

  return '今天体验额度已用完，明天再来';
}

// ===== 本地关键词分类（AI 失败 / 没填 key 时的兜底）=====
function countKeywordHits(text, keywords) {
  let hits = 0;
  keywords.forEach(function (keyword) {
    if (text.indexOf(keyword) !== -1) {
      hits = hits + 1;
    }
  });
  return hits;
}

function buildResult(kind, hits) {
  let confidence = Math.round(hits * CONFIDENCE_STEP * 100) / 100;
  if (confidence > 1) {
    confidence = 1;
  }

  // 只要命中关键词就给出类别，不再因为「只命中一个」而退回未定。
  // 原来单命中只有 0.3 < 0.5，会全部落进「待确认」；
  // 而分类本来就允许多问一次 AI 校正，没必要在本地就先放弃。
  if (confidence <= 0) {
    return { kind: 'undecided', confidence: 0 };
  }

  return { kind: kind, confidence: confidence };
}

// 优先级：疑问 → 经历 → 观点 → 事实
// 经历提到前面，是因为「我爸/我朋友」这类第一人称叙事信号比「不是」更可靠，
// 「不是」在叙述句里到处都是，放前面会把经历误判成观点。
function classifyTextByKeywords(content) {
  let hits = countKeywordHits(content, QUESTION_KEYWORDS);
  if (hits > 0) {
    return buildResult('question', hits);
  }

  hits = countKeywordHits(content, EXPERIENCE_KEYWORDS);
  if (hits > 0) {
    return buildResult('experience', hits);
  }

  hits = countKeywordHits(content, OPINION_KEYWORDS);
  if (hits > 0) {
    return buildResult('opinion', hits);
  }

  hits = countKeywordHits(content, FACT_KEYWORDS);
  if (hits > 0) {
    return buildResult('fact', hits);
  }

  return { kind: 'undecided', confidence: 0 };
}

// 返回 { kind, confidence, source }
function classifyByRules(text, note) {
  const noteText = (note || '').trim();
  const content = (text || '').trim();

  // 附注是用户自己的话，最能代表他的立场，优先用它判断
  if (noteText) {
    const noteResult = classifyTextByKeywords(noteText);
    if (noteResult.kind !== 'undecided') {
      return { kind: noteResult.kind, confidence: noteResult.confidence, source: 'note' };
    }
  }

  if (content) {
    const textResult = classifyTextByKeywords(content);
    if (textResult.kind !== 'undecided') {
      return { kind: textResult.kind, confidence: textResult.confidence, source: 'text' };
    }
  }

  // 四组关键词都没命中：按句式给一个保底归属，不让它卡在「待确认」。
  // 判断依据很粗但方向对：在讲故事→经历，在陈述可核信息→事实，其余→观点。
  const fallback = guessKindByShape(content);
  return { kind: fallback, confidence: 0.2, source: 'shape' };
}

// 兜底：没有关键词可依时，按句子形态猜一个最可能的类别
function guessKindByShape(text) {
  const t = String(text || '');

  // 问句
  if (/[?？]\s*$/.test(t) || /^(为什么|怎么|如何|是否|能不能)/.test(t)) {
    return 'question';
  }

  // 第一人称叙述 / 讲别人的事 → 经历
  if (/(我|我们|朋友|同事|亲戚|家人|同学)/.test(t) && t.length >= 12) {
    return 'experience';
  }

  // 有明显的数据、时间、机构 → 事实
  if (/(\d+\s*(年|月|日|岁|万|亿|%|个|次))|(数据显示|统计|调查|报告)/.test(t)) {
    return 'fact';
  }

  // 其余当作观点（用户存下来的多半是有态度的话）
  return 'opinion';
}

// ===== 主题分组 =====
const TOPIC_STOPWORDS = [
  '为什么', '什么', '怎么', '如何', '这么', '那么', '这样', '那样',
  '这种', '那种', '这个', '那个', '这些', '那些', '这里', '那里',
  '我们', '你们', '他们', '她们', '大家', '自己',
  '因为', '所以', '但是', '如果', '虽然', '然后', '而且',
  '可以', '可能', '已经', '就是', '还是', '真的', '非常',
  '当然', '其实', '不过', '确实', '应该', '比较', '特别',
  '觉得', '知道', '认为', '一个', '一些', '没有', '不是',
  '的', '了', '是', '在', '和', '吗', '呢', '吧', '啊', '呀', '哦',
  '也', '就', '都', '而', '与', '及', '着', '过', '被', '把', '让',
  '我', '你', '他', '她', '它', '们', '这', '那'
].sort(function (a, b) {
  return b.length - a.length;
});

const TOPIC_STOPWORD_REGEX = new RegExp(TOPIC_STOPWORDS.join('|'), 'g');

function extractTopicKeywords(text) {
  const keywords = new Set();

  let clean = (text || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ');
  clean = clean.replace(TOPIC_STOPWORD_REGEX, ' ');

  const tokens = clean.split(/\s+/).filter(Boolean);

  tokens.forEach(function (token) {
    if (/^[a-z0-9]+$/.test(token)) {
      if (token.length >= 2) {
        keywords.add(token);
      }
      return;
    }

    if (token.length === 1) {
      keywords.add(token);
      return;
    }

    // 中文优先保留 3-4 字连续片段（人名/赛事名常见长度），再补 2 字片段。
    // 这样「樊振东」会作为整体关键词保留，不会被硬切成「樊振」。
    [4, 3].forEach(function (size) {
      if (token.length < size) {
        return;
      }

      for (let i = 0; i <= token.length - size; i++) {
        keywords.add(token.substr(i, size));
      }
    });

    for (let i = 0; i < token.length - 1; i++) {
      keywords.add(token.substr(i, 2));
    }
  });

  return keywords;
}

function hasCommonKeyword(setA, setB) {
  const small = setA.size <= setB.size ? setA : setB;
  const big = small === setA ? setB : setA;

  let found = false;
  small.forEach(function (keyword) {
    if (!found && big.has(keyword)) {
      found = true;
    }
  });

  return found;
}

// 把碎片按主题分组：返回 [{ topic, fragments }, ...]
function groupByTopic(list) {
  const rawGroups = [];

  list.forEach(function (fragment) {
    // 优先用附注（用户自己的话），没有附注再用原文
    const noteText = (fragment.note || '').trim();
    const keywords = extractTopicKeywords(noteText || fragment.text || '');

    let group = null;
    for (let i = 0; i < rawGroups.length; i++) {
      if (hasCommonKeyword(rawGroups[i].keywords, keywords)) {
        group = rawGroups[i];
        break;
      }
    }

    if (!group) {
      group = { keywords: new Set(), keywordCounts: {}, fragments: [] };
      rawGroups.push(group);
    }

    group.fragments.push(fragment);

    keywords.forEach(function (keyword) {
      group.keywords.add(keyword);
      group.keywordCounts[keyword] = (group.keywordCounts[keyword] || 0) + 1;
    });
  });

  return rawGroups.map(function (group) {
    let topic = '';
    let maxCount = 0;

    // 同票时优先 3 字片段（人名最常见），其次 4 字，最后 2 字。
    // 2 字片段在只有一两条碎片共享时只是临时组名，AI 可用时会被替换。
    function rank(keyword) {
      if (keyword.length === 3) return 3;
      if (keyword.length === 4) return 2;
      if (keyword.length === 2) return 1;
      return 0;
    }

    Object.keys(group.keywordCounts).forEach(function (keyword) {
      const count = group.keywordCounts[keyword];

      if (count > maxCount ||
          (count === maxCount && rank(keyword) > rank(topic))) {
        maxCount = count;
        topic = keyword;
      }
    });

    return {
      topic: topic || '未命名',
      fragments: group.fragments
    };
  });
}

// ===== AI 给分组命名（主方案）=====
// 组名缓存：key 是组内碎片 id 组合，同一批碎片不重复请求
const aiTopicNameCache = new Map();
const aiTopicNameAttempted = new Set();

function applyCachedTopicNames(groups) {
  groups.forEach(function (group) {
    const cached = aiTopicNameCache.get(getGroupKey(group));

    if (cached) {
      group.topic = cached;
    }
  });
}

async function nameGroupsByAI(groups) {
  const blocks = groups.map(function (group, index) {
    const lines = group.fragments.slice(0, 6).map(function (fragment, i) {
      const text = String(fragment.note || fragment.text || '').replace(/\s+/g, ' ').trim();
      return (i + 1) + ') ' + text.slice(0, 60);
    });

    return '第' + index + '组：\n' + lines.join('\n');
  });

  try {
    const content = await postDeepSeek(
      [
        { role: 'system', content: '你是中文主题命名助手，只输出 JSON。' },
        {
          role: 'user',
          content: [
            '下面有几组碎片，请为每一组起一个准确的主题名。主题名必须是完整的人名/赛事名/事物名（如「樊振东」「国乒梯队建设」），不要截断人名，不要用「当然」「其实」这类虚词。严格返回 JSON：{"0":"主题名","1":"主题名"}，键是组的序号。',
            '',
            blocks.join('\n\n')
          ].join('\n')
        }
      ],
      200,
      12000
    );

    const parsed = JSON.parse(stripCodeFence(content));
    let changed = false;

    groups.forEach(function (group, index) {
      const raw = parsed ? parsed[String(index)] : '';
      const name = typeof raw === 'string'
        ? raw.replace(/[「」『』"'“”]/g, '').trim()
        : '';

      if (!name || name.length > 20 || name.length < 2 ||
          TOPIC_STOPWORDS.indexOf(name) !== -1 || name === group.topic) {
        return;
      }

      aiTopicNameCache.set(getGroupKey(group), name);
      changed = true;
    });

    if (changed) {
      render(lastFragments);
    }
  } catch (error) {
    // AI 失败就保留原关键词
  }
}

function scheduleTopicNaming(groups) {
  if (!getApiKey() && !useBackendAI()) {
    return;
  }

  const pending = groups.filter(function (group) {
    const key = getGroupKey(group);
    return !aiTopicNameCache.has(key) && !aiTopicNameAttempted.has(key);
  });

  if (pending.length === 0) {
    return;
  }

  pending.forEach(function (group) {
    aiTopicNameAttempted.add(getGroupKey(group));
  });

  nameGroupsByAI(pending);
}

// ===== 拼装骨架（只做排列，不改写文字，不调用 AI）=====
function assembleSkeleton(list) {
  const questions = [];
  const evidence = [];
  const opinions = [];

  list.forEach(function (fragment) {
    if (fragment.kind === 'question') {
      questions.push(fragment);
    } else if (fragment.kind === 'experience') {
      evidence.push({ fragment: fragment, label: '你的亲身经历' });
    } else if (fragment.kind === 'fact') {
      evidence.push({ fragment: fragment, label: '可引用的事实' });
    } else if (fragment.kind === 'opinion') {
      opinions.push(fragment);
    }
  });

  return { questions: questions, evidence: evidence, opinions: opinions };
}

// ===== DeepSeek 调用（网页里直接请求，不需要后台 worker）=====
// 云函数闲时会被回收，第一次请求要等冷启动。
// 8 秒不够用，会导致碎片卡在「待归档」，所以放宽到 15 秒（与创作建议一致）。
// 云函数闲时被回收，首次请求要等冷启动。分类是最早发出的请求，
// 给足 25 秒，宁可慢一点也不要第一次就失败。
const AI_TIMEOUT_MS = 25000;
const SPLIT_TIMEOUT_MS = 20000;
const SUGGEST_TIMEOUT_MS = 15000;
const DRAFT_TIMEOUT_MS = 20000;
const CHAT_TIMEOUT_MS = 20000;

function stripCodeFence(content) {
  return String(content)
    // 有些模型会在 JSON 里插入 <|endoftext|> 之类的控制 token，
    // 直接 JSON.parse 会失败，导致分类「第一次不成功」
    .replace(/<\|[^|>]*\|>/g, '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
}

// plainText 为 true 时不要 JSON 格式约束（对话轮次用纯文本回复）
async function postDeepSeek(messages, maxTokens, timeoutMs, plainText) {
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, timeoutMs);

  const payload = {
    model: 'deepseek-chat',
    messages: messages,
    temperature: 0,
    max_tokens: maxTokens
  };

  // 只有需要 JSON 的请求（分类 / 建议 / 第一轮质疑 / 拆分）才加这个约束
  if (!plainText) {
    payload.response_format = { type: 'json_object' };
  }

  let response;
  try {
    // 只打自家后端；密钥由服务端注入，前端不携带任何凭据
    const url = backendBaseUrl() + '/api/deepseek';
    const headers = { 'Content-Type': 'application/json' };

    response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('请求超时');
    }
    throw new Error('网络请求失败（可能是跨域被拦，试试用本地 HTTP 服务打开）');
  } finally {
    clearTimeout(timer);
  }

  const limitedText = await readRateLimitMessage(response);

  if (limitedText) {
    throw new Error(limitedText);
  }

  if (!response.ok) {
    throw new Error('接口返回状态码 ' + response.status);
  }

  const data = await response.json();
  const content =
    data &&
    data.choices &&
    data.choices[0] &&
    data.choices[0].message &&
    data.choices[0].message.content;

  if (!content) {
    throw new Error('接口返回内容为空');
  }

  return content;
}

// ----- 1. 给一条碎片分类 -----
function buildClassifyPrompt(text, note) {
  return [
    '请判断下面这条内容属于哪一类。',
    '优先根据「用户附注」判断，因为那是用户自己的话；附注为空时，再根据「原文」判断。',
    '',
    '原文：',
    text || '（无）',
    '',
    '用户附注：',
    note || '（无）',
    '',
    '可选类别（必须四选一，没有「都不属于」这个选项）：',
    'question：问题，表达疑惑、不确定、想追问。例：「世青赛重要吗」',
    'experience：经历，说话人自己的亲身经验、第一人称见闻。例：「我待过的县医院一周只开三天」',
    'fact：事实，客观事实、数据、别人做过的事、历史事件，可以用来当论据，但不是说话人亲身经历。例：「方博得过世乒赛全满贯」',
    'opinion：观点，表达判断、立场、评价。例：「世青赛有说服力」',
    '',
    '判断顺序（按这个顺序想，但只输出最终结果）：',
    '1. 先看「用户附注」——那是用户自己的话，最能代表他的立场；',
    '2. 附注里出现「我 / 我当时 / 我小时候 / 我见过」这类第一人称亲历，优先判 experience；',
    '3. 附注在表达「好 / 不好 / 应该 / 更强 / 有意义」这类判断，判 opinion；',
    '4. 附注在陈述可核实的客观信息（数据、时间、别人的事迹），判 fact；',
    '5. 附注在发问或表达困惑，判 question；',
    '6. 附注为空时，按同样的逻辑看原文。',
    '',
    '注意：内容只要表达了一个立场或评价，即使很短，也是 opinion；',
    '只要是用户自己的亲身经历，即使包含事实成分，也优先 experience。',
    '必须给出四类中的一个，不要因为不确定就回避。',
    '',
    '只返回 JSON，格式必须是：{"kind":"opinion","confidence":0.75}',
    'kind 取值只能是 question / experience / fact / opinion 之一。',
    'confidence 是 0 到 1 之间的小数，表示你的把握程度。',
    '不要输出任何解释、不要用 Markdown 代码块。'
  ].join('\n');
}

async function classifyByAI(text, note) {
  const content = await postDeepSeek(
    [
      { role: 'system', content: '你是一个严格的中文内容分类器，只输出 JSON。' },
      { role: 'user', content: buildClassifyPrompt(text, note) }
    ],
    100,
    AI_TIMEOUT_MS
  );

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch (error) {
    throw new Error('返回的不是合法 JSON');
  }

  // 强制四选一：AI 若仍返回 undecided，按无效处理，交给重试
  if (AI_KINDS.indexOf(parsed.kind) === -1) {
    throw new Error('返回的类别不合法');
  }

  let confidence = Number(parsed.confidence);
  if (!isFinite(confidence)) {
    confidence = 0;
  }
  if (confidence < 0) {
    confidence = 0;
  }
  if (confidence > 1) {
    confidence = 1;
  }

  return { kind: parsed.kind, confidence: confidence };
}

// ----- 3. 创作建议（只给组织方向，不写正文）-----
function buildSuggestionPrompt(list) {
  const lines = list.map(function (fragment, index) {
    const kindName = KIND_NAMES[fragment.kind] || '未定';
    let line = (index + 1) + '.【' + kindName + '】原文：' + (fragment.text || '');
    if (fragment.note) {
      line += '；附注：' + fragment.note;
    }
    return line;
  });

  return [
    '下面是我围绕同一个主题收集的碎片，全部是我自己存下的原话。',
    '请给「怎么组织这些材料」的建议，必须严格遵守：',
    '1. 只能给组织方向，禁止写出任何可以直接粘贴进文章的正文句子；',
    '2. 禁止替我生成开头、论据或结论；',
    '3. 禁止评判我的观点对错；',
    '4. 恰好三条，每条一句话以内：',
    '   第一条：这几条碎片的共同指向是什么；',
    '   第二条：建议从哪个疑问或角度切入；',
    '   第三条：还缺什么（例如「缺一条支撑你观点的论据」）。',
    '',
    '碎片列表：',
    lines.join('\n'),
    '',
    '只返回 JSON，格式必须是：{"suggestions":["第一条","第二条","第三条"]}',
    '不要输出任何解释、不要用 Markdown 代码块。'
  ].join('\n');
}

async function requestWritingSuggestions(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('这一组没有碎片');
  }

  const payload = list.map(function (fragment) {
    return { kind: fragment.kind, text: fragment.text, note: fragment.note || '' };
  });

  const content = await postDeepSeek(
    [
      { role: 'system', content: '你是一个只给写作结构建议的中文助手，不写正文，只输出 JSON。' },
      { role: 'user', content: buildSuggestionPrompt(payload) }
    ],
    400,
    SUGGEST_TIMEOUT_MS
  );

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch (error) {
    throw new Error('返回的不是合法 JSON');
  }

  const suggestions = parsed.suggestions;
  if (!Array.isArray(suggestions) || suggestions.length !== 3) {
    throw new Error('返回的建议不是恰好三条');
  }

  const cleaned = suggestions.map(function (item) {
    return typeof item === 'string' ? item.trim() : '';
  });

  if (cleaned.some(function (item) { return !item; })) {
    throw new Error('返回的建议格式不正确');
  }

  return cleaned;
}

// ----- 4. 草稿自检（对抗式质疑，不动原文）-----
function buildDraftPrompt(draft, previousDraft) {
  const lines = [
    '下面是我写的草稿，请帮我检查。',
    '',
    '必须遵守：',
    '1. 不替我改写草稿，不生成任何可以直接粘贴进文章的句子；',
    '2. 不评判我观点的对错，只提醒表达方式和论证完整性；',
    '3. 偏激表达只提醒「表达方式可能引战」，绝不说「这个观点不对」；',
    '4. 每条都要具体针对草稿的实际内容，不要空泛；',
    '5. 某一类没有问题就给空数组。',
    '',
    '【要检查的三类问题】',
    '【⚠ 需要注意的表达】针对偏激、对立、人身攻击、贬损性的表达。语气是提醒「这样说可能引起争论、不易被认真对待，可以考虑换一种说法」，只提醒表达方式。',
    '【? 可能被追问的地方】针对论证漏洞（个例当普适、缺论据、跳步），用平和的追问语气。',
    '【✎ 文字问题】拼写错误、缺标点、没有分段、过长不换行，用轻提醒的语气。',
    ''
  ];

  if (previousDraft) {
    lines.push(
      '这是一次修改后的复查。请先对比「上一版草稿」和「这一版草稿」：',
      '1. 先在 improvements 里指出我这次改好了哪些地方（正反馈），每条以「你」开头，例如「你补上了支撑观点的论据」「你之前那句偏激的表达已经缓和」；只写真的改好的地方，没有就给空数组；',
      '2. 再按上面三类列出这一版仍然存在或新出现的问题（不要重复已经改好的问题）。',
      '',
      '上一版草稿：',
      previousDraft,
      ''
    );
  } else {
    lines.push('这是第一次检查，improvements 给空数组。', '');
  }

  lines.push(
    '这一版草稿：',
    draft,
    '',
    '只返回 JSON，格式必须严格是：',
    '{"improvements":["..."],"warnings":["..."],"questions":["..."],"textIssues":["..."],"historyNotes":["..."]}',
    '字段对应关系：improvements = 改好了的地方；warnings = 【⚠ 需要注意的表达】；questions = 【? 可能被追问的地方】；textIssues = 【✎ 文字问题】。',
    'historyNotes = 草稿与作者旧作的关联（只有 system 里给了旧作列表时才填，按 system 里的要求写；没给旧作就给空数组 []）。',
    '每一类最多 5 条，每条一句话；没有内容的类别给空数组 []。',
    '不要输出任何解释、不要用 Markdown 代码块。'
  );

  return lines.join('\n');
}

function normalizeReviewList(value) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  return value
    .filter(function (item) { return typeof item === 'string'; })
    .map(function (item) { return item.trim(); })
    .filter(function (item) { return item; })
    .slice(0, 5);
}

async function requestDraftFeedback(draft, previousDraft, history) {
  let systemPrompt = '你是一个只做提醒式审稿的中文助手，不改写原文，只输出 JSON。';

  // 读过作者旧作时，把「标题 + 摘要」附在 system 里，让它能看出呼应或转变
  const historyBlock = buildHistoryPromptBlock(history);

  if (historyBlock) {
    systemPrompt += historyBlock;
  }

  // 临时诊断日志：打印最终 system 提示词，确认旧作的标题+摘要确实拼进去了
  // （提示词里只有标题和摘要，不含任何密钥）
  console.log('[notenest] 最终 system 提示词：\n' + systemPrompt);

  const content = await postDeepSeek(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildDraftPrompt(draft, previousDraft || '') }
    ],
    900,
    DRAFT_TIMEOUT_MS
  );

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch (error) {
    throw new Error('返回的不是合法 JSON');
  }

  // 兼容旧字段名：expression → warnings，writing → textIssues
  const warningsValue = parsed.warnings !== undefined ? parsed.warnings : parsed.expression;
  const textIssuesValue = parsed.textIssues !== undefined ? parsed.textIssues : parsed.writing;

  const result = {
    improvements: normalizeReviewList(parsed.improvements),
    warnings: normalizeReviewList(warningsValue),
    questions: normalizeReviewList(parsed.questions),
    textIssues: normalizeReviewList(textIssuesValue),
    // 与旧作的关联：读不到历史时 AI 会给空数组，这里兜底成 []
    historyNotes: (normalizeReviewList(parsed.historyNotes) || []).slice(0, 2)
  };

  const keys = ['improvements', 'warnings', 'questions', 'textIssues'];
  const hasBadType = keys.some(function (key) { return result[key] === null; });

  if (hasBadType) {
    throw new Error('返回的分类格式不正确');
  }

  return result;
}

// ----- 5. 草稿自检的对话：我回应一条质疑，AI 接着跟我聊 -----
// 所有严格约束都写在这里：只提问 / 追问 / 指盲点，不给成稿，不判对错
const CHAT_SYSTEM_PROMPT = [
  '你是一个较真但善意的读者，正在和我聊我刚写的一篇草稿。',
  '',
  '你只能做三件事：提问、追问、指出我没想到的盲点。',
  '',
  '绝对禁止：',
  '1. 替我写出任何可以直接粘贴进草稿的句子或段落（哪怕一句也不行）；',
  '2. 给出「你应该这样写：……」这类成稿、模板句、示范句；',
  '3. 评判我观点的对错。只针对表达方式（是否偏激、是否容易引战、是否贬损）和论证完整性（个例当普适、缺论据、跳步），不针对立场。',
  '',
  '回应我的方式：',
  '1. 我为自己辩解、给理由时：如果我的回应站得住，先明确认可这一点（说清认可的是哪一点），再指出还有没有别的角度值得看一眼；',
  '2. 如果我的回应没说清或站不住，换个角度再追问一次，语气平和，不要重复上一轮的原话；',
  '3. 我问「这条我该怎么想」「怎么改」时，不给答案，用反问把问题抛回给我，例如「你觉得补哪一条证据能堵住这个质疑？」；',
  '4. 每次回复 2 到 4 句，口语、平和；不列清单、不用 Markdown 标题、不写长篇。',
  '',
  '直接用自然语言说话，不要输出 JSON，不要用 Markdown 格式。'
].join('\n');

// 连续两条同一角色的消息合并成一条，避免接口收到自己跟自己连说的历史
function appendToMessages(messages, role, content) {
  const last = messages[messages.length - 1];

  if (last && last.role === role) {
    last.content += '\n\n' + content;
  } else {
    messages.push({ role: role, content: content });
  }
}

// 发起一轮对话：草稿 + 之前的对话历史 + 我这次说的话，一起发给 AI
async function requestDraftChat(draft, history, userMessage) {
  const messages = [
    { role: 'system', content: CHAT_SYSTEM_PROMPT },
    { role: 'user', content: '这一版草稿：\n\n' + draft }
  ];

  // 历史里的每一条都带上，让 AI 记得上一轮说了什么、我回应了什么
  history.forEach(function (message) {
    // 出错提示不是对话内容，不发给 AI
    if (message.status === 'error') {
      return;
    }

    const role = message.role === 'user' ? 'user' : 'assistant';
    appendToMessages(messages, role, message.text);
  });

  appendToMessages(messages, 'user', userMessage);
  appendToMessages(messages, 'user', '直接回复我这句话，用自然语言，不要输出 JSON。');

  // 对话轮次用纯文本：不要求 JSON，也不做 JSON.parse
  const content = await postDeepSeek(messages, 600, CHAT_TIMEOUT_MS, true);

  const reply = (content || '').trim();

  if (!reply) {
    throw new Error('AI 没有返回内容');
  }

  return reply;
}

// ============================================================
// 页面元素
// ============================================================
const listEl = document.getElementById('list');
const countEl = document.getElementById('count');
const clearButton = document.getElementById('clearButton');

const fragmentsView = document.getElementById('fragmentsView');
const quickInput = document.getElementById('quickInput');
const quickSave = document.getElementById('quickSave');
const saveStatus = document.getElementById('saveStatus');

const settingsButton = document.getElementById('settingsButton');
const settingsPanel = document.getElementById('settingsPanel');
const settingsStatus = document.getElementById('settingsStatus');

const importButton = document.getElementById('importButton');
const importInput = document.getElementById('importInput');
const toastEl = document.getElementById('toast');

const skeletonOverlay = document.getElementById('skeletonOverlay');
const skeletonTitle = document.getElementById('skeletonTitle');
const skeletonBody = document.getElementById('skeletonBody');
const skeletonClose = document.getElementById('skeletonClose');

const tabFragments = document.getElementById('tabFragments');
const tabReview = document.getElementById('tabReview');
const reviewView = document.getElementById('reviewView');
const reviewHistoryNote = document.getElementById('reviewHistoryNote');
const panelFooter = document.getElementById('panelFooter');
const draftInput = document.getElementById('draftInput');
const referenceArea = document.getElementById('referenceArea');
const referenceBody = document.getElementById('referenceBody');
const referenceToggle = document.getElementById('referenceToggle');
const referenceAdvice = document.getElementById('referenceAdvice');
const referenceFragments = document.getElementById('referenceFragments');
const draftReviewButton = document.getElementById('draftReviewButton');
const draftRestoreTip = document.getElementById('draftRestoreTip');
const draftClearButton = document.getElementById('draftClearButton');
const chatArea = document.getElementById('chatArea');
const chatLog = document.getElementById('chatLog');
const chatInput = document.getElementById('chatInput');
const chatSend = document.getElementById('chatSend');

const zhihuStatus = document.getElementById('zhihuStatus');
const recommendButton = document.getElementById('recommendButton');
const recommendStatus = document.getElementById('recommendStatus');
const recommendResults = document.getElementById('recommendResults');
const recommendCopyTip = document.getElementById('recommendCopyTip');

// 剪贴板失败时的手动复制浮层
const copyFallback = document.getElementById('copyFallback');
const copyFallbackText = document.getElementById('copyFallbackText');
const copyFallbackOpen = document.getElementById('copyFallbackOpen');
const copyFallbackClose = document.getElementById('copyFallbackClose');

// 逛知乎页
const tabZhihu = document.getElementById('tabZhihu');
const zhihuView = document.getElementById('zhihuView');
const zhihuSearchInput = document.getElementById('zhihuSearchInput');
const zhihuSearchButton = document.getElementById('zhihuSearchButton');
const zhihuFeedStatus = document.getElementById('zhihuFeedStatus');
const zhihuHotList = document.getElementById('zhihuHotList');
const zhihuFeedTitle = document.getElementById('zhihuFeedTitle');
const zhihuMarketList = document.getElementById('zhihuMarketList');
const zhihuMarketNote = document.getElementById('zhihuMarketNote');
const zhihuMarketDemoNote = document.getElementById('zhihuMarketDemoNote');
const zhihuBackButton = document.getElementById('zhihuBackButton');
const zhihuReaderBack = document.getElementById('zhihuReaderBack');
const zhihuReader = document.getElementById('zhihuReader');
const zhihuReaderTitle = document.getElementById('zhihuReaderTitle');
const zhihuReaderMeta = document.getElementById('zhihuReaderMeta');
const zhihuReaderBody = document.getElementById('zhihuReaderBody');
const zhihuReaderLink = document.getElementById('zhihuReaderLink');

// 划选浮层
const selectPopover = document.getElementById('selectPopover');
const selectPopoverActions = document.getElementById('selectPopoverActions');
const selectPopoverNote = document.getElementById('selectPopoverNote');
const selectNoteInput = document.getElementById('selectNoteInput');
const selectSaveButton = document.getElementById('selectSaveButton');
const selectNoteButton = document.getElementById('selectNoteButton');
const selectNoteSave = document.getElementById('selectNoteSave');

// 知乎上也在聊：现在按格子触发，不再有全局按钮和容器

// ============================================================
// 状态
// ============================================================
let fragments = loadFragments();

// 每个主题组的 AI 建议状态，key 由组内碎片 id 拼成
// 值：{ status: 'loading' | 'done' | 'error', items: [], message: '' }
const adviceState = {};

// 最近一次渲染的碎片数组，AI 建议回来时用它重新渲染
let lastFragments = [];
// 刚存入的碎片 id：只在这次渲染里给它加「落进抽屉」的动效
let newFragmentId = null;

// 草稿自检是否正在请求中（避免重复点击）
let draftReviewLoading = false;

// 这是不是一次「修改后的复查」（决定提示词里带不带上一版草稿）
let lastReviewedDraft = '';

// 草稿自检的对话记录：{ role: 'user' | 'ai', text, result?, status? }
// result 存在时表示这条 AI 消息是结构化质疑，渲染成三类清单
let chatMessages = [];

// 对话是否正在等 AI 回复
let chatThinking = false;

// ============================================================
// 小工具
// ============================================================
function formatDate(timestamp) {
  const date = new Date(timestamp);
  return date.getMonth() + 1 + '/' + date.getDate();
}

function countKind(list, kind) {
  return list.filter(function (fragment) {
    return fragment.kind === kind;
  }).length;
}

function countDistinctKinds(list) {
  return ['question', 'experience', 'fact', 'opinion'].filter(function (kind) {
    return countKind(list, kind) > 0;
  }).length;
}

function getGroupKey(group) {
  return group.fragments.map(function (fragment) {
    return fragment.id;
  }).sort().join(',');
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 保存 + 重新渲染（keepScroll=true 时保持列表滚动位置）
function commit(keepScroll) {  const top = listEl.scrollTop;
  saveFragments(fragments);
  render(fragments);
  if (keepScroll) {
    listEl.scrollTop = top;
  }
}

function setSaveStatus(text, type) {
  saveStatus.textContent = text || '';
  saveStatus.className = 'compose-status' + (type ? ' is-' + type : '');
}

// 轻提示：几秒后自动消失，不打断操作（插件同步导入后用）
let toastTimer = null;

function showToast(text, duration) {
  toastEl.textContent = text;
  toastEl.hidden = false;

  if (toastTimer) {
    clearTimeout(toastTimer);
  }

  toastTimer = setTimeout(function () {
    toastEl.hidden = true;
    toastTimer = null;
  }, typeof duration === 'number' ? duration : 3200);
}

// ============================================================
// 看山提示：把原来 11px 的小灰字换成「秋装立绘 + 漫画气泡」
// ============================================================
// 为什么这么做：提示是产品在跟用户说话，说话就该有个说话的人。
// figure 用哪张图、看山站在左还是右、气泡要不要指向某个按钮，都由参数决定。
const KANSHAN_FIGURE_GUIDE = 'assets/kanshan-guide.png';
const KANSHAN_FIGURE_READING = 'assets/kanshan-reading.png';

// options:
//   text      气泡里的话（可含 <strong>）
//   figure    'guide'（手持羽毛笔站立）| 'reading'（捧书而坐）
//   mirror    true = 用镜像版本，让看山朝另一侧
//   motion    'breathe' | 'sway' | 'tiptoe' | 'float' | 'peek' | 'lean'
//   tint      'clay' | 'moss' | 'mist' | 'wheat' | 'plum'（衣着色相，可选）
//   flip      true = 看山在右，气泡在左
//   large     true = 大号，用于空态迎接
//   className 额外的类名
// 立绘：两套真实秋装，不伪造配色
//   guide   站姿：金丝眼镜 + 红领结 + 米色马甲 + 手举羽毛笔
//   reading 坐姿：红围巾 + 米色针织衫 + 捧着书
// 差异靠「换衣服 + 换朝向 + 换动作」组合，而不是调色
// 立绘：两套真实秋装 × 全身/半身 × 正/镜像，共 8 种取景。
// 不伪造配色，靠「换衣服 + 换取景 + 换朝向」做出差异。
// 官方素材里只有两套穿衣服的立绘：
//   guide   站姿：金丝圆框眼镜 + 红领结 + 米色马甲 + 手举羽毛笔 + 一摞书和墨水瓶
//   reading 坐姿：红围巾 + 米色针织衫 + 捧着书 + 一摞书
// 衣着差异就靠这两套交替；动作差异靠六套不同的身体+头部动画。
const KANSHAN_FILES = {
  // 站姿 + 红领结 + 米色马甲 + 手举羽毛笔（官方原版）
  guide:   { base: 'assets/kanshan-guide.png',   mirror: 'assets/kanshan-guide-r.png' },
  // 坐姿 + 红围巾 + 米色针织衫 + 捧着书（官方原版）
  reading: { base: 'assets/kanshan-reading.png', mirror: 'assets/kanshan-reading-r.png' },
  // 站姿 + 驼色呢大衣 + 墨绿针织围巾 + 皮邮差包，抬爪指路
  coat:    { base: 'assets/kanshan-coat.png',    mirror: 'assets/kanshan-coat-r.png' },
  // 站姿 + 芥末黄贝雷帽 + 酒红灯芯绒外套 + 奶油色麻花毛衣，一手抱书
  beret:   { base: 'assets/kanshan-beret.png',   mirror: 'assets/kanshan-beret-r.png' }
};

function pickFigureFile(figure, options) {
  const opts = options || {};
  if (opts.file) return opts.file;
  const set = KANSHAN_FILES[figure] || KANSHAN_FILES.guide;
  return opts.mirror ? (set.mirror || set.base) : set.base;
}

function createKanshanFigure(options) {
  const opts = options || {};
  const figure = KANSHAN_FILES[opts.figure] ? opts.figure : 'guide';
  const file = pickFigureFile(figure, opts);

  const wrap = document.createElement('div');
  wrap.className = 'ks-fig ks-fig--' + figure +
    (opts.crop === 'bust' ? ' ks-fig--bust' : '') +
    (opts.motion ? ' ks-fig--' + opts.motion : ' ks-fig--breathe');

  const body = document.createElement('img');
  body.className = 'ks-fig-body';
  body.src = file;
  body.alt = '';
  body.loading = 'lazy';
  body.decoding = 'async';
  wrap.appendChild(body);

  // 头部层：与底图同源，靠 clip-path 只留上半段，独立做点头/歪头
  const head = document.createElement('img');
  head.className = 'ks-fig-head';
  head.src = file;
  head.alt = '';
  head.setAttribute('aria-hidden', 'true');
  head.loading = 'lazy';
  head.decoding = 'async';
  wrap.appendChild(head);

  // 手臂层：只对「明显举手」的两套加，做小幅摆动，像手在动
  // 镜像会让举手换边，这里跟着翻
  let armSide = opts.armSide || null;
  if (!armSide) {
    if (figure === 'guide') {
      armSide = opts.mirror ? 'left' : 'right';
    } else if (figure === 'coat') {
      armSide = opts.mirror ? 'right' : 'left';
    }
  }

  if (armSide) {
    wrap.classList.add('ks-fig--arm-' + armSide);

    const arm = document.createElement('img');
    arm.className = 'ks-fig-arm';
    arm.src = file;
    arm.alt = '';
    arm.setAttribute('aria-hidden', 'true');
    arm.loading = 'lazy';
    arm.decoding = 'async';
    wrap.appendChild(arm);
  }


  return wrap;
}

function createKanshanCoach(options) {
  const opts = options || {};

  const wrap = document.createElement('div');
  wrap.className = 'ks-coach' +
    (opts.flip ? ' ks-coach--flip' : '') +
    (opts.large ? ' ks-coach--large' : '') +
    (opts.className ? ' ' + opts.className : '');

  const fig = createKanshanFigure(opts);
  fig.classList.add('ks-coach-figure');

  const bubble = document.createElement('div');
  bubble.className = 'ks-coach-bubble';

  const p = document.createElement('p');
  p.innerHTML = opts.text || '';
  bubble.appendChild(p);

  if (opts.flip) {
    wrap.appendChild(bubble);
    wrap.appendChild(fig);
  } else {
    wrap.appendChild(fig);
    wrap.appendChild(bubble);
  }

  return wrap;
}

// 把某个容器的内容换成一条看山提示；容器不存在就跳过
function renderKanshanHint(container, options) {
  if (!container) {
    return null;
  }
  container.innerHTML = '';
  const coach = createKanshanCoach(options);
  container.appendChild(coach);
  container.hidden = false;
  return coach;
}

function describeSource(fragment) {
  const label = fragment.source === 'zhihu-reader'
    ? '逛知乎'
    : (fragment.source === 'zhihu-inspire'
      ? '知乎上也在聊'
      : (fragment.source === 'zhihu-market'
        ? '灵感集市'
        : (fragment.source === 'paste' ? '贴入拆分' : '手动录入')));
  return label + ' · ' + formatDate(fragment.createdAt);
}

// ============================================================
// 录入
// ============================================================
// 存入一条碎片：先按本地规则给个类别，填了 key 再让 AI 校正
// extra 用来带上额外字段（逛知乎采集时会带 title / url），原样并入碎片
function addFragment(text, note, source, fixedKind, extra) {
  const cleanText = (text || '').trim();
  if (!cleanText) {
    return null;
  }

  const ruleResult = classifyByRules(cleanText, note);

  const fragment = {
    id: newId(),
    text: cleanText,
    note: (note || '').trim(),
    kind: fixedKind || ruleResult.kind,
    confidence: fixedKind ? 1 : ruleResult.confidence,
    source: source,
    createdAt: Date.now()
  };

  if (extra && typeof extra === 'object') {
    Object.keys(extra).forEach(function (key) {
      fragment[key] = extra[key];
    });
  }

  fragments.unshift(fragment);
  // 记下刚存入的碎片，渲染时让它的纸条「落进」抽屉
  newFragmentId = fragment.id;
  commit();

  // 本地规则先给结果；AI 可用时再异步校正一次（能力由服务端提供）
  if (!fixedKind && useBackendAI()) {
    classifyWithRetry(fragment.text, fragment.note)
      .then(function (result) {
        const target = fragments.filter(function (item) {
          return item.id === fragment.id;
        })[0];

        // 用户已经手动定过类，就不再被 AI 覆盖
        if (target && !target.kindFixed && target.kind !== result.kind) {
          target.kind = result.kind;
          target.confidence = result.confidence;
          commit(true);
        }
      })
      .catch(function () {
        // AI 失败就保留本地规则的结果，不打扰用户
      });
  }

  return fragment;
}

// ============================================================
// 分类兜底
// ============================================================
// AI 分类是异步的，失败时原来只 catch 掉、什么都不做，
// 碎片就永久停在「待归档」，用户没有任何办法补救。
// 这里加三层兜底：失败重试一次、启动时补分类、点击类别手动改。

// 带一次重试的分类：第一次失败后隔 900ms 再来一次
function classifyWithRetry(text, note, attempt) {
  const round = attempt || 1;

  return classifyByAI(text, note).catch(function (error) {
    // 一共试 3 次（首次 + 2 次重试），间隔递增
    if (round >= 3) {
      throw error;
    }
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        classifyWithRetry(text, note, round + 1).then(resolve).catch(reject);
      }, round * 1200);
    });
  });
}

// 把一条碎片改成某个类别，并落盘、重绘
function setFragmentKind(id, kind) {
  if (!KIND_LABELS[kind]) {
    return;
  }

  fragments = fragments.map(function (fragment) {
    if (fragment.id !== id) {
      return fragment;
    }
    return Object.assign({}, fragment, { kind: kind, confidence: 1, kindFixed: true });
  });

  commit(true);
  showToast('已改到「' + KIND_NAMES[kind] + '」');
}

// 启动时把还停在「未定」的碎片补一次分类（最多 3 条，避免烧额度）
let repairing = false;

async function repairUndecided(force) {
  if (repairing) {
    return;
  }

  const pending = fragments.filter(function (fragment) {
    return !fragment.kindFixed && (!fragment.kind || fragment.kind === 'undecided');
  }).slice(0, force ? 12 : 3);

  if (pending.length === 0) {
    return;
  }

  repairing = true;

  for (let i = 0; i < pending.length; i += 1) {
    const item = pending[i];

    // 先用本地规则兜一次：新版规则已经不会再返回 undecided，
    // 所以这一步就能把老碎片救回来，不必等 AI。
    const local = classifyByRules(item.text, item.note || '');
    if (local.kind && local.kind !== 'undecided') {
      const alive = fragments.filter(function (fragment) {
        return fragment.id === item.id;
      })[0];

      if (alive && !alive.kindFixed) {
        alive.kind = local.kind;
        alive.confidence = local.confidence;
        commit(true);
      }
      continue;
    }

    // 本地也没辙时才问 AI
    try {
      const result = await classifyWithRetry(item.text, item.note || '');

      if (result.kind === 'undecided') {
        continue;
      }

      const alive = fragments.filter(function (fragment) {
        return fragment.id === item.id;
      })[0];

      if (alive && !alive.kindFixed) {
        alive.kind = result.kind;
        alive.confidence = result.confidence;
        commit(true);
      }
    } catch (error) {
      // AI 失败也没关系，本地那一步已经兜住了
    }
  }

  repairing = false;
}

// 点类别标签：弹一个小选单，手动指定这条碎片属于哪一格
function openKindPicker(anchorEl, fragment) {
  const existing = document.getElementById('kindPicker');
  if (existing) {
    existing.remove();
    return;
  }

  const menu = document.createElement('div');
  menu.id = 'kindPicker';
  menu.className = 'kind-picker';

  DRAWER_KINDS.forEach(function (def) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'kind-picker-item';
    item.textContent = KIND_LABELS[def.kind] + ' ' + def.name;
    if (fragment.kind === def.kind) {
      item.classList.add('is-current');
    }
    item.addEventListener('click', function (event) {
      event.stopPropagation();
      setFragmentKind(fragment.id, def.kind);
      menu.remove();
    });
    menu.appendChild(item);
  });

  document.body.appendChild(menu);

  const rect = anchorEl.getBoundingClientRect();
  const top = rect.bottom + window.scrollY + 6;
  let left = rect.left + window.scrollX;
  const maxLeft = window.innerWidth + window.scrollX - menu.offsetWidth - 12;
  if (left > maxLeft) {
    left = Math.max(12, maxLeft);
  }
  menu.style.top = top + 'px';
  menu.style.left = left + 'px';

  setTimeout(function () {
    document.addEventListener('click', function close() {
      menu.remove();
      document.removeEventListener('click', close);
    }, { once: true });
  }, 0);
}

function saveQuickInput() {
  const text = quickInput.value.trim();

  if (!text) {
    showToast('先写点什么，再存入暗格');
    quickInput.focus();
    return;
  }

  addFragment(text, '', 'input');

  quickInput.value = '';
  setSaveStatus('已存入一条', 'ok');
  quickInput.focus();
}

// ============================================================
// 列表渲染
// ============================================================
function deleteFragment(id) {
  // 先记墓碑，再删。插件下次推同样的 id 过来时会被跳过
  markDeleted(id);

  fragments = fragments.filter(function (fragment) {
    return fragment.id !== id;
  });
  commit(true);
}

function createStat(icon, count) {
  const statEl = document.createElement('span');
  statEl.className = 'topic-stat' + (count === 0 ? ' is-zero' : '');
  statEl.textContent = icon + count;
  return statEl;
}

// 「偏」状态下的缺口提示文字（判定规则与插件一致）
function buildMissingHint(questionCount, experienceCount, opinionCount) {
  const missingQuestion = questionCount === 0;
  const missingExperience = experienceCount === 0;
  const missingOpinion = opinionCount === 0;

  if (missingQuestion && missingExperience && missingOpinion) {
    return '还缺疑问、经历和观点';
  }
  if (missingExperience && missingOpinion) {
    return '还缺经历和观点';
  }
  if (missingQuestion && missingExperience) {
    return '还缺疑问和经历';
  }
  if (missingQuestion && missingOpinion) {
    return '还缺疑问和观点';
  }
  if (missingQuestion) {
    return '还缺一个切入的疑问';
  }
  if (missingExperience) {
    return '还缺经历或事实';
  }
  if (missingOpinion) {
    return '还缺你自己的判断';
  }

  return '';
}

function createTopicHead(group, index) {
  const headerEl = document.createElement('div');
  headerEl.className = 'topic-header';

  const headEl = document.createElement('div');
  headEl.className = 'topic-head';

  const nameEl = document.createElement('span');
  nameEl.className = 'topic-name';
  nameEl.textContent = group.topic;
  nameEl.title = group.topic;

  const questionCount = countKind(group.fragments, 'question');
  const factCount = countKind(group.fragments, 'fact');
  // 经历 + 事实合成一个桶（与插件一致）
  const experienceCount = group.fragments.filter(function (fragment) {
    return fragment.kind === 'experience' || fragment.kind === 'fact';
  }).length;
  const opinionCount = countKind(group.fragments, 'opinion');

  const statsEl = document.createElement('span');
  statsEl.className = 'topic-stats';
  statsEl.appendChild(createStat('问', questionCount));
  statsEl.appendChild(createStat('历', countKind(group.fragments, 'experience')));
  statsEl.appendChild(createStat('事', factCount));
  statsEl.appendChild(createStat('观', opinionCount));

  // 齐 / 偏 / 少 —— 判定规则保持不变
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

  if (statusClass === 'status-partial') {
    const hintEl = document.createElement('div');
    hintEl.className = 'topic-hint';
    hintEl.textContent = buildMissingHint(questionCount, experienceCount, opinionCount);
    headerEl.appendChild(hintEl);
  }

  // 攒齐提示：1 类不提示；2-3 类提示「差不多可以动笔」；4 类提示「凑齐完整回答的料」
  const distinctCount = countDistinctKinds(group.fragments);

  if (distinctCount >= 2) {
    const readyEl = document.createElement('div');
    readyEl.className = 'topic-ready';

    const readyText = document.createElement('span');
    readyText.className = 'topic-ready-text';
    readyText.textContent = distinctCount >= 4
      ? '✦ 围绕「' + group.topic + '」你凑齐了一篇完整回答的料'
      : '✦ 围绕「' + group.topic + '」你差不多可以动笔了';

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

    readyEl.appendChild(readyText);
    readyEl.appendChild(actionsEl);
    headerEl.appendChild(readyEl);
  }

  // 只在第一个盒子上站一只看山：多只重复反而吵
  if (!index) {
    const coachRow = document.createElement('div');
    coachRow.className = 'topic-coach-row ks-coach-point ks-coach-point--right';

    coachRow.appendChild(createKanshanCoach({
      text: '想理理思路，点<strong>「给点创作建议」</strong>，我陪你聊；<br />料够了就直接点<strong>「去创作」</strong>开写',
      figure: 'coat',
      motion: 'tiptoe'
    }));

    // 从看山脚边牵一条虚线，指向下面的两个按钮
    var arrowWrap = document.createElement('div');
    arrowWrap.className = 'ks-coach-arrow';
    arrowWrap.innerHTML =
      '<svg viewBox="0 0 34 20" aria-hidden="true">' +
      '<path d="M2 1c3 8 12 13 22 15" />' +
      '<polygon points="30,18 22,15.5 26,11" />' +
      '</svg>';
    coachRow.appendChild(arrowWrap);

    headerEl.appendChild(coachRow);
  }

  const adviceRow = document.createElement('div');
  adviceRow.className = 'topic-advice-row';

  const adviceButton = document.createElement('button');
  adviceButton.type = 'button';
  adviceButton.className = 'topic-advice-button ks-target-pulse';
  adviceButton.textContent = '给点创作建议';
  adviceButton.addEventListener('click', function () {
    // 点建议就进对话：便利贴让位，左栏不动
    if (typeof window.enterDeskMode === 'function') {
      window.enterDeskMode();
    }
    requestDeskAdvice(group);
  });
  adviceRow.appendChild(adviceButton);

  // 「去创作」始终在这一页可见：攒了料就该随时能开写，
  // 不该逼用户先点一遍「给点创作建议」。
  const goCreateButton = document.createElement('button');
  goCreateButton.type = 'button';
  goCreateButton.className = 'topic-go-create';
  goCreateButton.textContent = '去创作 →';
  goCreateButton.title = '带着这一盒素材去写';
  goCreateButton.addEventListener('click', function () {
    startWriting(group);
  });
  adviceRow.appendChild(goCreateButton);

  headerEl.appendChild(adviceRow);

  return headerEl;
}

// ===== 灵感暗格：一个木柜，柜内四格 =====
const DRAWER_KINDS = [
  { kind: 'question', name: '问题' },
  { kind: 'experience', name: '经历' },
  { kind: 'fact', name: '事实' },
  { kind: 'opinion', name: '观点' }
];

// 每格「找找相关内容」的状态：key = 主题|类别
// 每个盒子（主题组）一个「找找相关内容」：key = 主题
const topicInspireState = {};

// 柜子里的一格：顶部小铭牌 + 下面堆纸条
function createCell(def, items, wide, group) {
  const cellEl = document.createElement('section');
  cellEl.className = 'cabinet-cell cell-' + def.kind + (wide ? ' cell-wide' : '');

  // 顶部小铭牌：类别名 + 数量
  const headEl = document.createElement('div');
  headEl.className = 'cell-head';

  const plateEl = document.createElement('span');
  plateEl.className = 'cell-plate';

  const nameEl = document.createElement('span');
  nameEl.className = 'cell-plate-name';
  nameEl.textContent = def.name;
  plateEl.appendChild(nameEl);

  const plateCountEl = document.createElement('span');
  plateCountEl.className = 'cell-plate-count';
  plateCountEl.textContent = items.length;
  plateEl.appendChild(plateCountEl);

  headEl.appendChild(plateEl);
  cellEl.appendChild(headEl);

  // 铭牌下的细小黄铜拉手（只做点缀，越小越精致）
  const pullEl = document.createElement('span');
  pullEl.className = 'cell-pull';
  pullEl.setAttribute('aria-hidden', 'true');
  cellEl.appendChild(pullEl);

  // 格子里的纸条
  const notesEl = document.createElement('div');
  notesEl.className = 'cell-notes';

  if (items.length === 0) {
    const emptyEl = document.createElement('p');
    emptyEl.className = 'cell-empty';
    emptyEl.textContent = '空着';
    notesEl.appendChild(emptyEl);
  } else {
    items.forEach(function (fragment, index) {
      notesEl.appendChild(createCard(fragment, index));
    });
  }

  cellEl.appendChild(notesEl);

  // 每格底部：打开这一格的完整书页
  if (group && !wide) {
    const openEl = document.createElement('button');
    openEl.type = 'button';
    openEl.className = 'cell-open-button';
    openEl.textContent = '打开你的' + def.name + '格';
    openEl.addEventListener('click', function () {
      openCellModal(def, items);
    });
    cellEl.appendChild(openEl);
  }

  return cellEl;
}

// 打开某一格的旧书页弹层
function openCellModal(def, items) {
  const modal = document.getElementById('cellModal');
  const titleEl = document.getElementById('cellModalTitle');
  const listEl = document.getElementById('cellModalList');

  if (!modal || !titleEl || !listEl) {
    return;
  }

  titleEl.textContent = def.name + '格';
  listEl.innerHTML = '';

  if (items.length === 0) {
    const emptyEl = document.createElement('p');
    emptyEl.className = 'cell-modal-empty';
    emptyEl.textContent = '这一格还空着，先往里丢几条素材吧。';
    listEl.appendChild(emptyEl);
  } else {
    items.forEach(function (fragment) {
      const noteEl = document.createElement('article');
      noteEl.className = 'cell-modal-note';

      const textEl = document.createElement('p');
      textEl.className = 'cell-modal-text';
      textEl.textContent = fragment.text;
      noteEl.appendChild(textEl);

      if (fragment.note) {
        const extraEl = document.createElement('p');
        extraEl.className = 'cell-modal-extra';
        extraEl.textContent = '✎ ' + fragment.note;
        noteEl.appendChild(extraEl);
      }

      const sourceEl = document.createElement('p');
      sourceEl.className = 'cell-modal-source';
      sourceEl.textContent = describeSource(fragment);
      noteEl.appendChild(sourceEl);

      listEl.appendChild(noteEl);
    });
  }

  modal.hidden = false;
  document.body.classList.add('is-modal-open');
}

function closeCellModal() {
  const modal = document.getElementById('cellModal');

  if (modal) {
    modal.hidden = true;
  }

  document.body.classList.remove('is-modal-open');
}

// 删除一个盒子：整个话题组（四类 + 待归档）全部碎片
function requestDeleteGroup(group) {
  if (group.fragments.length === 0) {
    showToast('这个盒子本来就是空的');
    return;
  }

  showConfirm('你确定要删除这个灵感小盒吗', function () {
    const ids = {};
    group.fragments.forEach(function (fragment) {
      ids[fragment.id] = true;
      // 整盒删除也要记墓碑，否则插件重推时会整盒复活
      markDeleted(fragment.id);
    });

    fragments = fragments.filter(function (fragment) {
      return !ids[fragment.id];
    });

    commit(true);
    showToast('已删除「' + group.topic + '」整个灵感小盒');
  });
}

// 通用确认框
let confirmAction = null;

function showConfirm(text, onOk) {
  const modal = document.getElementById('confirmModal');
  const textEl = document.getElementById('confirmText');

  if (!modal || !textEl) {
    return;
  }

  textEl.textContent = text;
  confirmAction = typeof onOk === 'function' ? onOk : null;
  modal.hidden = false;
  document.body.classList.add('is-modal-open');
}

function closeConfirm(accepted) {
  const modal = document.getElementById('confirmModal');
  const action = confirmAction;

  if (modal) {
    modal.hidden = true;
  }

  confirmAction = null;

  if (!document.getElementById('cellModal') || document.getElementById('cellModal').hidden) {
    document.body.classList.remove('is-modal-open');
  }

  if (accepted && action) {
    action();
  }
}

// 盒子下方的入口：一个大按钮 + 结果面板
function createTopicInspire(group, items) {
  const key = group.topic || '(未命名)';
  const state = topicInspireState[key];

  const wrapEl = document.createElement('div');
  wrapEl.className = 'topic-inspire';

  const rowEl = document.createElement('div');
  rowEl.className = 'topic-inspire-row';

  // 这一行前面站一只看山，指着「找一找」：素材不够时他负责带路。
  // 只在整页第一只出现 —— 每个盒子都站一只反而吵。
  if (!(state && state.open) && !document.querySelector('.ks-coach--seek')) {
    wrapEl.appendChild(createKanshanCoach({
      text: '这一盒还差点料？<strong>点右边「找一找」</strong>，我去知乎帮你捞几条',
      figure: 'beret',
      motion: 'peek',
      className: 'ks-coach--seek'
    }));
  }

  const btnEl = document.createElement('button');
  btnEl.type = 'button';
  btnEl.className = 'topic-inspire-button' + (state && state.open ? ' is-open' : '');
  btnEl.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6" /><path d="M16 16l4 4" /></svg>' +
    '<span>素材不够？点这里找一找</span>';
  btnEl.addEventListener('click', function () {
    toggleTopicInspire(group, items);
  });
  rowEl.appendChild(btnEl);

  // 盒子级的删除入口：整个话题组一起删
  const removeEl = document.createElement('button');
  removeEl.type = 'button';
  removeEl.className = 'topic-delete';
  removeEl.title = '删除这个灵感小盒';
  removeEl.setAttribute('aria-label', '删除「' + (group.topic || '未命名') + '」灵感小盒');
  removeEl.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v6M14 11v6"/></svg>';
  removeEl.addEventListener('click', function () {
    requestDeleteGroup(group);
  });
  rowEl.appendChild(removeEl);

  wrapEl.appendChild(rowEl);

  if (state && state.open) {
    wrapEl.appendChild(buildTopicInspirePanel(group, state));
  }

  return wrapEl;
}

// 盒子下方抽屉：标题 + 收起 + 结果（复用原来的四类卡片）
function buildTopicInspirePanel(group, state) {
  const panelEl = document.createElement('div');
  panelEl.className = 'topic-inspire-panel';

  const barEl = document.createElement('div');
  barEl.className = 'cell-inspire-bar';

  const titleEl = document.createElement('span');
  titleEl.className = 'cell-inspire-title';
  titleEl.textContent = '「' + (group.topic || '未命名') + '」的相关内容';
  barEl.appendChild(titleEl);

  const closeEl = document.createElement('button');
  closeEl.type = 'button';
  closeEl.className = 'cell-inspire-close';
  closeEl.textContent = '收起';
  closeEl.addEventListener('click', function () {
    state.open = false;
    render(lastFragments);
  });
  barEl.appendChild(closeEl);

  panelEl.appendChild(barEl);

  if (state.status === 'loading') {
    const loadingEl = document.createElement('p');
    loadingEl.className = 'cell-inspire-status';
    loadingEl.textContent = '正在找相关内容…';
    panelEl.appendChild(loadingEl);
  } else if (state.status === 'error') {
    const errorEl = document.createElement('p');
    errorEl.className = 'cell-inspire-status is-error';
    errorEl.textContent = state.error || '加载失败，稍后再试';
    panelEl.appendChild(errorEl);
  } else if (state.items && state.items.length > 0) {
    const bodyEl = document.createElement('div');
    bodyEl.className = 'cell-inspire-body';
    renderInspireGroups(state.items, bodyEl);
    panelEl.appendChild(bodyEl);
  }

  return panelEl;
}

// 点盒子按钮：展开/收起，或第一次发起搜索
function toggleTopicInspire(group, items) {
  if (items.length === 0) {
    showToast('这个盒子还没有碎片，先攒几条再找');
    return;
  }

  const key = group.topic || '(未命名)';
  const state = topicInspireState[key] || { open: false, status: 'idle', items: [], error: '' };

  // 已展开：再点一次收起，不重新请求
  if (state.open) {
    state.open = false;
    topicInspireState[key] = state;
    render(lastFragments);
    return;
  }

  state.open = true;
  topicInspireState[key] = state;

  // 已有结果或正在找：只展开，不重复请求
  if (state.status === 'done' || state.status === 'loading') {
    render(lastFragments);
    return;
  }

  state.status = 'loading';
  state.error = '';
  render(lastFragments);
  searchTopicInspiration(group, items, state);
}

// 复用现有流程：AI 提炼短语 → 知乎搜索 → AI 四类分类
async function searchTopicInspiration(group, items, state) {
  if (!getZhihuKey() && !useBackendZhihu()) {
    state.status = 'error';
    state.error = '请先在设置里填入知乎 Access Secret';
    render(lastFragments);
    return;
  }

  const list = items.slice(0, 10);

  let phrases;

  try {
    phrases = await extractInspirePhrases(list);
  } catch (error) {
    phrases = [longestFragmentLead(list)];
  }

  let answers;

  try {
    answers = await fetchInspireAnswers(phrases);
  } catch (error) {
    state.status = 'error';
    state.error = error && error.message === '加载失败' ? '加载失败，稍后再试' : error.message;
    render(lastFragments);
    return;
  }

  if (answers.length === 0) {
    state.status = 'error';
    state.error = '没搜到相关内容，换个关键词试试';
    render(lastFragments);
    return;
  }

  // 分类失败就都放进「另一个角度」，不打断
  let map = {};

  try {
    map = await classifyInspireAnswers(list, answers);
  } catch (error) {
    map = {};
  }

  answers.forEach(function (answer, index) {
    const item = map[index];
    answer.cat = item && item.cat ? item.cat : 'angle';
    answer.brief = item && item.brief ? item.brief : clipText(answer.contentText, 20);
  });

  state.status = 'done';
  state.items = answers;
  render(lastFragments);
}

function createCard(fragment, index) {
  const card = document.createElement('div');
  card.className = 'fragment-card paper-note tilt-' + ((index || 0) % 3);

  if (fragment.id === newFragmentId) {
    card.classList.add('is-new');
  }

  // 渲染时兜底：只要不是四类之一，就当场按句式算一个。
  // 这样无论碎片是怎么进来的（插件同步 / 旧版本遗留 / kindFixed），
  // 「待确认」这一格都不会再出现。
  const kind = KIND_LABELS[fragment.kind] && fragment.kind !== 'undecided'
    ? fragment.kind
    : guessKindByShape(fragment.text);

  const kindEl = document.createElement('button');
  kindEl.type = 'button';
  kindEl.className = 'fragment-kind fragment-kind-' + kind + ' is-clickable';
  kindEl.textContent = KIND_LABELS[kind];
  kindEl.title = '点这里可以改类别';
  kindEl.addEventListener('click', function (event) {
    event.stopPropagation();
    openKindPicker(kindEl, fragment);
  });

  const textEl = document.createElement('p');
  textEl.className = 'fragment-text';
  textEl.textContent = fragment.text;

  const sourceEl = document.createElement('div');
  sourceEl.className = 'fragment-source';
  sourceEl.textContent = describeSource(fragment);

  const deleteButton = document.createElement('button');
  deleteButton.type = 'button';
  deleteButton.className = 'fragment-delete';
  deleteButton.textContent = '×';
  deleteButton.title = '删除这条碎片';
  deleteButton.addEventListener('click', function (event) {
    event.stopPropagation();
    deleteFragment(fragment.id);
  });

  card.appendChild(kindEl);
  card.appendChild(textEl);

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

// ===== 骨架 =====
function createSkeletonItem(fragment, roleLabel) {
  const itemEl = document.createElement('div');
  itemEl.className = 'skeleton-item';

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
    noteEl.textContent = '✎ ' + fragment.note;
    itemEl.appendChild(noteEl);
  }

  return itemEl;
}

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
    if (item.fragment) {
      sectionEl.appendChild(createSkeletonItem(item.fragment, item.label));
    } else {
      sectionEl.appendChild(createSkeletonItem(item, ''));
    }
  });

  skeletonBody.appendChild(sectionEl);
}

function openSkeleton(group) {
  const skeleton = assembleSkeleton(group.fragments);

  skeletonTitle.textContent = '拼装骨架 · ' + group.topic;
  skeletonBody.innerHTML = '';

  addSkeletonSection('从这个疑问切入', skeleton.questions);
  addSkeletonSection('用这些作为论据', skeleton.evidence);
  addSkeletonSection('得出你的判断', skeleton.opinions);

  skeletonOverlay.classList.add('is-open');
}

function closeSkeleton() {
  skeletonOverlay.classList.remove('is-open');
}

// ===== AI 建议 =====
function createAdviceBox(advice, group) {
  const boxEl = document.createElement('div');
  boxEl.className = 'advice-box';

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
    const adviceList = document.createElement('ol');
    adviceList.className = 'advice-list';
    advice.items.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = item;
      adviceList.appendChild(itemEl);
    });
    boxEl.appendChild(adviceList);
  }

  const createButton = document.createElement('button');
  createButton.type = 'button';
  createButton.className = 'topic-create-button';
  createButton.textContent = '去创作';
  createButton.addEventListener('click', function () {
    startWriting(group);
  });
  boxEl.appendChild(createButton);

  return boxEl;
}

function requestAdvice(group) {
  const key = getGroupKey(group);

  if (!getApiKey() && !useBackendAI()) {
    adviceState[key] = { status: 'error', message: '请先在设置里填入 key' };
    render(lastFragments);
    return;
  }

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
}

// ===== 去创作 / 参考区 =====
function startWriting(group) {
  renderReference(group);
  switchView('review');
}

function renderReference(group) {
  const advice = adviceState[getGroupKey(group)];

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

  referenceFragments.innerHTML = '';

  const kindGroups = [
    { kind: 'question', title: '问题' },
    { kind: 'experience', title: '经历' },
    { kind: 'fact', title: '事实' },
    { kind: 'opinion', title: '观点' },
    { kind: 'undecided', title: '未定' }
  ];

  kindGroups.forEach(function (kindGroup) {
    const items = group.fragments.filter(function (fragment) {
      return fragment.kind === kindGroup.kind;
    });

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

      const textEl = document.createElement('p');
      textEl.className = 'reference-card-text';
      textEl.textContent = fragment.text;
      cardEl.appendChild(textEl);

      if (fragment.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'reference-card-note';
        noteEl.textContent = '✎ ' + fragment.note;
        cardEl.appendChild(noteEl);
      }

      // 来源那行：轻描淡写，不跟正文抢
      const sourceEl = document.createElement('div');
      sourceEl.className = 'reference-card-source';
      sourceEl.textContent = describeSource(fragment);
      cardEl.appendChild(sourceEl);

      groupEl.appendChild(cardEl);
    });

    referenceFragments.appendChild(groupEl);
  });

  referenceArea.hidden = false;
  referenceBody.hidden = false;
  referenceToggle.textContent = '▾ 收起参考区';
}

// ===== 主列表 =====
// 渲染前把所有未分类的碎片按句式就地归位。
// 只要走进渲染，就一定没有 undecided —— 不再依赖异步修复流程。
function normalizeUndecidedKinds(list) {
  if (!Array.isArray(list)) {
    return false;
  }

  let changed = false;

  list.forEach(function (fragment) {
    if (!fragment) return;
    if (fragment.kind && fragment.kind !== 'undecided' && KIND_LABELS[fragment.kind]) {
      return;
    }
    const guessed = guessKindByShape(fragment.text);
    if (guessed && guessed !== fragment.kind) {
      fragment.kind = guessed;
      if (!fragment.confidence) fragment.confidence = 0.2;
      changed = true;
    }
  });

  return changed;
}

function render(list) {
  // 关键一步：先归位，再画。画出来的东西里不可能有「待确认」。
  if (normalizeUndecidedKinds(list)) {
    try { saveFragments(list); } catch (error) { /* 忽略 */ }
  }

  lastFragments = list;

  listEl.innerHTML = '';
  countEl.textContent = '共 ' + list.length + ' 条';

  if (list.length === 0) {
    const tip = document.createElement('p');
    tip.className = 'empty-tip';
    tip.textContent = '还没有存过碎片。在右上角的便利贴上写点什么，存入暗格。';
    listEl.appendChild(tip);
    return;
  }

  const groups = groupByTopic(list);
  applyCachedTopicNames(groups);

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

  groups.forEach(function (group) {
    const groupEl = document.createElement('section');
    groupEl.className = 'topic-group';

    groupEl.appendChild(createTopicHead(group, groups.indexOf(group)));

    // 一个柜子：柜体里 2×2 四格，格与格之间是细木隔板
    const cabinetEl = document.createElement('div');
    cabinetEl.className = 'cabinet';

    const gridEl = document.createElement('div');
    gridEl.className = 'cabinet-grid';

    DRAWER_KINDS.forEach(function (def) {
      const items = group.fragments.filter(function (fragment) {
        return (KIND_LABELS[fragment.kind] ? fragment.kind : 'undecided') === def.kind;
      });
      gridEl.appendChild(createCell(def, items, false, group));
    });

    const undecidedItems = group.fragments.filter(function (fragment) {
      return fragment.kind === 'undecided' || !KIND_LABELS[fragment.kind];
    });

    if (undecidedItems.length > 0) {
      // 这一格只代表「还没拿到分类结果」，不代表「判断不了」。
      // 打开页面会自动补分类，也可以点这里立刻重试。
      const pendingCell = createCell({ kind: 'undecided', name: '待确认' }, undecidedItems, true, group);

      const retryButton = document.createElement('button');
      retryButton.type = 'button';
      retryButton.className = 'cell-open-button';
      retryButton.textContent = '重新识别（' + undecidedItems.length + ' 条）';
      retryButton.addEventListener('click', function (event) {
        event.stopPropagation();
        repairUndecided(true);
        showToast('正在重新识别…');
      });
      pendingCell.appendChild(retryButton);

      gridEl.appendChild(pendingCell);
    }

    cabinetEl.appendChild(gridEl);
    groupEl.appendChild(cabinetEl);

    // 一个盒子一个入口：用四个格子的全部碎片去找内容
    const inspireItems = group.fragments.filter(function (fragment) {
      return fragment.kind !== 'undecided' && !!KIND_LABELS[fragment.kind];
    });
    groupEl.appendChild(createTopicInspire(group, inspireItems));

    listEl.appendChild(groupEl);
  });

  // 动效只在刚存入的那一次渲染生效
  newFragmentId = null;

  // AI 可用时，在后台为各组生成更准确的主题名（失败保留本地关键词）
  scheduleTopicNaming(groups);
}

// ============================================================
// 草稿自检（对话形式：第一轮质疑 → 我回应 → AI 接着聊）
// ============================================================
const CRITIQUE_CATEGORIES = [
  { key: 'warnings', title: '⚠ 需要注意的表达' },
  { key: 'questions', title: '? 可能被追问的地方' },
  { key: 'textIssues', title: '✎ 文字问题' }
];

// 把一次结构化质疑压成纯文字：
// 一是作为后续对话的历史发给 AI，二是出错时气泡里的兜底文字
function critiqueToText(result) {
  const lines = ['第一轮质疑：'];

  // 与旧作的关联放进对话历史，后续聊的时候 AI 也能记得
  const historyNotes = result.historyNotes || [];
  if (historyNotes.length > 0) {
    lines.push('和旧作的关系：' + historyNotes.join('；'));
  }

  const improvements = result.improvements || [];
  if (improvements.length > 0) {
    lines.push('这一版改好了的地方：' + improvements.join('；'));
  }

  let issueCount = 0;

  CRITIQUE_CATEGORIES.forEach(function (category) {
    const items = result[category.key] || [];
    if (items.length === 0) {
      return;
    }

    issueCount += items.length;
    lines.push(
      category.title + '：' + items.map(function (item, index) {
        return (index + 1) + ') ' + item;
      }).join(' ')
    );
  });

  if (issueCount === 0 && improvements.length === 0 && historyNotes.length === 0) {
    lines.push('这一版暂时没有发现明显问题。');
  }

  return lines.join('\n');
}

// 把一段文字拆成几个段落节点（保留对话里的换行）
function appendParagraphs(parentEl, text, className) {
  (text || '').split('\n').forEach(function (line) {
    const content = line.trim();
    if (!content) {
      return;
    }

    const pEl = document.createElement('p');
    pEl.className = className;
    pEl.textContent = content;
    parentEl.appendChild(pEl);
  });
}

// 我这一侧的气泡
function createUserBubble(message) {
  const rowEl = document.createElement('div');
  rowEl.className = 'chat-row is-user';

  const bubbleEl = document.createElement('div');
  bubbleEl.className = 'chat-bubble chat-bubble-user';
  appendParagraphs(bubbleEl, message.text, 'chat-text');

  rowEl.appendChild(bubbleEl);
  return rowEl;
}

// 结构化质疑的气泡内容：旧作关联 + 正反馈 + 三类清单（保留 ⚠ / ? / ✎ 分级）
function appendCritique(containerEl, result) {
  const improvements = result.improvements || [];
  const historyNotes = result.historyNotes || [];

  // 先亮出「读过你的旧作」这一步，让作者看到关联（或新方向的说明）
  if (historyNotes.length > 0) {
    const memoryEl = document.createElement('div');
    memoryEl.className = 'chat-critique-memory';

    const memoryTitle = document.createElement('p');
    memoryTitle.className = 'chat-critique-memory-title';
    memoryTitle.textContent = 'notenest 记得你写过';
    memoryEl.appendChild(memoryTitle);

    historyNotes.forEach(function (item) {
      const itemEl = document.createElement('p');
      itemEl.className = 'chat-critique-memory-item';
      itemEl.textContent = item;
      memoryEl.appendChild(itemEl);
    });

    containerEl.appendChild(memoryEl);
  }

  if (improvements.length > 0) {
    const goodEl = document.createElement('div');
    goodEl.className = 'chat-critique-good';

    const goodTitle = document.createElement('p');
    goodTitle.className = 'chat-critique-good-title';
    goodTitle.textContent = '✓ 这一版改好了这些';
    goodEl.appendChild(goodTitle);

    const goodList = document.createElement('ul');
    goodList.className = 'chat-critique-good-list';
    improvements.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = '✓ ' + item;
      goodList.appendChild(itemEl);
    });
    goodEl.appendChild(goodList);

    containerEl.appendChild(goodEl);
  }

  let issueCount = 0;

  CRITIQUE_CATEGORIES.forEach(function (category) {
    const items = result[category.key] || [];
    if (items.length === 0) {
      return;
    }

    issueCount += items.length;

    const sectionEl = document.createElement('div');
    sectionEl.className = 'chat-critique-section is-' + category.key;

    const titleEl = document.createElement('p');
    titleEl.className = 'chat-critique-title chat-critique-' + category.key;
    titleEl.textContent = category.title;
    sectionEl.appendChild(titleEl);

    const listWrapEl = document.createElement('ol');
    listWrapEl.className = 'chat-critique-list';
    items.forEach(function (item) {
      const itemEl = document.createElement('li');
      itemEl.textContent = item;
      listWrapEl.appendChild(itemEl);
    });
    sectionEl.appendChild(listWrapEl);

    containerEl.appendChild(sectionEl);
  });

  if (issueCount === 0) {
    const solvedEl = document.createElement('p');
    solvedEl.className = 'chat-critique-solved';
    solvedEl.textContent = '这一版已经站得住了，可以去发布了';
    containerEl.appendChild(solvedEl);
  }
}

// 看山的头像（聊天气泡左侧）
function createKanshanAvatar() {
  const imgEl = document.createElement('img');
  imgEl.className = 'chat-avatar chat-avatar-kanshan';
  imgEl.src = 'assets/kanshan-idle.gif';
  imgEl.alt = '刘看山';
  return imgEl;
}

// AI 这一侧的气泡（可能是质疑、回复，或出错提示）
function createAiBubble(message) {
  const rowEl = document.createElement('div');
  rowEl.className = 'chat-row';

  const avatarEl = createKanshanAvatar();

  const bubbleEl = document.createElement('div');
  bubbleEl.className = 'chat-bubble chat-bubble-ai' +
    (message.status === 'error' ? ' is-error' : '');

  if (message.result) {
    appendCritique(bubbleEl, message.result);
  } else {
    appendParagraphs(bubbleEl, message.text, 'chat-text');
  }

  rowEl.appendChild(avatarEl);
  rowEl.appendChild(bubbleEl);
  return rowEl;
}

// 等 AI 回复时的占位气泡
function createTypingBubble() {
  const rowEl = document.createElement('div');
  rowEl.className = 'chat-row';

  const avatarEl = createKanshanAvatar();

  const bubbleEl = document.createElement('div');
  bubbleEl.className = 'chat-bubble chat-bubble-ai';
  const textEl = document.createElement('p');
  textEl.className = 'chat-text chat-typing';
  textEl.textContent = '正在想…';
  bubbleEl.appendChild(textEl);

  rowEl.appendChild(avatarEl);
  rowEl.appendChild(bubbleEl);
  return rowEl;
}

// 重画整个对话区
function renderChat() {
  // 一条消息都还没有：看山抱着书坐在对话框里，等你落笔
  if (chatMessages.length === 0 && !chatThinking) {
    chatArea.hidden = false;
    chatLog.innerHTML = '';

    const wrapEl = document.createElement('div');
    wrapEl.className = 'chat-opening-state';

    const heroEl = document.createElement('img');
    heroEl.className = 'chat-hero';
    heroEl.src = 'assets/kanshan-reading.png';
    heroEl.alt = '刘看山';
    wrapEl.appendChild(heroEl);

    const bubbleEl = document.createElement('div');
    bubbleEl.className = 'chat-bubble chat-bubble-ai chat-opening-bubble';

    const inviteEl = document.createElement('p');
    inviteEl.className = 'chat-text';
    inviteEl.textContent = '在左边那张纸上写点什么，我来当你的第一个读者';
    bubbleEl.appendChild(inviteEl);

    wrapEl.appendChild(bubbleEl);
    chatLog.appendChild(wrapEl);
    return;
  }

  chatArea.hidden = false;
  chatLog.innerHTML = '';

  chatMessages.forEach(function (message) {
    chatLog.appendChild(
      message.role === 'user' ? createUserBubble(message) : createAiBubble(message)
    );
  });

  if (chatThinking) {
    chatLog.appendChild(createTypingBubble());
  }

  // 自动滚到最新一条
  chatLog.scrollTop = chatLog.scrollHeight;
}

// 往对话里追加一条并重画
function pushChatMessage(message) {
  chatMessages.push(message);
  renderChat();
}

// 点「让 AI 挑挑刺」：第一轮质疑直接作为 AI 的第一条气泡
// 挑完刺后，把「改完再点一次」这件事指出来
function showRecheckCoach() {
  var el = document.getElementById('recheckCoach');
  if (el) {
    el.hidden = false;
  }
}

// 用户重新开始写（改动草稿）时先收起，避免一直挂着
function hideRecheckCoach() {
  var el = document.getElementById('recheckCoach');
  if (el) {
    el.hidden = true;
  }
}

async function runDraftReview() {
  if (draftReviewLoading || chatThinking) {
    return;
  }

  const draft = draftInput.value.trim();

  if (!draft) {
    pushChatMessage({ role: 'ai', status: 'error', text: '先粘贴一段草稿再试' });
    return;
  }

  if (!getApiKey() && !useBackendAI()) {
    pushChatMessage({
      role: 'ai',
      status: 'error',
      text: '请先在设置里填入 key（切回「灵感暗格」，点底部「设置」）'
    });
    return;
  }

  draftReviewLoading = true;
  chatThinking = true;
  renderChat();

  // 先读作者旧作（没填知乎 key 或读取失败都返回空，自检照常走）
  const history = await loadMyHistory();
  updateHistoryNote(history);

  // 把上一次检查的草稿一起发过去，让 AI 对比出改好了哪些地方
  requestDraftFeedback(draft, lastReviewedDraft, history)
    .then(function (result) {
      draftReviewLoading = false;
      chatThinking = false;

      lastReviewedDraft = draft;

      chatMessages.push({
        role: 'ai',
        text: critiqueToText(result),
        result: result
      });
      renderChat();

      draftReviewButton.textContent = '改好了，再检查一次';
      showRecheckCoach();
      chatInput.focus();
    })
    .catch(function (error) {
      draftReviewLoading = false;
      chatThinking = false;

      chatMessages.push({
        role: 'ai',
        status: 'error',
        text: '挑刺失败：' + (error && error.message ? error.message : '未知错误')
      });
      renderChat();
    });
}

// 点「发送」：把我说的话接到对话里，连同全部历史一起发给 AI
function sendChatMessage() {
  if (chatThinking || draftReviewLoading) {
    return;
  }

  const text = chatInput.value.trim();

  if (!text) {
    chatInput.focus();
    return;
  }

  const draft = draftInput.value.trim();

  if (!draft) {
    pushChatMessage({ role: 'ai', status: 'error', text: '草稿是空的，先在上面写下你的草稿' });
    return;
  }

  if (!getApiKey() && !useBackendAI()) {
    pushChatMessage({ role: 'ai', status: 'error', text: '请先在设置里填入 key' });
    return;
  }

  // 历史 = 这条新消息之前的全部对话（发给 AI 时会把这条新消息接在后面）
  const history = chatMessages.slice();

  chatInput.value = '';
  chatThinking = true;
  chatMessages.push({ role: 'user', text: text });
  renderChat();

  requestDraftChat(draft, history, text)
    .then(function (reply) {
      chatThinking = false;
      chatMessages.push({ role: 'ai', text: reply });
      renderChat();
      chatInput.focus();
    })
    .catch(function (error) {
      chatThinking = false;
      chatMessages.push({
        role: 'ai',
        status: 'error',
        text: '回应失败：' + (error && error.message ? error.message : '未知错误')
      });
      renderChat();
    });
}

// ============================================================
// 发到哪里：调知乎开放平台推荐真实问题
// ============================================================
const ZHIHU_COUNT_PER_PHRASE = 6;   // 每个短语查 6 条（筛选前多留候选）
const ZHIHU_MAX_RESULTS = 18;       // 合并后最多留 18 条，交给 AI 打分筛
const ZHIHU_DAILY_LIMIT = 100;      // 每天最多成功的知乎请求次数（付费后放宽，仅作防刷保险丝）
const PHRASE_TIMEOUT_MS = 15000;    // 从草稿提短语的超时
const ANNOTATE_TIMEOUT_MS = 20000;  // 给问题写点评的超时
const ZHIHU_TIMEOUT_MS = 12000;     // 单次知乎请求的超时

// 今天的日期戳，例如 2026-11-26
function todayStamp() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return now.getFullYear() + '-' + month + '-' + day;
}

// 本地每日次数：{ date: '2026-11-26', used: 3 }，跨天自动归零
function readZhihuUsage() {
  const today = todayStamp();

  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_ZHIHU_USAGE) || 'null');

    if (raw && raw.date === today && typeof raw.used === 'number' &&
        isFinite(raw.used) && raw.used >= 0) {
      return { date: today, used: raw.used };
    }
  } catch (error) {
    // 读不懂就按今天 0 次算
  }

  return { date: today, used: 0 };
}

// 只有成功拿到推荐结果才调用，把今天已用次数 +1
function bumpZhihuUsage() {
  const usage = readZhihuUsage();

  try {
    localStorage.setItem(STORAGE_ZHIHU_USAGE, JSON.stringify({
      date: usage.date,
      used: usage.used + 1
    }));
  } catch (error) {
    console.warn('[notenest] 推荐次数没存上：', error);
  }
}

function setRecommendStatus(text, type) {
  // 万一状态栏节点拿不到，也别静默失败
  if (!recommendStatus) {
    console.warn('[notenest] 找不到「发到哪里」的状态栏');
    if (text) {
      alert(text);
    }
    return;
  }

  recommendStatus.textContent = text || '';
  recommendStatus.className = 'recommend-status' + (type ? ' is-' + type : '');
}

// 把匹配结果渲染成「标题链接 + 一句点评」
function renderRecommendations(items) {
  recommendResults.innerHTML = '';

  items.forEach(function (item, index) {
    const wrapEl = document.createElement('div');
    wrapEl.className = 'recommend-card';

    // 卡片第一行：序号 + 匹配度徽章
    const headEl = document.createElement('div');
    headEl.className = 'recommend-card-head';

    const rankEl = document.createElement('span');
    rankEl.className = 'recommend-rank';
    rankEl.textContent = String(index + 1);
    headEl.appendChild(rankEl);

    const badgeEl = document.createElement('span');
    const isTop = item.score >= 3;
    badgeEl.className = 'recommend-badge ' + (isTop ? 'is-top' : 'is-mid');
    badgeEl.textContent = isTop ? '强烈推荐' : '相关';
    headEl.appendChild(badgeEl);

    wrapEl.appendChild(headEl);

    // 卡片第二行：问题标题（外链）
    const linkEl = document.createElement('a');
    linkEl.className = 'recommend-item';
    linkEl.textContent = item.title;
    linkEl.href = item.url;
    linkEl.target = '_blank';
    linkEl.rel = 'noopener';
    // 点问题卡片：先把草稿复制到剪贴板，再打开知乎问题
    linkEl.addEventListener('click', function (event) {
      handleRecommendCardClick(event, item.url);
    });
    wrapEl.appendChild(linkEl);

    // 卡片第三行：这个问题本身在问什么（客观概括）
    if (item.ask) {
      const askEl = document.createElement('p');
      askEl.className = 'recommend-ask';
      askEl.textContent = item.ask;
      wrapEl.appendChild(askEl);
    }

    // 卡片第四行：AI 点评（和草稿的关系）
    if (item.comment) {
      const commentEl = document.createElement('p');
      commentEl.className = 'recommend-comment';
      commentEl.textContent = item.comment;
      wrapEl.appendChild(commentEl);
    }

    recommendResults.appendChild(wrapEl);
  });

  recommendResults.hidden = items.length === 0;
  recommendCopyTip.hidden = items.length === 0;
}

// ===== 点问题卡片：复制草稿 → 轻提示 → 打开知乎问题 =====
let copyFallbackUrl = '';

function openCopyFallback(text, url) {
  copyFallbackUrl = url || '';
  copyFallbackText.value = text;
  copyFallback.hidden = false;

  // 默认全选，方便直接手动复制
  copyFallbackText.focus();
  copyFallbackText.setSelectionRange(0, text.length);
}

function closeCopyFallback() {
  copyFallback.hidden = true;
  copyFallbackUrl = '';
}

async function handleRecommendCardClick(event, url) {
  const draftText = draftInput.value;

  // 空草稿：不复制，链接按默认行为直接打开
  if (!draftText.trim()) {
    showToast('草稿是空的，先去写点东西');
    return;
  }

  // 有草稿：拦住默认跳转，复制（或降级）后再自己打开
  event.preventDefault();

  let copied = false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(draftText);
      copied = true;
    } catch (error) {
      copied = false;
    }
  }

  if (copied) {
    showToast('✓ 草稿已复制好，打开问题页点「写回答」，直接粘贴就行', 5000);
  } else {
    // 剪贴板不可用 / 被拒绝：弹手动复制浮层，文本已全选
    openCopyFallback(draftText, url);
  }

  window.open(url, '_blank', 'noopener');
}

copyFallbackClose.addEventListener('click', closeCopyFallback);
copyFallback.addEventListener('click', function (event) {
  if (event.target && event.target.getAttribute('data-copy-close')) {
    closeCopyFallback();
  }
});
copyFallbackOpen.addEventListener('click', function () {
  const url = copyFallbackUrl;
  closeCopyFallback();

  if (url) {
    window.open(url, '_blank', 'noopener');
  }
});
document.addEventListener('keydown', function (event) {
  if (event.key === 'Escape' && !copyFallback.hidden) {
    closeCopyFallback();
  }
});

// 第一步：让 DeepSeek 分级提炼知乎搜索短语
// 实测规律（已用真实接口验证）：
//   「领域 + 一个专名」最准（如「乒乓球 温瑞博」）；
//   纯领域词（「乒乓球」）会串到网球等邻域；
//   「领域 + 泛话题词」（「乒乓球 青年赛」）会跑到教学帖；
//   「领域 + 两个以上专名」堆词反而查不准。
// 所以这里让 AI 先定领域，再给出每个「领域 + 单个专名」的短语。
// 返回 { domain: '乒乓球', phrases: ['乒乓球 温瑞博', ...] }
async function extractSearchPhrases(draft) {
  const systemPrompt = [
    '你帮我把一段草稿提炼成知乎搜索短语，用来在知乎上找到这篇草稿该发到的真实问题。',
    '',
    '第一步，先分清草稿里的人/事分别是什么角色（这最重要）：',
    '- 【主体】：这段回答真正在讨论、研究、评价的对象。草稿的论点主要落在谁/什么事上？',
    '- 【论点】：草稿想论证的、超越具体人事的层面（比如「梯队建设」「选拔制度」「培养体系」）。',
    '  这一层和主体一样重要：草稿说某个选手的事，往往是为了论证这一层。',
    '- 【对照物】：只是被拿来和主体比较、衬托的对象。它不是这篇草稿要讨论的重点。',
    '',
    '判断要点：草稿把笔墨最多、结论最重的地方给谁，谁就是主体；',
    '只是一句带过、用来作对比/反衬的，是对照物。不要把对照物当成主体。',
    '如果草稿从某个具体的人/事，上升到制度、体系、趋势的讨论，那这个【论点】层要单独查，',
    '因为知乎上「XX建设还存在的问题」这类问题往往正是草稿真正的落点。',
    '',
    '第二步，判断草稿属于哪个【领域】。要具体（如「乒乓球」「考研」），',
    '不要用「体育」「生活」这种大类。',
    '',
    '第三步，按角色权重生成查询短语（很关键）：',
    '- 【主体】查得最多：主体的人和其核心事件，各生成纯人名/纯事件短语，不加形容词；',
    '  再额外加一个「领域 + 主体名」锁住领域。主体相关短语占多数。',
    '- 【论点】也要查：把论点层提炼成「领域 + 论点词」的短语，',
    '  例如「国乒 梯队建设」「足球 青训」——这类问题在知乎上通常很多，是草稿的真正落点，必须查。',
    '- 【对照物】最多只生成 1 个纯人名短语，用来补充，不要让它占据多数位置。',
    '- 不要用「黑马」「战绩」「比赛」「惜败」这类形容词或宽泛话题词。',
    '- 短语总数 4 到 6 个：主体相关至少 2 个，论点相关至少 1 个，对照物至多 1 个。',
    '',
    '严格返回 JSON 对象，格式：',
    '{"domain":"乒乓球","subject":"温瑞博","thesis":"梯队建设",',
    ' "phrases":["温瑞博","乒乓球 温瑞博","国乒 梯队建设"],"ignored":["松岛辉空"]}',
    '（subject 是主体名，thesis 是论点层关键词，ignored 是被判定为对照物、这次不重点查的名字）',
    '不要解释，不要输出别的内容。'
  ].join('\n');

  const content = await postDeepSeek([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: '草稿：\n\n' + draft + '\n\n只返回 JSON 对象。' }
  ], 420, PHRASE_TIMEOUT_MS);

  let parsed;

  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch (error) {
    throw new Error('短语不是合法 JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('短语格式不对');
  }

  const domain = typeof parsed.domain === 'string' ? parsed.domain.trim() : '';
  const rawPhrases = Array.isArray(parsed.phrases) ? parsed.phrases : [];

  // 去重（同一短语只查一次，省额度），保持原顺序
  const seen = {};

  const phrases = rawPhrases
    .filter(function (item) {
      return typeof item === 'string';
    })
    .map(function (item) {
      return item.trim();
    })
    .filter(function (item) {
      if (!item || seen[item]) {
        return false;
      }
      seen[item] = true;
      return true;
    })
    .slice(0, 6);

  // 硬兜底：主体名的短语必须占多数，否则把对照物的短语往后挪、给主体补位。
  // 实测教训：松岛（对照物）查出的问题多，会把位置全占满，主体一条不剩。
  const subject = typeof parsed.subject === 'string' ? parsed.subject.trim() : '';

  if (subject) {
    const subjectIdx = phrases.filter(function (p) {
      return p.indexOf(subject) !== -1;
    });

    // 主体短语不足半数时，插到最前面，保证优先查
    if (subjectIdx.length * 2 < phrases.length) {
      const rest = phrases.filter(function (p) {
        return p.indexOf(subject) === -1;
      });
      const ordered = [subject].concat(subjectIdx).concat(rest);

      // 去重后重新取前 6 个
      const seen2 = {};
      phrases.length = 0;
      ordered.forEach(function (p) {
        if (p && !seen2[p]) {
          seen2[p] = true;
          phrases.push(p);
        }
      });
    }
  }

  if (phrases.length === 0) {
    throw new Error('没有提炼出短语');
  }

  return { domain: domain, subject: subject, phrases: phrases.slice(0, 6) };
}

// 第二步：用单个短语查知乎，返回接口原始 JSON
async function queryZhihuQuestions(phrase) {
  const params = new URLSearchParams();
  params.set('Query', phrase);
  params.set('Count', String(ZHIHU_COUNT_PER_PHRASE));

  // 加超时：请求卡住时也要能结束，否则按钮会一直停在「匹配中」
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, ZHIHU_TIMEOUT_MS);

  let response;

  try {
    // 只打自家后端；密钥由服务端注入，前端不携带任何凭据
    const url = backendBaseUrl() + '/api/zhihu/recommend';
    const headers = { 'Content-Type': 'application/json' };

    response = await fetch(url + '?' + params.toString(), {
      method: 'GET',
      headers: headers,
      signal: controller.signal
    });
  } catch (error) {
    throw new Error(error && error.name === 'AbortError' ? '请求超时' : '请求失败');
  } finally {
    clearTimeout(timer);
  }

  const limitedText = await readRateLimitMessage(response);

  if (limitedText) {
    return { Code: 'rate_limited', error: 'rate_limited', Message: limitedText };
  }

  return response.json();
}

// 第三步：让 DeepSeek 给每个问题【打分 + 写点评】，低分的直接筛掉
// 知乎接口会混进跨领域/弱相关的问题，靠一个 0-3 的硬分数来过滤：
//   3 = 问的就是草稿这件事，直接能发；2 = 同话题、相关；
//   1 = 只沾点边 / 同词不同义；0 = 跨领域、无关。
// 主流程只保留 2 分及以上的。
// 返回数组：[{ index: 原序号(从1开始), score: 0-3, note: '点评', ask: '问题在问什么' }, ...]
async function scoreQuestions(draft, titles) {
  const systemPrompt = [
    '你在帮我判断：一段草稿，适合发到知乎的哪些真实问题下面。',
    '',
    '给你草稿和一批候选问题（知乎接口返回的，可能混进不相关的）。',
    '请逐个给问题打一个相关性分数，标准如下：',
    '- 3 分：直接相关。包括两种情况：① 问题问的就是草稿讨论的那件事；',
    '  ② 问题具体到草稿里提到的某个事件、某场比赛、某个人物（比如草稿讲了某选手的比赛，',
    '  问题是「该选手能成黑马吗」「该选手某场比分如何评价」），也算 3 分；',
    '- 2 分：同一领域、同一话题，发过去说得通，只是没那么精准；',
    '- 1 分：只是字面上有共同词，或只有宽泛大类关系（比如都属于体育），话题其实不同；',
    '- 0 分：跨领域、不相关（比如草稿讲乒乓球，问题是网球、围棋、人生感悟、编程课程）。',
    '',
    '重要：不要因为问题「太具体、太窄」就压低分数。',
    '具体到某场比赛、某个比分、某个人的问题，恰恰是草稿最该发的地方，应该给 3 分。',
    '',
    '但还有一条硬规则（比上面更重要）：',
    '先想清楚这段草稿的【主体】是谁/什么事（它真正在讨论的对象）。',
    '如果某个问题问的是草稿里的【对照物】或无关的人，并且和主体没关系',
    '（比如草稿的主体是温瑞博、松岛只是拿来做比较，那「张本智和击败松岛」这类问题',
    '就直接给 0 分，不管它多像乒乓球问题。',
    '判断标准：这篇草稿的核心论点能不能自然地放到这个问题下面。放不进去就是 0 分。',
    '',
    '对每个问题，再用一句话（20 字内）说明它和草稿的【具体】关系，',
    '要指出具体对应哪一点，不要写「略相关」「可能相关」这种含糊话。',
    '每个问题的点评必须各不相同，指出各自对应的具体点，不要用同一句话套用多条。',
    '只描述关系，不要替用户判断该不该发、不要评价观点对错。',
    '',
    '另外，对每个问题再用一句话（25 字内）说明【这个问题本身在问什么】，',
    '只客观复述这个问题关心什么，不要掺入草稿内容、不要评价好坏。',
    '',
    '严格返回 JSON 数组，每项格式：',
    '{"index": 问题序号, "score": 分数, "ask": "这个问题在问什么", "note": "和草稿的关系"}，',
    '序号用我给的编号。不要解释，不要输出别的内容。'
  ].join('\n');

  const content = await postDeepSeek([
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: '草稿：\n\n' + draft + '\n\n候选问题：\n' +
        titles.map(function (title, index) {
          return (index + 1) + '. ' + title;
        }).join('\n') +
        '\n\n只返回 JSON 数组。'
    }
  ], 750, ANNOTATE_TIMEOUT_MS);

  const parsed = JSON.parse(stripCodeFence(content));

  if (!Array.isArray(parsed)) {
    throw new Error('评分格式不对');
  }

  const results = [];

  parsed.forEach(function (row) {
    if (!row || typeof row !== 'object') {
      return;
    }

    const index = parseInt(row.index, 10);
    const score = parseInt(row.score, 10);
    const note = typeof row.note === 'string' ? row.note.trim() : '';
    const ask = typeof row.ask === 'string' ? row.ask.trim() : '';

    // index 对应到真实标题（序号从 1 开始）才算数
    if (!(index >= 1 && index <= titles.length) || isNaN(score)) {
      return;
    }

    results.push({ index: index, score: score, note: note, ask: ask });
  });

  return results;
}

// 点「找找真实问题」：提短语 → 逐个查知乎 → 给每条配一句点评
// 防止连点：匹配中再点只给提示，不重复发请求
let recommending = false;

async function requestZhihuRecommendations() {
  // 已经在匹配中：给个反馈，别再发一轮
  if (recommending) {
    setRecommendStatus('还在匹配中，稍等一下…', '');
    return;
  }

  recommending = true;
  recommendButton.classList.add('is-busy');

  try {
    const draft = draftInput.value.trim();

    if (!draft) {
      setRecommendStatus('先粘贴一段草稿再试', 'error');
      return;
    }

    if (!getApiKey() && !useBackendAI()) {
      setRecommendStatus('请先在设置里填入 key（切回「灵感暗格」，点底部「设置」）', 'error');
      return;
    }

    if (!getZhihuKey() && !useBackendZhihu()) {
      setRecommendStatus('请先点底部设置，填入知乎 Access Secret', 'error');
      return;
    }

    // 一次点击可能要查 2-3 次，先看今天还剩多少额度
    const remaining = ZHIHU_DAILY_LIMIT - readZhihuUsage().used;

    if (remaining <= 0) {
      setRecommendStatus('今天的推荐额度用完了，明天再来', 'error');
      return;
    }

    recommendResults.innerHTML = '';
    recommendResults.hidden = true;
    setRecommendStatus('正在为你匹配…', '');

    // ---- 第一步：分级提短语（领域+专名）；失败就退回草稿前 15 个字 ----
    let domain = '';
    let phrases;
    let subject = '';

    try {
      const extracted = await extractSearchPhrases(draft);
      domain = extracted.domain;
      subject = extracted.subject;
      phrases = extracted.phrases;
    } catch (error) {
      phrases = [draft.slice(0, 15)];
    }

    // 让用户看到 AI 怎么理解草稿：领域 + 主体，透明度就是信任感
    if (domain || subject) {
      const parts = [];

      if (domain) {
        parts.push('「' + domain + '」');
      }

      if (subject) {
        parts.push('主体是「' + subject + '」');
      }

      setRecommendStatus('已锁定领域' + parts.join('，') + '，正在知乎里找对应问题…', '');
    }

    // 额度够查几个就查几个，绝不超额
    const phrasesToQuery = phrases.slice(0, remaining);

    // ---- 第二步：逐个短语查知乎，合并结果 ----
    const merged = [];
    const seenUrls = {};
    let errorText = '';

    for (let index = 0; index < phrasesToQuery.length; index += 1) {
      let data;

      try {
        data = await queryZhihuQuestions(phrasesToQuery[index]);
      } catch (error) {
        errorText = '推荐服务暂时不可用，稍后再试';
        break;
      }

      const code = data && data.Code;

      if (code === 'rate_limited') {
        errorText = (data && data.Message) || '今天体验额度已用完，明天再来';
        break;
      }

      if (code === 20001) {
        errorText = '知乎密钥无效，去设置里重新填';
        break;
      }

      if (code === 30001) {
        errorText = '今天推荐额度用完了，明天再来';
        break;
      }

      if (code !== 0) {
        errorText = '推荐服务暂时不可用，稍后再试';
        break;
      }

      // 只有请求成功才记一次额度（一次点击可能 +2 / +3）
      bumpZhihuUsage();

      const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];

      items.forEach(function (item) {
        if (merged.length >= ZHIHU_MAX_RESULTS) {
          return;
        }

        const title = item && typeof item.Title === 'string' ? item.Title.trim() : '';
        const url = item && typeof item.Url === 'string' ? item.Url.trim() : '';

        // 外链只认 http/https，其他（比如 javascript:）一律不渲染
        if (!title || !/^https?:\/\//i.test(url) || seenUrls[url]) {
          return;
        }

        seenUrls[url] = true;
        merged.push({ title: title, url: url, comment: '' });
      });
    }

    if (merged.length === 0) {
      setRecommendStatus(
        errorText || '没有找到相关问题，换个角度写写草稿再试',
        errorText ? 'error' : ''
      );
      return;
    }

    // ---- 第三步：AI 打分 + 点评（分批进行，避免一次输出太多被截断）----
    // 教训：一次把 18 条全丢给 AI，它输出不完，JSON 被截断 → 点评全丢。
    // 所以每批 6 条，逐批打分，最后合并。条数一条都不砍。
    const titles = merged.map(function (item) {
      return item.title;
    });
    const BATCH_SIZE = 6;
    let scored = [];

    for (let start = 0; start < titles.length; start += BATCH_SIZE) {
      const batch = titles.slice(start, start + BATCH_SIZE);
      let batchRows = [];

      try {
        batchRows = await scoreQuestions(draft, batch);
      } catch (error) {
        batchRows = [];
      }

      // 批内 index 是 1..batch.length，换算回全局序号
      batchRows.forEach(function (row) {
        scored.push({
          index: start + row.index,
          score: row.score,
          note: row.note,
          ask: row.ask
        });
      });
    }

    let finalList;

    if (scored.length) {
      // 按全局 index 对回原问题，只留 2 分及以上，按分数从高到低排
      finalList = scored
        .filter(function (row) {
          return row.score >= 2 && merged[row.index - 1];
        })
        .sort(function (a, b) {
          return b.score - a.score;
        })
        .map(function (row) {
          const item = merged[row.index - 1];
          return {
            title: item.title,
            url: item.url,
            comment: row.note,
            ask: row.ask || '',
            score: row.score
          };
        });
    } else {
      // 降级：AI 完全没给出评分，就原样显示（不配点评）
      finalList = merged.map(function (item) {
        return { title: item.title, url: item.url, comment: '', ask: '', score: 0 };
      });
    }

    // 全部被筛掉：不硬塞无关问题，给出可理解的提示
    if (finalList.length === 0) {
      setRecommendStatus(
        '这次没找到特别贴合的问题，可以换个角度写写草稿，或自己去知乎搜搜看',
        ''
      );
      return;
    }

    renderRecommendations(finalList);

    if (errorText) {
      setRecommendStatus(errorText, 'error');
    } else {
      setRecommendStatus('为你筛出 ' + finalList.length + ' 个真正相关的问题，点标题去知乎看看', 'ok');
    }
  } catch (error) {
    // 兜底：任何没预料到的错误（比如页面结构被改坏）都要有可见提示，绝不静默
    setRecommendStatus('出了点问题，请刷新页面后再试', 'error');
    console.warn('[notenest] 推荐流程出错：', error);
  } finally {
    recommending = false;
    recommendButton.classList.remove('is-busy');
  }
}

// ============================================================
// 逛知乎：热榜 / 搜索 / 阅读区划选采集
// ============================================================
const ZHIHU_FEED_TIMEOUT_MS = 12000;

// 走代理时，前端路径 → 后端路由
const ZHIHU_PROXY_PATHS = {
  '/content/hot_list': '/api/zhihu/hot',
  '/content/zhihu_search': '/api/zhihu/search',
  '/user/contents': '/api/zhihu/me-contents',
  '/user/favlists': '/api/zhihu/favorites',
  '/user/favlist_contents': '/api/zhihu/favorites-items'
};

// 当前打开的文章：{ title, url, contentText, author, votes }
let currentArticle = null;

// 当前划选的文字和范围（弹浮层时记下来）
let pendingSelection = null;

// 搜索是否在请求中
let zhihuSearching = false;

// 统一的知乎请求：三个请求头与推荐功能一致，带超时
async function requestZhihuOpenApi(path, params) {
  const search = new URLSearchParams();

  Object.keys(params || {}).forEach(function (key) {
    search.set(key, String(params[key]));
  });

  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, ZHIHU_FEED_TIMEOUT_MS);

  let response;

  try {
    const proxyPath = ZHIHU_PROXY_PATHS[path];

    // 没有对应后端路由时直接失败，绝不退回「前端直连带 key」
    if (!proxyPath) {
      throw new Error('接口未开放');
    }

    // 只打自家后端；密钥由服务端注入，前端不携带任何凭据
    const url = backendBaseUrl() + proxyPath;
    const headers = { 'Content-Type': 'application/json' };

    response = await fetch(url + '?' + search.toString(), {
      method: 'GET',
      headers: headers,
      signal: controller.signal
    });
  } catch (error) {
    throw new Error(error && error.name === 'AbortError' ? '请求超时' : '网络错误');
  } finally {
    clearTimeout(timer);
  }

  const limitedText = await readRateLimitMessage(response);

  if (limitedText) {
    return { Code: 'rate_limited', error: 'rate_limited', Message: limitedText };
  }

  return response.json();
}

// 错误码 → 文案
function zhihuErrorText(code) {
  if (code === 'rate_limited') {
    return '今天体验额度已用完，明天再来';
  }

  if (code === 20001) {
    return '知乎密钥无效，去设置里重新填';
  }

  if (code === 30001) {
    return '请求太频繁，稍后再试';
  }

  return '加载失败，稍后再试';
}

function setZhihuFeedStatus(text, type) {
  zhihuFeedStatus.textContent = text || '';
  zhihuFeedStatus.className = 'zhihu-status' + (type ? ' is-' + type : '');
}

// 摘要：压掉空白，最多 limit 个字
function clipText(text, limit) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();

  if (clean.length <= limit) {
    return clean;
  }

  return clean.slice(0, limit) + '…';
}

// 去掉 ContentText 里夹带的 HTML 标签（<em> 等），一律按纯文本处理
function stripHtmlText(raw) {
  const text = String(raw || '');

  if (!text) {
    return '';
  }

  try {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    return (doc.body.textContent || '').replace(/\u00a0/g, ' ');
  } catch (error) {
    return text.replace(/<[^>]*>/g, '');
  }
}

// 热榜条目：标题 + 问题描述前 50 字；热榜没有回答正文，点开后去搜真实回答
function createHotItem(item) {
  const itemEl = document.createElement('button');
  itemEl.type = 'button';
  itemEl.className = 'zhihu-item';

  const titleEl = document.createElement('span');
  titleEl.className = 'zhihu-item-title';
  titleEl.textContent = item.Title || '(无标题)';
  itemEl.appendChild(titleEl);

  const summary = typeof item.Summary === 'string' ? item.Summary : '';

  if (summary) {
    const snippetEl = document.createElement('span');
    snippetEl.className = 'zhihu-item-snippet';
    snippetEl.textContent = clipText(summary, 50);
    itemEl.appendChild(snippetEl);
  }

  // 用这条热榜的标题作为关键词，查这个话题下的真实回答
  itemEl.addEventListener('click', function () {
    searchZhihuByQuery(item.Title, { count: '5', fromHot: true });
  });

  return itemEl;
}

// 回答条目：作者 · 赞数 + 正文前 60 字预览
function createAnswerItem(answer) {
  const itemEl = document.createElement('button');
  itemEl.type = 'button';
  itemEl.className = 'zhihu-answer';

  const metaEl = document.createElement('span');
  metaEl.className = 'zhihu-answer-meta';
  metaEl.textContent = (answer.author || '匿名用户') +
    ' · ' + (typeof answer.votes === 'number' ? answer.votes + ' 赞' : '赞数未知');
  itemEl.appendChild(metaEl);

  const snippetEl = document.createElement('span');
  snippetEl.className = 'zhihu-answer-snippet';
  snippetEl.textContent = clipText(answer.contentText, 60);
  itemEl.appendChild(snippetEl);

  itemEl.addEventListener('click', function () {
    openZhihuArticle(answer);
  });

  return itemEl;
}

// 渲染热榜（右栏，始终保留）
function renderHotList(items) {
  zhihuHotList.innerHTML = '';

  items.forEach(function (item) {
    if (!item || typeof item.Title !== 'string') {
      return;
    }

    zhihuHotList.appendChild(createHotItem(item));
  });
}

// 渲染回答列表（热榜点击、主动搜索都显示在左栏）
function renderAnswerList(items) {
  zhihuMarketList.innerHTML = '';

  items.forEach(function (item) {
    if (!item || typeof item.Title !== 'string') {
      return;
    }

    const answer = {
      title: item.Title,
      url: typeof item.Url === 'string' ? item.Url : '',
      // 正文统一去标签，后面只走 textContent，不插入 HTML
      contentText: stripHtmlText(item.ContentText),
      author: typeof item.AuthorName === 'string' ? item.AuthorName : '',
      votes: typeof item.VoteUpCount === 'number' ? item.VoteUpCount : null
    };

    zhihuMarketList.appendChild(createAnswerItem(answer));
  });
}

// 灵感集市：读两类信号（收藏 + 本人创作）→ 归纳兴趣方向 → 搜知乎上【别人的】内容
function zhihuDataItems(data) {
  if (!data || (data.Code !== 0 && data.Code !== '0')) {
    return [];
  }

  const payload = data.Data || data.data;

  if (Array.isArray(payload)) {
    return payload;
  }

  if (payload && Array.isArray(payload.Items)) {
    return payload.Items;
  }

  if (payload && Array.isArray(payload.items)) {
    return payload.items;
  }

  return [];
}

// 去掉知乎标题里常见的「 - 知乎」后缀
function stripZhihuSuffix(title) {
  return String(title || '')
    .replace(/\s*[-–—－|]\s*知乎\s*$/, '')
    .trim();
}

// 搜索结果 → 集市卡片数据
function toMarketEntry(item) {
  if (!item) {
    return null;
  }

  const title = stripZhihuSuffix(item.Title || item.title || item.Name || item.name || '');
  if (!title) {
    return null;
  }

  const rawText = item.ContentText || item.contentText || item.Excerpt || item.excerpt ||
    item.Summary || item.summary || '';

  return {
    title: title,
    url: item.Url || item.url || '',
    author: item.AuthorName || item.authorName || item.Author || item.author || '',
    excerpt: clipText(stripHtmlText(rawText), 80),
    contentText: stripHtmlText(rawText)
  };
}

// 从接口返回里只取标题（标题只在内存里用于归纳，不渲染、不打印）
function collectZhihuTitles(items) {
  return (items || [])
    .map(function (item) {
      const title = item && (item.Title || item.title);
      return title ? String(title).trim() : '';
    })
    .filter(Boolean);
}

// 信号一：收藏。读收藏夹列表，再读第一个非空收藏夹里的标题
async function readFavoriteTitles() {
  try {
    const listData = await requestZhihuOpenApi('/user/favlists', { Limit: '5' });
    const lists = zhihuDataItems(listData);

    for (let i = 0; i < lists.length; i += 1) {
      const token = lists[i] && (lists[i].UrlToken || lists[i].urlToken);

      if (!token) {
        continue;
      }

      try {
        const itemData = await requestZhihuOpenApi('/user/favlist_contents', {
          FavlistUrlToken: String(token),
          Limit: '10'
        });

        const titles = collectZhihuTitles(zhihuDataItems(itemData));

        if (titles.length > 0) {
          return titles;
        }
      } catch (error) {
        // 单个收藏夹失败就换下一个
      }
    }
  } catch (error) {
    // 收藏读不到时，不影响创作信号
  }

  return [];
}

// 信号二：本人创作
async function readOwnContentTitles() {
  try {
    const data = await requestZhihuOpenApi('/user/contents', {
      ContentType: 'all',
      Limit: '10'
    });

    return collectZhihuTitles(zhihuDataItems(data));
  } catch (error) {
    return [];
  }
}

// 用标题让 DeepSeek 归纳 3-5 个兴趣方向；失败就用第一条标题前 10 字
async function extractInterestTopics(titles) {
  const list = (titles || []).filter(Boolean).slice(0, 20);
  const firstTitle = String(list[0] || '').trim();
  const fallback = firstTitle ? firstTitle.slice(0, 10) : '';

  if (!list.length) {
    return [];
  }

  if (!getApiKey() && !useBackendAI()) {
    return fallback ? [fallback] : [];
  }

  try {
    const content = await postDeepSeek(
      [
        {
          role: 'system',
          content: '你是兴趣归纳助手，只输出 JSON 数组，不解释、不加代码块。'
        },
        {
          role: 'user',
          content: [
            '下面是一个用户在知乎的收藏和创作内容标题：',
            list.map(function (title, index) {
              return (index + 1) + '. ' + title;
            }).join('\n'),
            '',
            '读这批标题，归纳出这个用户最关注的 3-5 个【兴趣方向】。',
            '每个方向是一个短语（如「计算机学习」「国乒赛事」「职场成长」）。',
            '不要输出原始标题，不要截断人名。',
            '严格返回 JSON 数组：["方向1","方向2"]'
          ].join('\n')
        }
      ],
      120,
      12000,
      true
    );

    const text = stripCodeFence(String(content || ''));
    let parsed = null;

    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const match = text.match(/\[[\s\S]*\]/);
      if (match) {
        try {
          parsed = JSON.parse(match[0]);
        } catch (innerError) {
          parsed = null;
        }
      }
    }

    const unique = [];

    if (Array.isArray(parsed)) {
      parsed.forEach(function (word) {
        const value = String(word || '').trim();
        if (value && value.length <= 20 && unique.indexOf(value) === -1) {
          unique.push(value);
        }
      });
    }

    if (unique.length > 0) {
      return unique.slice(0, 5);
    }
  } catch (error) {
    // DeepSeek 没配或失败，退回标题兜底
  }

  return fallback ? [fallback] : [];
}

// 按主题词搜知乎内容（搜回来的是别人的内容）
async function searchMarketByTopics(topics) {
  const collected = [];
  const seen = {};

  for (let i = 0; i < topics.length && collected.length < 10; i += 1) {
    try {
      const data = await requestZhihuOpenApi('/content/zhihu_search', {
        Query: topics[i],
        Count: '10'
      });

      zhihuDataItems(data).forEach(function (item) {
        const entry = toMarketEntry(item);
        if (!entry || seen[entry.title]) {
          return;
        }

        seen[entry.title] = true;
        collected.push(entry);
      });
    } catch (error) {
      // 单个主题失败不影响其他主题
    }
  }

  return collected.slice(0, 10);
}

// 集市卡片：标题、作者、摘要 +「存进暗格」「读原文」
function createMarketCard(entry) {
  const cardEl = document.createElement('article');
  cardEl.className = 'zhihu-market-card';

  const titleEl = document.createElement('h4');
  titleEl.className = 'zhihu-market-title';
  titleEl.textContent = stripZhihuSuffix(entry.title);
  cardEl.appendChild(titleEl);

  if (entry.author) {
    const metaEl = document.createElement('span');
    metaEl.className = 'zhihu-market-meta';
    metaEl.textContent = entry.author;
    cardEl.appendChild(metaEl);
  }

  if (entry.excerpt) {
    const snippetEl = document.createElement('p');
    snippetEl.className = 'zhihu-market-snippet';
    snippetEl.textContent = entry.excerpt;
    cardEl.appendChild(snippetEl);
  }

  const actionsEl = document.createElement('div');
  actionsEl.className = 'zhihu-market-actions';

  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.className = 'zhihu-market-save';
  saveButton.textContent = '存进暗格';
  saveButton.addEventListener('click', function () {
    const fragment = addFragment(entry.excerpt || entry.title, '', 'zhihu-market', undefined, {
      url: entry.url,
      title: entry.title
    });

    if (!fragment) {
      showToast('这条没内容可存');
      return;
    }

    saveButton.disabled = true;
    saveButton.textContent = '已存入';
    showToast('已存进暗格');
  });
  actionsEl.appendChild(saveButton);

  const readButton = document.createElement('button');
  readButton.type = 'button';
  readButton.className = 'zhihu-market-read';
  readButton.textContent = '读原文 ↗';
  readButton.addEventListener('click', function () {
    if (/^https?:\/\//i.test(entry.url)) {
      window.open(entry.url, '_blank', 'noopener');
      return;
    }

    openZhihuArticle({
      title: entry.title,
      url: entry.url,
      contentText: entry.contentText,
      author: entry.author,
      votes: null
    });
  });
  actionsEl.appendChild(readButton);

  cardEl.appendChild(actionsEl);

  return cardEl;
}

// ===== 左栏状态：推荐 / 热榜回退 / 搜索结果 =====
let marketEntries = [];
let marketTopics = [];
let marketState = 'idle';

function renderNotice(container, text) {
  container.innerHTML = '';
  const noticeEl = document.createElement('p');
  noticeEl.className = 'zhihu-notice';
  noticeEl.textContent = text;
  container.appendChild(noticeEl);
}

function setMarketTitle(text, showBack) {
  zhihuFeedTitle.textContent = text;
  zhihuBackButton.hidden = !showBack;
}

// 推荐时显示两行小字：依据方向 + 演示版说明；热榜回退/搜索结果时都隐藏
// 素材来源说明：原来是 11px 的小灰字，现在换成看山举着笔跟你说
function setMarketNotes(basis, showDemo) {
  zhihuMarketNote.innerHTML = '';
  zhihuMarketNote.hidden = !basis;

  if (basis) {
    // 把「根据XX在知乎的关注方向挑的：A · B」拆成一句人话
    var topicPart = '';
    var sep = basis.indexOf('：');
    if (sep !== -1) {
      topicPart = basis.slice(sep + 1).trim();
    }

    var owner = marketOwnerWord();
    var line = topicPart
      ? '我照着你关注的 <strong>' + topicPart + '</strong> 挑的，看看有没有能用的'
      : basis;

    if (owner === '作者') {
      line = topicPart
        ? '先拿我自己的收藏给你垫个底：<strong>' + topicPart + '</strong>。登录之后换成你自己的'
        : basis;
    }

    zhihuMarketNote.appendChild(createKanshanCoach({
      text: line,
      figure: 'guide',
      motion: 'breathe'
    }));
  }

  // demo 说明已经并进看山气泡，这行旧小字不再单独显示
  zhihuMarketDemoNote.hidden = true;
}

// 点「← 返回推荐」：用缓存恢复，不重复请求
function restoreMarketView() {
  if (marketState === 'ready' && marketEntries.length > 0) {
    renderMarketList(marketEntries, marketTopics);
    return;
  }

  if (marketState === 'hot') {
    showMarketHotFallback();
    return;
  }

  loadZhihuMarket();
}

function renderMarketList(items, topics) {
  marketEntries = items;
  marketTopics = topics;
  marketState = 'ready';

  setMarketTitle('📚 为你挑的素材', false);
  setMarketNotes(
    '根据' + marketOwnerWord() + '在知乎的关注方向挑的：' + topics.join(' · '),
    true
  );
  zhihuMarketList.innerHTML = '';

  items.forEach(function (entry) {
    zhihuMarketList.appendChild(createMarketCard(entry));
  });

  setZhihuFeedStatus('为你挑到 ' + items.length + ' 条素材，点「存进暗格」收下', 'ok');
}

// 降级：两类信号都读不到，或按方向搜不到内容 → 左栏回退热榜
async function showMarketHotFallback() {
  marketState = 'hot';
  marketEntries = [];
  marketTopics = [];

  setMarketTitle('🔥 今天大家在聊', false);
  setMarketNotes('', false);
  renderNotice(zhihuMarketList, '正在加载热榜…');
  setZhihuFeedStatus('', '');

  try {
    const data = await requestZhihuOpenApi('/content/hot_list', { Limit: '10' });

    if (!data || data.Code !== 0) {
      renderNotice(zhihuMarketList, zhihuErrorText(data && data.Code));
      return;
    }

    const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];
    zhihuMarketList.innerHTML = '';

    items.forEach(function (item) {
      if (item && typeof item.Title === 'string') {
        zhihuMarketList.appendChild(createHotItem(item));
      }
    });

    if (items.length === 0) {
      renderNotice(zhihuMarketList, '热榜暂时是空的，稍后再看看');
    }
  } catch (error) {
    renderNotice(zhihuMarketList, '加载失败，稍后再试');
  }
}

// ===== 知乎 OAuth 状态（由 oauth-client.js 写入）=====
// 未连接时：素材来自作者的关注方向（演示版兜底）
// 已连接时：素材来自访客自己的公开收藏与创作，文案随之切换
window.NN_OAUTH = window.NN_OAUTH || { authorized: false, name: null };

function marketOwnerWord() {
  return (window.NN_OAUTH && window.NN_OAUTH.authorized) ? '你' : '作者';
}

async function loadZhihuMarket() {
  if (!getZhihuKey() && !useBackendZhihu()) {
    setZhihuFeedStatus('请先在设置里填入知乎 Access Secret', 'error');
    return;
  }

  setMarketTitle('📚 为你挑的素材', false);
  setMarketNotes('正在根据' + marketOwnerWord() + '的关注方向挑素材…', false);
  renderNotice(zhihuMarketList, '正在根据' + marketOwnerWord() + '的关注方向挑素材…');
  setZhihuFeedStatus('', '');

  // 1) 读两类信号，只取标题（仅在内存里用于归纳）
  const favTitles = await readFavoriteTitles();
  const ownTitles = await readOwnContentTitles();
  const titles = [];

  favTitles.concat(ownTitles).forEach(function (title) {
    if (titles.indexOf(title) === -1) {
      titles.push(title);
    }
  });

  // 2) 两类都读不到：回退热榜
  if (titles.length === 0) {
    await showMarketHotFallback();
    return;
  }

  // 3) 让 DeepSeek 归纳兴趣方向
  setZhihuFeedStatus('正在归纳' + marketOwnerWord() + '的关注方向…', '');

  const topics = await extractInterestTopics(titles.slice(0, 20));

  if (topics.length === 0) {
    await showMarketHotFallback();
    return;
  }

  // 4) 按方向搜知乎上别人的内容
  setZhihuFeedStatus('正在根据关注方向找相关素材…', '');

  const entries = await searchMarketByTopics(topics);

  if (entries.length === 0) {
    await showMarketHotFallback();
    return;
  }

  renderMarketList(entries, topics);
}

// 加载热榜（右栏，10 条）
async function loadZhihuHotList() {
  if (!getZhihuKey() && !useBackendZhihu()) {
    renderNotice(zhihuHotList, '请先在设置里填入知乎 Access Secret');
    return;
  }

  renderNotice(zhihuHotList, '正在加载热榜…');

  try {
    const data = await requestZhihuOpenApi('/content/hot_list', { Limit: '10' });

    if (!data || data.Code !== 0) {
      renderNotice(zhihuHotList, zhihuErrorText(data && data.Code));
      return;
    }

    const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];
    renderHotList(items);

    if (items.length === 0) {
      renderNotice(zhihuHotList, '热榜暂时是空的，稍后再看看');
    }
  } catch (error) {
    renderNotice(zhihuHotList, '加载失败，稍后再试');
  }
}

// 搜索
// 用关键词搜真实回答（热榜点击也走这里）
async function searchZhihuByQuery(query, options) {
  const opts = options || {};

  if (zhihuSearching) {
    return;
  }

  if (!getZhihuKey() && !useBackendZhihu()) {
    setZhihuFeedStatus('请先在设置里填入知乎 Access Secret', 'error');
    return;
  }

  const keyword = String(query || '').trim();

  if (!keyword) {
    setZhihuFeedStatus('先写个关键词再搜', 'error');
    if (!opts.fromHot) {
      zhihuSearchInput.focus();
    }
    return;
  }

  zhihuSearching = true;
  zhihuSearchButton.classList.add('is-busy');
  // 搜索结果显示在左栏，并出现「返回推荐」
  setMarketTitle('🔍 搜索结果', true);
  setMarketNotes('', false);
  renderNotice(zhihuMarketList, opts.fromHot ? '正在找这个问题下的回答…' : '正在搜索…');
  setZhihuFeedStatus('', '');

  try {
    const data = await requestZhihuOpenApi('/content/zhihu_search', {
      Query: keyword,
      Count: opts.count || '10'
    });

    if (!data || data.Code !== 0) {
      setZhihuFeedStatus(zhihuErrorText(data && data.Code), 'error');
      renderNotice(zhihuMarketList, '搜索失败，稍后再试');
      return;
    }

    const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];

    if (items.length === 0) {
      setZhihuFeedStatus('没搜到相关内容，换个关键词试试', 'error');
      renderNotice(zhihuMarketList, '没搜到相关内容，换个关键词试试');
      return;
    }

    renderAnswerList(items);
    setZhihuFeedStatus('找到 ' + items.length + ' 条回答，点一条开始读', 'ok');
  } catch (error) {
    setZhihuFeedStatus('加载失败，稍后再试', 'error');
    renderNotice(zhihuMarketList, '搜索失败，稍后再试');
  } finally {
    zhihuSearching = false;
    zhihuSearchButton.classList.remove('is-busy');
  }
}

// 搜索按钮 / 回车
function searchZhihu() {
  const query = zhihuSearchInput.value.trim();

  if (!query) {
    setZhihuFeedStatus('先写个关键词再搜', 'error');
    zhihuSearchInput.focus();
    return;
  }

  searchZhihuByQuery(query);
}

// 打开一篇内容到阅读区
function openZhihuArticle(article) {
  currentArticle = article;
  pendingSelection = null;
  hideSelectPopover();

  zhihuReaderTitle.textContent = article.title || '(无标题)';

  // 作者 / 赞数：有才显示
  const metaParts = [];

  if (article.author) {
    metaParts.push(article.author);
  }

  if (typeof article.votes === 'number') {
    metaParts.push(article.votes + ' 赞');
  }

  zhihuReaderMeta.textContent = metaParts.join(' · ');
  zhihuReaderMeta.hidden = metaParts.length === 0;

  // 正文完整显示、不截断；标签去掉后按纯文本拆段
  zhihuReaderBody.innerHTML = '';

  stripHtmlText(article.contentText).split(/\n+/).forEach(function (block) {
    const text = block.trim();

    if (!text) {
      return;
    }

    const pEl = document.createElement('p');
    pEl.textContent = text;
    zhihuReaderBody.appendChild(pEl);
  });

  // 外链只认 http/https
  if (article.url && /^https?:\/\//i.test(article.url)) {
    zhihuReaderLink.href = article.url;
    zhihuReaderLink.hidden = false;
  } else {
    zhihuReaderLink.hidden = true;
  }

  zhihuReader.hidden = false;
  zhihuView.classList.add('is-reading');
  zhihuReaderBody.parentElement.scrollTop = 0;
}

// 退出阅读态，回到素材列表。
// 列表 DOM 一直都在，只是被 .is-reading 隐藏，移除类名即可恢复，无需重新请求。
function closeZhihuReader() {
  zhihuReader.hidden = true;
  zhihuView.classList.remove('is-reading');
  currentArticle = null;
  pendingSelection = null;
  hideSelectPopover();
}

// 浮层：藏在选区下方，别挡住选中的字
function showSelectPopover(rect) {
  selectPopover.hidden = false;
  selectPopoverActions.hidden = false;
  selectPopoverNote.hidden = true;
  selectNoteInput.value = '';

  const width = selectPopover.offsetWidth;
  const height = selectPopover.offsetHeight;

  let left = rect.left + rect.width / 2 - width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));

  let top = rect.bottom + 8;

  // 下方放不下就放到选区上方
  if (top + height > window.innerHeight - 8) {
    top = Math.max(8, rect.top - height - 8);
  }

  selectPopover.style.left = left + 'px';
  selectPopover.style.top = top + 'px';
}

function hideSelectPopover() {
  selectPopover.hidden = true;
  selectPopoverActions.hidden = false;
  selectPopoverNote.hidden = true;
  selectNoteInput.value = '';
}

// 鼠标在正文里松开：拿到选区、弹浮层
function handleReaderSelection() {
  const selection = window.getSelection();

  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    hideSelectPopover();
    return;
  }

  const range = selection.getRangeAt(0);

  // 选区必须落在正文里
  if (!zhihuReaderBody.contains(range.commonAncestorContainer)) {
    hideSelectPopover();
    return;
  }

  const text = selection.toString().trim();

  if (!text) {
    hideSelectPopover();
    return;
  }

  pendingSelection = {
    text: text,
    range: range.cloneRange()
  };

  showSelectPopover(range.getBoundingClientRect());
}

// 已采集的句子加浅色高亮（只在当前阅读期间有效）
function highlightPendingSelection() {
  if (!pendingSelection) {
    return;
  }

  try {
    const markEl = document.createElement('mark');
    markEl.className = 'reader-mark';
    markEl.appendChild(pendingSelection.range.extractContents());
    pendingSelection.range.insertNode(markEl);
  } catch (error) {
    // 跨段落的复杂选区可能插不进去，跳过高亮，不影响已存入
  }
}

// 把选中的话存进暗格（走现有 addFragment，照常分类）
function savePendingSelection(note) {
  if (!pendingSelection) {
    showToast('先划选一句话');
    return;
  }

  const fragment = addFragment(
    pendingSelection.text,
    note || '',
    'zhihu-reader',
    undefined,
    {
      title: currentArticle ? currentArticle.title : '',
      url: currentArticle ? currentArticle.url : ''
    }
  );

  if (!fragment) {
    showToast('没选到文字，再选一次');
    return;
  }

  highlightPendingSelection();

  hideSelectPopover();
  pendingSelection = null;

  const selection = window.getSelection();
  if (selection) {
    selection.removeAllRanges();
  }

  showToast('已存进暗格');
}

// ============================================================
// 知乎上也在聊：按碎片找相关内容，按对创作的作用分四类
// ============================================================
const INSPIRE_CATS = [
  { key: 'fact', label: '📊 可以引用的事实' },
  { key: 'experience', label: '📖 别人的亲身经历' },
  { key: 'similar', label: '💭 和你相近的想法' },
  { key: 'angle', label: '⚡ 另一个角度' }
];

// 结果上限：两条短语各 8 条，合并后最多留这么多
const INSPIRE_MAX_ANSWERS = 12;

// 退回用：最长那条碎片的前 15 个字
function longestFragmentLead(list) {
  let longest = '';

  list.forEach(function (fragment) {
    const text = (fragment.text || '').trim();

    if (text.length > longest.length) {
      longest = text;
    }
  });

  return longest.slice(0, 15);
}

// 第一步：读指定格子的碎片，提炼 1-2 个搜索短语；失败就退回最长碎片的前 15 字
async function extractInspirePhrases(list, kindName) {
  const fallback = longestFragmentLead(list);

  if (!getApiKey() && !useBackendAI()) {
    return [fallback];
  }

  const kindHint = kindName
    ? '这些碎片都属于「' + kindName + '」这一类，提炼短语时要偏向能找到同类内容（例如「经历」就找别人的亲身经历，「事实」就找可引用的事实）。'
    : '';

  const systemPrompt = [
    '你在帮一位正在写东西的人找知乎上的相关内容。',
    '',
    '要求：',
    '1. 读这些碎片，提炼 1 到 2 个能代表他关注点的知乎搜索短语；',
    '2. 短语要具体，能精准定位这些碎片在聊的主题，不要用宽泛大类词；',
    '3. 短语之间不重复，各自覆盖不同的具体点；',
    '4. 严格返回 JSON 数组，例如 ["短语1","短语2"]，不要解释、不要输出别的内容。',
    kindHint
  ].filter(function (line) {
    return line;
  }).join('\n');

  const content = await postDeepSeek([
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: '碎片：\n' + list.map(function (fragment, index) {
        return (index + 1) + '. ' + fragment.text;
      }).join('\n') + '\n\n只返回 JSON 数组。'
    }
  ], 200, PHRASE_TIMEOUT_MS);

  const parsed = JSON.parse(stripCodeFence(content));

  if (!Array.isArray(parsed)) {
    throw new Error('短语不是数组');
  }

  const phrases = parsed
    .filter(function (item) {
      return typeof item === 'string';
    })
    .map(function (item) {
      return item.trim();
    })
    .filter(function (item) {
      return item.length > 0;
    })
    .slice(0, 2);

  if (phrases.length === 0) {
    throw new Error('没有提炼出短语');
  }

  return phrases;
}

// 第二步之一：用短语查知乎，只留 Answer，按 Url 去重
async function fetchInspireAnswers(phrases) {
  const answers = [];
  const seenUrls = {};

  for (let index = 0; index < phrases.length; index += 1) {
    let data;

    try {
      data = await requestZhihuOpenApi('/content/zhihu_search', {
        Query: phrases[index],
        Count: '8'
      });
    } catch (error) {
      throw new Error('加载失败');
    }

    if (!data || data.Code !== 0) {
      throw new Error(zhihuErrorText(data && data.Code));
    }

    const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];

    items.forEach(function (item) {
      if (answers.length >= INSPIRE_MAX_ANSWERS) {
        return;
      }

      if (!item || item.ContentType !== 'Answer') {
        return;
      }

      const url = typeof item.Url === 'string' ? item.Url.trim() : '';

      if (!url || seenUrls[url]) {
        return;
      }

      const contentText = stripHtmlText(item.ContentText);

      if (!contentText) {
        return;
      }

      seenUrls[url] = true;

      answers.push({
        title: typeof item.Title === 'string' ? item.Title : '',
        url: url,
        contentText: contentText,
        author: typeof item.AuthorName === 'string' ? item.AuthorName : '',
        // 前端不展示赞数、也不做排名，这里不取 VoteUpCount
        cat: '',
        brief: ''
      });
    });
  }

  return answers;
}

// 第二步之二：让 DeepSeek 给每条回答归类 + 一句话摘要
async function classifyInspireAnswers(list, answers) {
  const systemPrompt = [
    '你在帮一位正在写东西的人整理知乎上的真实回答。',
    '',
    '下面有他的碎片，以及一些知乎回答（编号从 0 开始）。请把每条回答按「对创作的作用」归到四类之一：',
    '- fact：可以引用的事实（有数据、有具体事实）',
    '- experience：别人的亲身经历（第一人称经历）',
    '- similar：和你相近的想法（和这些碎片观点相近，能给共鸣）',
    '- angle：另一个角度（和这些碎片不同的视角，拓宽思路）',
    '',
    '同时给每条写一句话摘要（这条在讲什么，20 字内）。',
    '只描述内容与作用，不评判对错、不比较热度、不推荐该发哪条、不说「已经有人写过」。',
    '严格返回 JSON 数组，例如 [{"index":0,"cat":"fact","brief":"摘要"}]，不要解释、不要输出别的内容。'
  ].join('\n');

  const answerLines = answers.map(function (answer, index) {
    return index + '. 作者：' + (answer.author || '匿名用户') + '\n正文：' +
      clipText(answer.contentText, 500);
  }).join('\n\n');

  const content = await postDeepSeek([
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: '碎片：\n' + list.map(function (fragment, index) {
        return (index + 1) + '. ' + fragment.text;
      }).join('\n') + '\n\n回答：\n' + answerLines + '\n\n只返回 JSON 数组。'
    }
  ], 700, ANNOTATE_TIMEOUT_MS);

  const parsed = JSON.parse(stripCodeFence(content));

  if (!Array.isArray(parsed)) {
    throw new Error('分类不是数组');
  }

  const validCats = {};
  INSPIRE_CATS.forEach(function (cat) {
    validCats[cat.key] = true;
  });

  const map = {};

  parsed.forEach(function (item) {
    if (!item || typeof item !== 'object') {
      return;
    }

    const index = item.index;
    const cat = typeof item.cat === 'string' ? item.cat.trim() : '';
    const brief = typeof item.brief === 'string' ? item.brief.trim() : '';

    if (typeof index !== 'number' || !answers[index] || !validCats[cat]) {
      return;
    }

    map[index] = { cat: cat, brief: brief };
  });

  return map;
}

// 渲染四类分组
function renderInspireGroups(answers, containerEl) {
  containerEl.innerHTML = '';

  let shown = 0;

  INSPIRE_CATS.forEach(function (cat) {
    const groupAnswers = answers.filter(function (answer) {
      return answer.cat === cat.key;
    });

    if (groupAnswers.length === 0) {
      return;
    }

    const groupEl = document.createElement('section');
    groupEl.className = 'inspire-group';

    const titleEl = document.createElement('h4');
    titleEl.className = 'inspire-group-title';
    titleEl.textContent = cat.label;
    groupEl.appendChild(titleEl);

    groupAnswers.forEach(function (answer) {
      const cardEl = document.createElement('article');
      cardEl.className = 'inspire-card';

      const briefEl = document.createElement('p');
      briefEl.className = 'inspire-brief';
      briefEl.textContent = answer.brief || clipText(answer.contentText, 40);
      cardEl.appendChild(briefEl);

      const metaEl = document.createElement('p');
      metaEl.className = 'inspire-meta';
      metaEl.textContent = answer.author || '匿名用户';
      cardEl.appendChild(metaEl);

      const actionsEl = document.createElement('div');
      actionsEl.className = 'inspire-actions';

      const saveEl = document.createElement('button');
      saveEl.type = 'button';
      saveEl.className = 'inspire-save';
      saveEl.textContent = '存进暗格';
      saveEl.addEventListener('click', function () {
        saveInspireAnswer(answer, saveEl);
      });
      actionsEl.appendChild(saveEl);

      // 外链只认 http/https
      if (/^https?:\/\//i.test(answer.url)) {
        const linkEl = document.createElement('a');
        linkEl.className = 'inspire-link';
        linkEl.textContent = '读原文 ↗';
        linkEl.href = answer.url;
        linkEl.target = '_blank';
        linkEl.rel = 'noopener';
        actionsEl.appendChild(linkEl);
      }

      cardEl.appendChild(actionsEl);
      groupEl.appendChild(cardEl);
      shown += 1;
    });

    containerEl.appendChild(groupEl);
  });

  return shown;
}

// 存一条知乎回答进暗格：正文用一句话摘要，带上 url 溯源
function saveInspireAnswer(answer, buttonEl) {
  const text = (answer.brief || '').trim() || clipText(answer.contentText, 40);

  const fragment = addFragment(text, '', 'zhihu-inspire', undefined, {
    url: answer.url || '',
    title: answer.title || ''
  });

  if (!fragment) {
    showToast('这条没内容可存');
    return;
  }

  buttonEl.disabled = true;
  buttonEl.textContent = '已存入';
  showToast('已存进暗格');
}

// ============================================================
// notenest 认识你：读作者本人历史 + 身份抽象
// ============================================================
// 当前用户上下文：统一提供「当前用户是谁、怎么读他的历史内容」
// 现在只有一种实现：用 localStorage 里的知乎 Access Secret 读本人数据。
// TODO: 接入 OAuth 后，这里改成返回登录用户的身份和 token，其余调用方代码不用改。
// 最近一次读历史拿到的 Code，只用于诊断日志（不涉及密钥）
let lastHistoryCode = null;

function getCurrentUserContext() {
  // 安全版：凭据由服务端持有，前端只判断后端能力是否可用
  const accessSecret = useBackendZhihu();

  return {
    mode: 'backend-proxy',

    // 读本人最近的内容；能力不可用时安静返回空数组
    fetchHistory: async function () {
      if (!accessSecret) {
        lastHistoryCode = null;
        return [];
      }

      const data = await requestZhihuOpenApi('/user/contents', {
        ContentType: 'all',
        Limit: '10'
      });

      lastHistoryCode = data && data.Code !== undefined ? data.Code : null;

      if (!data || data.Code !== 0) {
        throw new Error(zhihuErrorText(data && data.Code));
      }

      const items = data.Data && Array.isArray(data.Data.Items) ? data.Data.Items : [];

      return items
        .filter(function (item) {
          return item && typeof item.Title === 'string';
        })
        .map(function (item) {
          return {
            title: item.Title,
            summary: typeof item.Summary === 'string' ? item.Summary : '',
            contentType: typeof item.ContentType === 'string' ? item.ContentType : '',
            url: typeof item.Url === 'string' ? item.Url : ''
          };
        });
    }
  };
}

// 同一次会话只请求一次
let myHistoryCache = null;
let myHistoryPromise = null;

// 本次会话是否已经自动读过（切到草稿自检页时只自动读一次）
let myHistoryAutoTried = false;

async function loadMyHistory() {
  const hasKey = useBackendZhihu();

  // 知乎能力不可用：安静跳过，不报错、不缓存
  if (!hasKey) {
    console.log('[notenest] 知乎可用=' + hasKey + ' | Code=- | 条数=0');
    return [];
  }

  if (myHistoryCache) {
    return myHistoryCache;
  }

  if (myHistoryPromise) {
    return myHistoryPromise;
  }

  myHistoryPromise = (async function () {
    try {
      const context = getCurrentUserContext();
      const history = await context.fetchHistory();

      // 临时诊断日志：只打印有没有 key、接口 Code、读到几条
      console.log('[notenest] 知乎key=' + hasKey + ' | Code=' + lastHistoryCode +
        ' | 条数=' + history.length);

      if (Array.isArray(history) && history.length > 0) {
        myHistoryCache = history;
      }

      return Array.isArray(history) ? history : [];
    } catch (error) {
      // 读失败不影响自检，只是没有「认识你」的能力
      console.log('[notenest] 知乎key=' + hasKey + ' | Code=' + lastHistoryCode + ' | 条数=0');
      return [];
    } finally {
      myHistoryPromise = null;
    }
  })();

  return myHistoryPromise;
}

// 切到草稿自检页时调用：本次会话还没自动读过，就后台静默读一次
function ensureHistoryLoaded() {
  if (myHistoryAutoTried) {
    return;
  }

  myHistoryAutoTried = true;

  loadMyHistory().then(function (history) {
    updateHistoryNote(history);
  });
}

// 把历史整理成 system 提示词的一段；没有历史就返回空串
function buildHistoryPromptBlock(history) {
  if (!Array.isArray(history) || history.length === 0) {
    return '';
  }

  const lines = history.map(function (item, index) {
    return (index + 1) + '. 《' + item.title + '》' + (item.summary ? '：' + clipText(item.summary, 120) : '');
  }).join('\n');

  return '\n\n下面是作者以前发布过的内容（标题+摘要），是他本人的旧作：\n' + lines +
    '\n\n在质疑这篇草稿时，请【务必】先对照上面这些旧作：\n' +
    '1. 如果草稿主题和某篇旧作相关，明确指出关联，例如「这和你那篇《XX》里的看法一脉相承」「这次你的态度比《XX》里更鲜明了」；\n' +
    '2. 如果草稿里的观点，作者以前表达过类似或相反的，点出来；\n' +
    '3. 如果确实没有任何相关旧作，就在质疑里说明「这是你一个较新的话题方向」。\n' +
    '标题信息不足时也要尽量用标题判断主题是否相关；摘要很短就用标题判断，不要因此跳过这一步。\n' +
    '把上面这一步的结论写进 JSON 的 historyNotes 数组（1 条即可，用《标题》指代旧作），再照常做分级质疑（⚠ / ? / ✎）。\n' +
    '关联要自然、依据要具体，不要硬扯；仍然不代写、不评判观点对错，判断权在作者自己手里。';
}

// 界面提示：读到几篇就显示几篇，没读到就不显示
function updateHistoryNote(history) {
  if (!reviewHistoryNote) {
    return;
  }

  if (!Array.isArray(history) || history.length === 0) {
    reviewHistoryNote.hidden = true;
    reviewHistoryNote.textContent = '';
    return;
  }

  reviewHistoryNote.textContent = '✓ notenest 已读过你 ' + history.length + ' 篇旧作，会结合你的风格来看';
  reviewHistoryNote.hidden = false;
}

// ============================================================
// 视图切换 / 设置
// ============================================================
function switchView(viewName) {
  const isReview = viewName === 'review';
  const isZhihu = viewName === 'zhihu';

  tabZhihu.classList.toggle('is-active', isZhihu);
  tabFragments.classList.toggle('is-active', !isZhihu && !isReview);
  tabReview.classList.toggle('is-active', isReview);

  zhihuView.hidden = !isZhihu;
  fragmentsView.hidden = isZhihu || isReview;
  panelFooter.hidden = isReview;
  countEl.hidden = isZhihu || isReview;
  reviewView.hidden = !isReview;

  // 进草稿自检时先把对话窗摆好（没消息时显示安静的空状态）
  if (isReview) {
    renderChat();
  }

  // 切页时收起划选浮层，别留在屏幕上
  if (typeof hideSelectPopover === 'function') {
    hideSelectPopover();
  }
}

// 安全版：能力由服务端提供，状态恒为就绪，不再依赖用户填写密钥
function updateAIStatus() {
  if (settingsStatus) {
    settingsStatus.textContent = '✅ AI 能力已就绪';
    settingsStatus.classList.add('is-enabled');
  }

  if (zhihuStatus) {
    zhihuStatus.textContent = '✅ 知乎素材已就绪';
    zhihuStatus.classList.add('is-enabled');
  }
}

// ============================================================
// 事件绑定
// ============================================================
quickSave.addEventListener('click', saveQuickInput);

// 点「清空暗格」：先确认，确认后才清空
clearButton.addEventListener('click', function () {
  if (!confirm('确定要清空暗格吗？清空后无法恢复。')) {
    return;
  }
  // 清空等于全删，全部记墓碑，否则插件一推又全回来
  fragments.forEach(function (fragment) {
    markDeleted(fragment.id);
  });
  fragments = [];
  Object.keys(adviceState).forEach(function (key) {
    delete adviceState[key];
  });
  commit();
});

settingsButton.addEventListener('click', function () {
  settingsPanel.classList.toggle('is-open');
});

// ===== 导入：读插件导出的 JSON，把碎片合并进暗格 =====
// 点「导入」打开文件选择框（只接受 .json）
importButton.addEventListener('click', function () {
  importInput.click();
});

// 选好文件后读取内容，读完把 input 清空，方便下次选同一个文件
importInput.addEventListener('change', function () {
  const file = importInput.files && importInput.files[0];
  importInput.value = '';

  if (!file) {
    return;
  }

  const reader = new FileReader();

  reader.onload = function () {
    handleImportText(String(reader.result || ''));
  };

  reader.onerror = function () {
    alert('这个文件读不懂，请选择插件导出的 JSON 文件');
  };

  reader.readAsText(file);
});

// 处理导入文件的内容：先解析，再交给 importFragments 校验合并
function handleImportText(raw) {
  let data;

  try {
    data = JSON.parse(raw);
  } catch (error) {
    alert('这个文件读不懂，请选择插件导出的 JSON 文件');
    return;
  }

  importFragments(data, { silent: false });
}

// 校验 + 按 id 去重 + 合并 + 重新渲染
// options.silent 为 true：不弹 confirm、直接导入，用轻提示告知结果（插件同步用）
// options.silent 为 false：保持文件导入的行为（先 confirm 再导入）
// options.quiet 为 true：自动同步专用 —— 没有新碎片时完全不提示，
//   否则每次打开页面都会弹一句「同步 0 条」，反而打扰
function importFragments(data, options) {
  const silent = !!(options && options.silent);
  const quiet = !!(options && options.quiet);

  // ---- 校验：字段一律不盲信 ----
  if (!data || typeof data !== 'object' || data.app !== 'first-reader') {
    if (silent) {
      console.warn('[notenest] 同步数据不是 notenest 的导出格式，已忽略');
      return;
    }
    alert('这不是 notenest 的导出文件');
    return;
  }

  if (!Array.isArray(data.fragments)) {
    if (silent) {
      console.warn('[notenest] 同步数据里的 fragments 不是数组，已忽略');
      return;
    }
    alert('文件格式不对：fragments 不是数组');
    return;
  }

  // 暗格里已有的 id；文件内部重复的 id 也只导一次
  const existingIds = {};
  fragments.forEach(function (fragment) {
    if (fragment && fragment.id !== undefined && fragment.id !== null) {
      existingIds[String(fragment.id)] = true;
    }
  });

  const fresh = [];
  let skipped = 0;

  // 网页里删过的 id 不再导回来（插件重推时靠这个挡住）
  const deletedSet = {};
  loadDeletedIds().forEach(function (id) {
    deletedSet[String(id)] = true;
  });

  data.fragments.forEach(function (item) {
    if (!item || typeof item !== 'object') {
      return;
    }

    const id = item.id;

    // 没有 id 就没法去重，跳过
    if (id === undefined || id === null || id === '') {
      skipped += 1;
      return;
    }

    // 删过的就别再进来了
    if (deletedSet[String(id)]) {
      skipped += 1;
      return;
    }

    const idKey = String(id);

    if (existingIds[idKey]) {
      skipped += 1;
      return;
    }

    existingIds[idKey] = true;

    // 原样保留整条碎片：kind / url / title / note / createdAt 等一个都不改，
    // 也不重新分类
    fresh.push(item);
  });

  if (fresh.length === 0) {
    if (quiet) {
      return;
    }
    if (silent) {
      showToast('已从插件同步 0 条碎片（跳过 ' + skipped + ' 条已存在的）');
      return;
    }
    alert('发现 0 条新碎片（跳过 ' + skipped + ' 条已存在的）');
    return;
  }

  // 文件导入先问一句；插件同步属于用户主动发起的操作，直接导入
  if (!silent) {
    if (!confirm('发现 ' + fresh.length + ' 条新碎片，导入吗？（跳过 ' + skipped + ' 条已存在的）')) {
      return;
    }
  }

  // 新碎片放前面；渲染时仍按 createdAt 排序
  fragments = fresh.concat(fragments);
  commit();

  if (silent) {
    if (quiet) {
      showToast('已自动同步 ' + fresh.length + ' 条来自插件的碎片');
    } else {
      showToast('已从插件同步 ' + fresh.length + ' 条碎片（跳过 ' + skipped + ' 条已存在的）');
    }
  } else {
    alert('导入成功：新增 ' + fresh.length + ' 条');
  }
}

// ===== 接收插件同步 =====
// 插件用 window.postMessage 把导出格式的数据发过来：{ type: 'first-reader-sync', data: {...} }
window.addEventListener('message', function (event) {
  const message = event.data;

  // 只认「对象 + type 对得上」的消息，其他一律忽略
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      message.type !== 'first-reader-sync') {
    return;
  }

  const payload = message.data;

  // 来自插件（另一个世界）的数据不能盲信：app 和 fragments 都要校验
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      payload.app !== 'first-reader' || !Array.isArray(payload.fragments)) {
    console.warn('[notenest] 收到的同步消息格式不对，已忽略：', message);
    return;
  }

  // auto 为 true 表示插件桥自动推送（用户没点任何按钮）
  importFragments(payload, { silent: true, quiet: message.auto === true });
});

// 安全版：不再有「保存密钥」按钮。
// 顺手清掉早期版本可能残留在浏览器里的旧密钥，避免本机留痕。
try {
  localStorage.removeItem(STORAGE_API_KEY);
  localStorage.removeItem(STORAGE_ZHIHU_KEY);
} catch (error) {
  /* 清理失败不影响使用 */
}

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

tabZhihu.addEventListener('click', function () {
  switchView('zhihu');
});

tabFragments.addEventListener('click', function () {
  switchView('fragments');
});
tabReview.addEventListener('click', function () {
  switchView('review');
  // 一进草稿自检页就后台读旧作，读到立刻显示提示，不用等点挑刺
  ensureHistoryLoaded();
});

// ===== 逛知乎：入口与阅读区交互 =====
zhihuSearchButton.addEventListener('click', searchZhihu);

// 左栏「← 返回推荐」
zhihuBackButton.addEventListener('click', restoreMarketView);

// 阅读区「← 返回素材列表」
zhihuReaderBack.addEventListener('click', closeZhihuReader);

zhihuSearchInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') {
    searchZhihu();
  }
});

// 在正文里划选后松开鼠标 → 弹浮层（也监听键盘选择）
zhihuReaderBody.addEventListener('mouseup', handleReaderSelection);
zhihuReaderBody.addEventListener('keyup', handleReaderSelection);

// 点浮层以外的地方就收起
document.addEventListener('mousedown', function (event) {
  if (!selectPopover.hidden && !selectPopover.contains(event.target)) {
    hideSelectPopover();
  }
});

// 阅读区滚动时浮层位置会失效，直接收起
zhihuReaderBody.parentElement.addEventListener('scroll', function () {
  if (!selectPopover.hidden) {
    hideSelectPopover();
  }
});

// 浮层按钮：直接存 / 写一句再存
selectSaveButton.addEventListener('click', function () {
  savePendingSelection('');
});

selectNoteButton.addEventListener('click', function () {
  selectPopoverActions.hidden = true;
  selectPopoverNote.hidden = false;
  selectNoteInput.focus();

  // 展开输入行后浮层变宽，重新夹一下，避免超出屏幕右边
  const rect = selectPopover.getBoundingClientRect();

  if (rect.right > window.innerWidth - 8) {
    selectPopover.style.left = Math.max(8, window.innerWidth - rect.width - 8) + 'px';
  }
});

selectNoteSave.addEventListener('click', function () {
  savePendingSelection(selectNoteInput.value);
});

selectNoteInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') {
    savePendingSelection(selectNoteInput.value);
  }
});

document.addEventListener('keydown', function (event) {
  if (event.key !== 'Escape') {
    return;
  }

  // 先关划选浮层；浮层已关时，Esc 再退出阅读态回到列表
  if (!selectPopover.hidden) {
    hideSelectPopover();
    return;
  }

  if (!zhihuReader.hidden) {
    closeZhihuReader();
  }
});

draftReviewButton.addEventListener('click', runDraftReview);

// 草稿区那条「就在下面这张纸上写」的引导：
// 用户开始打字就收起 —— 已经在写了，不用再教
(function () {
  var coachEl = document.querySelector('.ks-coach--draft');
  if (!coachEl || !draftInput) {
    return;
  }

  function syncDraftCoach() {
    var hasText = draftInput.value.trim().length > 0;
    coachEl.hidden = hasText;
    if (hasText) {
      hideRecheckCoach();
    }
  }

  draftInput.addEventListener('input', syncDraftCoach);
  syncDraftCoach();
})();

// 对话：点「发送」或回车，都发出一条回应
chatSend.addEventListener('click', sendChatMessage);
chatInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') {
    sendChatMessage();
  }
});

// 发到哪里：找真实知乎问题
recommendButton.addEventListener('click', requestZhihuRecommendations);

// 参考区的折叠 / 展开
referenceToggle.addEventListener('click', function () {
  const isCollapsed = !referenceBody.hidden;

  referenceBody.hidden = isCollapsed;
  referenceToggle.textContent = isCollapsed ? '▸ 展开参考区' : '▾ 收起参考区';
});

// 格子书页弹层 / 删除确认
const cellModalCloseButton = document.getElementById('cellModalClose');
const cellModalMask = document.querySelector('[data-cell-close]');
const confirmCancelButton = document.getElementById('confirmCancel');
const confirmOkButton = document.getElementById('confirmOk');
const confirmMask = document.querySelector('[data-confirm-cancel]');

if (cellModalCloseButton) {
  cellModalCloseButton.addEventListener('click', closeCellModal);
}

if (cellModalMask) {
  cellModalMask.addEventListener('click', closeCellModal);
}

if (confirmCancelButton) {
  confirmCancelButton.addEventListener('click', function () {
    closeConfirm(false);
  });
}

if (confirmOkButton) {
  confirmOkButton.addEventListener('click', function () {
    closeConfirm(true);
  });
}

if (confirmMask) {
  confirmMask.addEventListener('click', function () {
    closeConfirm(false);
  });
}

document.addEventListener('keydown', function (event) {
  if (event.key !== 'Escape') {
    return;
  }

  const confirmModal = document.getElementById('confirmModal');
  const cellModal = document.getElementById('cellModal');

  if (confirmModal && !confirmModal.hidden) {
    closeConfirm(false);
  } else if (cellModal && !cellModal.hidden) {
    closeCellModal();
  }
});

// ============================================================
// 草稿自动保留 + 手动清空（纯 localStorage，只存草稿正文）
// ============================================================
let draftSaveTimer = null;
let draftRestoreTimer = null;

function saveDraftToStorage() {
  try {
    if (draftInput.value.trim()) {
      localStorage.setItem(STORAGE_DRAFT, draftInput.value);
    } else {
      localStorage.removeItem(STORAGE_DRAFT);
    }
  } catch (error) {
    // localStorage 不可用 / 超出限额：静默跳过，不打断写作
  }
}

function scheduleDraftSave() {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
  }

  draftSaveTimer = setTimeout(function () {
    draftSaveTimer = null;
    saveDraftToStorage();
  }, 400);
}

function updateDraftClearButton() {
  if (draftClearButton) {
    draftClearButton.hidden = draftInput.value.trim() === '';
  }
}

function showDraftRestoreTip() {
  if (!draftRestoreTip) {
    return;
  }

  draftRestoreTip.hidden = false;
  draftRestoreTip.classList.remove('is-fading');

  if (draftRestoreTimer) {
    clearTimeout(draftRestoreTimer);
  }

  draftRestoreTimer = setTimeout(function () {
    draftRestoreTip.classList.add('is-fading');
    draftRestoreTimer = setTimeout(function () {
      draftRestoreTip.hidden = true;
      draftRestoreTip.classList.remove('is-fading');
      draftRestoreTimer = null;
    }, 600);
  }, 3000);
}

function restoreDraft() {
  let saved = '';

  try {
    saved = localStorage.getItem(STORAGE_DRAFT) || '';
  } catch (error) {
    saved = '';
  }

  if (saved && !draftInput.value) {
    draftInput.value = saved;
    showDraftRestoreTip();
  }

  updateDraftClearButton();
}

draftInput.addEventListener('input', function () {
  scheduleDraftSave();
  updateDraftClearButton();
});
draftInput.addEventListener('change', saveDraftToStorage);
draftInput.addEventListener('blur', saveDraftToStorage);

if (draftClearButton) {
  draftClearButton.addEventListener('click', function () {
    showConfirm('确定要清空这篇草稿吗？清空后无法恢复。', function () {
      draftInput.value = '';

      try {
        localStorage.removeItem(STORAGE_DRAFT);
      } catch (error) {
        // 忽略不可用的情况
      }

      if (draftSaveTimer) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
      }

      if (draftRestoreTip) {
        draftRestoreTip.hidden = true;
      }

      updateDraftClearButton();
    });
  });
}

restoreDraft();

// ============================================================
// 启动
// ============================================================
render(fragments);
updateAIStatus();

// 灵感集市是默认首屏：左栏读推荐，右栏始终显示热榜
switchView('zhihu');

// 素材来源的措辞取决于「是否已登录知乎」：登录了说「你」，没登录说「作者」。
// oauth-client.js 要先去服务端问一次状态，所以这里等它的 authready 再拉素材，
// 避免先用「作者」的口径渲染一遍再改口。
var marketStarted = false;

function startMarket() {
  if (marketStarted) {
    return;
  }
  marketStarted = true;
  loadZhihuMarket();
}

// 供授权完成后强制重拉（绕过上面的「只跑一次」保护）
window.reloadZhihuMarket = function () {
  marketStarted = true;
  loadZhihuMarket();
};

if (window.NN_OAUTH_READY) {
  startMarket();
} else {
  window.addEventListener('notenest:authready', startMarket, { once: true });
  // 兜底：状态接口异常时不能让左栏一直空着
  setTimeout(startMarket, 1500);
}

loadZhihuHotList();

// 打开页面时，把还停在「待归档」的碎片补一次分类
// 延迟 1.2 秒，避开首屏渲染与素材请求，不抢带宽
setTimeout(function () {
  repairUndecided();
}, 1200);
