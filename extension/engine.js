// ===== 关键词常量（以后想调整分类规则，改这里就行） =====
// 疑问类关键词
const QUESTION_KEYWORDS = [
  '为什么', '怎么', '如何', '是不是', '有没有', '吗', '呢', '？', '?'
];

// 第一人称经历类关键词
const EXPERIENCE_KEYWORDS = [
  '我', '当时', '那年', '我们', '亲身', '经历', '记得', '遇到过', '待过'
];

// 判断/观点类关键词
const OPINION_KEYWORDS = [
  '其实', '应该', '根本', '本质', '问题在于', '不是', '而是', '认为',
  '关键是', '显然', '未必'
];

// 客观事实类关键词（偏客观陈述：数据、历史、记录等）
const FACT_KEYWORDS = [
  '得过', '拿过', '获得', '曾经', '历史上', '数据显示', '根据', '统计',
  '年', '届', '第一', '纪录'
];

// 每命中一个关键词加的置信度（命中越多，置信度越高）
const CONFIDENCE_STEP = 0.3;

// 统计一段文字里命中了多少个关键词
function countKeywordHits(text, keywords) {
  let hits = 0;

  keywords.forEach(function (keyword) {
    // indexOf 返回 -1 表示没找到
    if (text.indexOf(keyword) !== -1) {
      hits = hits + 1;
    }
  });

  return hits;
}

// 根据命中的关键词数量和分类，算出最终的 kind 和 confidence
function buildResult(kind, hits) {
  // 置信度 = 命中数 × 0.3，最高 1；四舍五入到两位小数，避免 0.8999 这种小数
  let confidence = Math.round(hits * CONFIDENCE_STEP * 100) / 100;
  if (confidence > 1) {
    confidence = 1;
  }

  // 置信度低于 0.5 时，不管匹配到什么，一律算「未定」
  if (confidence < 0.5) {
    return { kind: 'undecided', confidence: confidence };
  }

  return { kind: kind, confidence: confidence };
}

// 只按关键词规则判断一段文字（内部使用）
// 优先级从上到下：疑问 → 观点 → 经历 → 事实 → 未定
function classifyTextByKeywords(content) {
  // 规则 1：疑问
  let hits = countKeywordHits(content, QUESTION_KEYWORDS);
  if (hits > 0) {
    return buildResult('question', hits);
  }

  // 规则 2：判断/观点（有明显判断词时优先归观点）
  hits = countKeywordHits(content, OPINION_KEYWORDS);
  if (hits > 0) {
    return buildResult('opinion', hits);
  }

  // 规则 3：第一人称经历
  hits = countKeywordHits(content, EXPERIENCE_KEYWORDS);
  if (hits > 0) {
    return buildResult('experience', hits);
  }

  // 规则 4：客观事实陈述
  hits = countKeywordHits(content, FACT_KEYWORDS);
  if (hits > 0) {
    return buildResult('fact', hits);
  }

  // 规则 5：都不匹配
  return { kind: 'undecided', confidence: 0 };
}

// 本地关键词规则分类（作为 AI 失败时的兜底）
// 返回 { kind, confidence, source }
// kind 只有五种：'question'（问题）/ 'experience'（经历）/ 'fact'（事实）/
//               'opinion'（观点）/ 'undecided'（未定）
// source 记录分类依据：'note'（附注）/ 'text'（原文）/ 'none'（无）
function classifyByRules(text, note) {
  // 防止传进来的是空值
  const noteText = (note || '').trim();
  const content = (text || '').trim();

  // 1. 用户写了附注：附注是用户自己的话，最能代表他的立场，优先用它判断
  if (noteText) {
    const noteResult = classifyTextByKeywords(noteText);
    if (noteResult.kind !== 'undecided') {
      return {
        kind: noteResult.kind,
        confidence: noteResult.confidence,
        source: 'note'
      };
    }
  }

  // 2. 没写附注，或附注判断为未定：再用划选的原文判断
  if (content) {
    const textResult = classifyTextByKeywords(content);
    if (textResult.kind !== 'undecided') {
      return {
        kind: textResult.kind,
        confidence: textResult.confidence,
        source: 'text'
      };
    }
  }

  // 3. 两者都判断不出来
  return { kind: 'undecided', confidence: 0, source: 'none' };
}

// ===== DeepSeek AI 分类 =====
// 从本地存储读取用户自己填的 DeepSeek key（代码里不写死任何 key）
function getDeepseekKey() {
  return new Promise(function (resolve) {
    chrome.storage.local.get({ deepseekKey: '' }, function (result) {
      resolve((result.deepseekKey || '').trim());
    });
  });
}

// 调用 AI 分类（真正的网络请求放在 background.js 里，
// 因为 content script 直接请求 api.deepseek.com 会被跨域拦截）
async function classifyByAI(text, note) {
  const apiKey = await getDeepseekKey();

  if (!apiKey) {
    throw new Error('没有填写 DeepSeek API Key');
  }

  // 交给后台 worker 发请求，等它把结果送回来
  const response = await chrome.runtime.sendMessage({
    type: 'classifyWithAI',
    text: text,
    note: note,
    apiKey: apiKey
  });

  // 后台返回失败（超时、网络错误、格式不对等）就抛出，交给外层回退
  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : 'AI 分类没有返回结果');
  }

  // 再校验一次类别，防止模型乱答
  const allowed = ['question', 'experience', 'fact', 'opinion', 'undecided'];
  if (allowed.indexOf(response.kind) === -1) {
    throw new Error('AI 返回的类别不合法');
  }

  // 置信度必须是 0 到 1 之间的数字
  let confidence = Number(response.confidence);
  if (!isFinite(confidence)) {
    confidence = 0;
  }
  if (confidence < 0) {
    confidence = 0;
  }
  if (confidence > 1) {
    confidence = 1;
  }

  return { kind: response.kind, confidence: confidence, source: 'ai' };
}

// 请求 AI 创作建议（复用同一把 key 和同一个后台请求链路）
// fragments 是某一主题组的碎片数组，返回恰好三条建议文字
async function requestWritingSuggestions(fragments) {
  const apiKey = await getDeepseekKey();

  if (!apiKey) {
    throw new Error('没有填写 DeepSeek API Key');
  }

  // 只把必要的字段发给后台（原话 + 附注 + 类型），不发多余信息
  const payload = fragments.map(function (fragment) {
    return {
      kind: fragment.kind,
      text: fragment.text,
      note: fragment.note || ''
    };
  });

  const response = await chrome.runtime.sendMessage({
    type: 'suggestWriting',
    fragments: payload,
    apiKey: apiKey
  });

  // 后台返回失败（超时、断网、格式不对等）就抛出，由面板显示错误
  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : 'AI 没有返回建议');
  }

  // 再校验一次：必须恰好三条非空文字
  const suggestions = response.suggestions;
  if (!Array.isArray(suggestions) || suggestions.length !== 3) {
    throw new Error('AI 返回的建议不是恰好三条');
  }

  const cleaned = suggestions.map(function (item) {
    return typeof item === 'string' ? item.trim() : '';
  });

  if (cleaned.some(function (item) { return !item; })) {
    throw new Error('AI 返回的建议格式不正确');
  }

  return cleaned;
}

// 请求 AI 草稿自检（复用同一把 key 和后台请求链路）
// 返回 { improvements, expression, questions, writing }
// previousDraft 是上一次检查时的草稿，用于让 AI 对比出「改好了什么」
async function requestDraftFeedback(draft, previousDraft) {
  const apiKey = await getDeepseekKey();

  if (!apiKey) {
    throw new Error('没有填写 DeepSeek API Key');
  }

  const response = await chrome.runtime.sendMessage({
    type: 'reviewDraft',
    draft: draft,
    previousDraft: previousDraft || '',
    apiKey: apiKey
  });

  // 后台失败（超时、断网、格式不对等）就抛出，由面板显示错误
  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : 'AI 没有返回检查结果');
  }

  // 再校验一次：四个字段按数组容错读取，缺失或空数组都不算错
  const result = response.result;
  if (!result || typeof result !== 'object') {
    throw new Error('AI 返回的检查结果格式不正确');
  }

  // 原始的 AI 文字也打一条，方便对照排查
  if (response.raw) {
    console.log('[灵感暗格] 草稿自检 AI 原始返回：', response.raw);
  }

  const keys = ['improvements', 'warnings', 'questions', 'textIssues'];
  const cleaned = {};

  keys.forEach(function (key) {
    const list = result[key];

    // 这一类缺失或为空 → 空数组（面板自动不显示）
    if (list === undefined || list === null) {
      cleaned[key] = [];
      return;
    }

    // 类型不对也尽量不崩：按空数组处理
    if (!Array.isArray(list)) {
      cleaned[key] = [];
      return;
    }

    cleaned[key] = list
      .filter(function (item) { return typeof item === 'string'; })
      .map(function (item) { return item.trim(); })
      .filter(function (item) { return item; })
      .slice(0, 5);
  });

  return cleaned;
}

// 草稿自检的后续对话：把草稿、第一轮结果和对话历史一起发给 AI
// 返回 AI 的一句回复（只会是追问 / 回应）
async function requestDraftChat(draft, review, history, message) {
  const apiKey = await getDeepseekKey();

  if (!apiKey) {
    throw new Error('没有填写 DeepSeek API Key');
  }

  const response = await chrome.runtime.sendMessage({
    type: 'draftChat',
    draft: draft,
    review: review,
    history: history,
    message: message,
    apiKey: apiKey
  });

  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : 'AI 没有回复');
  }

  if (typeof response.reply !== 'string' || !response.reply.trim()) {
    throw new Error('AI 返回的回复格式不正确');
  }

  return response.reply.trim();
}

// ===== 主题分组 =====
// 常见停用词：这些词不能代表主题，提取关键词前先去掉
// 长词排在前面，保证「我们」会先于「我」被去掉
const TOPIC_STOPWORDS = [
  '为什么', '什么', '怎么', '如何', '这么', '那么', '这样', '那样',
  '这种', '那种', '这个', '那个', '这些', '那些', '这里', '那里',
  '我们', '你们', '他们', '她们', '大家', '自己',
  '因为', '所以', '但是', '如果', '虽然', '然后', '而且',
  '可以', '可能', '已经', '就是', '还是', '真的', '非常',
  '觉得', '知道', '认为', '一个', '一些', '没有', '不是',
  '的', '了', '是', '在', '和', '吗', '呢', '吧', '啊', '呀', '哦',
  '也', '就', '都', '而', '与', '及', '着', '过', '被', '把', '让',
  '我', '你', '他', '她', '它', '们', '这', '那'
].sort(function (a, b) {
  return b.length - a.length; // 长的词优先匹配
});

// 把停用词拼成一个正则，方便一次性替换掉
const TOPIC_STOPWORD_REGEX = new RegExp(TOPIC_STOPWORDS.join('|'), 'g');

// 从一段文字里提取关键词集合
// 没有分词库，就用「相邻两个字」组成关键词（简单可行）
function extractTopicKeywords(text) {
  const keywords = new Set();

  // 转小写；标点、符号、空白统统换成空格
  let clean = (text || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ');

  // 去掉常见停用词（换成空格，避免把前后的字粘在一起）
  clean = clean.replace(TOPIC_STOPWORD_REGEX, ' ');

  const tokens = clean.split(/\s+/).filter(Boolean);

  tokens.forEach(function (token) {
    // 英文、数字整段保留（太短的不算）
    if (/^[a-z0-9]+$/.test(token)) {
      if (token.length >= 2) {
        keywords.add(token);
      }
      return;
    }

    // 中文只剩一个字时，就把这个字当关键词
    if (token.length === 1) {
      keywords.add(token);
      return;
    }

    // 中文用相邻两个字组成关键词，例如「通勤时间」→ 通勤 / 勤时 / 时间
    for (let i = 0; i < token.length - 1; i++) {
      keywords.add(token.substr(i, 2));
    }
  });

  return keywords;
}

// 判断两个关键词集合有没有交集（共享 1 个以上关键词）
function hasCommonKeyword(setA, setB) {
  // 遍历较小的集合，比较次数更少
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
// 思路：每条碎片提取关键词，谁和已有组共享关键词就进哪个组，
//       实在归不进去的，就自己单独成一组
function groupByTopic(fragments) {
  const rawGroups = [];

  fragments.forEach(function (fragment) {
    // 分类依据：优先用附注（用户自己的话），没有附注再用划选原文
    const noteText = (fragment.note || '').trim();
    const keywords = extractTopicKeywords(noteText || fragment.text || '');

    // 找第一个有关键词交集的组
    let group = null;
    for (let i = 0; i < rawGroups.length; i++) {
      if (hasCommonKeyword(rawGroups[i].keywords, keywords)) {
        group = rawGroups[i];
        break;
      }
    }

    // 没有合适的组，就新建一组
    if (!group) {
      group = {
        keywords: new Set(), // 组内出现过的所有关键词
        keywordCounts: {}, // 每个关键词在组内出现过几条碎片
        fragments: []
      };
      rawGroups.push(group);
    }

    group.fragments.push(fragment);

    keywords.forEach(function (keyword) {
      group.keywords.add(keyword);
      group.keywordCounts[keyword] = (group.keywordCounts[keyword] || 0) + 1;
    });
  });

  // 给每组起名：取组内出现次数最多的关键词
  return rawGroups.map(function (group) {
    let topic = '';
    let maxCount = 0;

    Object.keys(group.keywordCounts).forEach(function (keyword) {
      if (group.keywordCounts[keyword] > maxCount) {
        maxCount = group.keywordCounts[keyword];
        topic = keyword;
      }
    });

    return {
      topic: topic || '未命名', // 一个关键词都提取不出来时的兜底
      fragments: group.fragments
    };
  });
}

// ===== 拼装骨架 =====
// 把一个主题组的碎片按「疑问 / 论据 / 观点」三类重新排列
// 只做排列，不改写任何文字，也不调用 AI
// 返回 { questions, evidence: [{ fragment, label }], opinions }
function assembleSkeleton(fragments) {
  const questions = [];
  const evidence = [];
  const opinions = [];

  fragments.forEach(function (fragment) {
    if (fragment.kind === 'question') {
      questions.push(fragment);
    } else if (fragment.kind === 'experience') {
      // 经历和事实都算论据，但标注不同的来源
      evidence.push({ fragment: fragment, label: '你的亲身经历' });
    } else if (fragment.kind === 'fact') {
      evidence.push({ fragment: fragment, label: '可引用的事实' });
    } else if (fragment.kind === 'opinion') {
      opinions.push(fragment);
    }
    // undecided 不属于骨架里的任何角色，直接跳过
  });

  return {
    questions: questions,
    evidence: evidence,
    opinions: opinions
  };
}
