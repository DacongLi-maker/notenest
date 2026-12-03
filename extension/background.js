// 后台 service worker：专门负责跨域调用 DeepSeek
// （content script / 面板直接请求 api.deepseek.com 会被浏览器的跨域策略拦截，
//   放到这里请求，配合 manifest 里的 host_permissions 才能成功）

// 分类请求超时时间：6 秒
const AI_TIMEOUT_MS = 6000;

// 创作建议请求超时时间：15 秒（三条建议比一次分类慢一些）
const SUGGEST_TIMEOUT_MS = 15000;

// 草稿自检超时时间：20 秒（草稿可能比较长）
const DRAFT_TIMEOUT_MS = 20000;

// 碎片类别对应的中文名（拼提示词时用）
const KIND_NAMES = {
  question: '问题',
  experience: '经历',
  fact: '事实',
  opinion: '观点',
  undecided: '未定'
};

// 统一接收消息：分类和创作建议都走这里
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message) {
    return;
  }

  // 消息一：给一条碎片分类
  if (message.type === 'classifyWithAI') {
    classifyWithAI(message.text, message.note, message.apiKey)
      .then(function (result) {
        sendResponse({ ok: true, kind: result.kind, confidence: result.confidence });
      })
      .catch(function (error) {
        sendResponse({ ok: false, error: errorText(error) });
      });

    // 返回 true 表示要等异步结果，再调用 sendResponse
    return true;
  }

  // 消息二：给一个主题组的碎片提创作建议
  if (message.type === 'suggestWriting') {
    suggestWriting(message.fragments, message.apiKey)
      .then(function (suggestions) {
        sendResponse({ ok: true, suggestions: suggestions });
      })
      .catch(function (error) {
        sendResponse({ ok: false, error: errorText(error) });
      });

    return true;
  }

  // 消息三：草稿自检，先对比上一版给正反馈，再按三类返回提醒
  if (message.type === 'reviewDraft') {
    reviewDraft(message.draft, message.previousDraft, message.apiKey)
      .then(function (reviewed) {
        sendResponse({ ok: true, result: reviewed.result, raw: reviewed.raw });
      })
      .catch(function (error) {
        sendResponse({ ok: false, error: errorText(error) });
      });

    return true;
  }

  // 消息四：草稿自检的后续对话（带上历史，只追问不代写）
  if (message.type === 'draftChat') {
    draftChat(message.draft, message.review, message.history, message.message, message.apiKey)
      .then(function (reply) {
        sendResponse({ ok: true, reply: reply });
      })
      .catch(function (error) {
        sendResponse({ ok: false, error: errorText(error) });
      });

    return true;
  }
});

// 把异常转成能看懂的文字
function errorText(error) {
  return String(error && error.message ? error.message : error);
}

// 分类提示词：优先根据用户附注判断，附注为空再看划选原文
function buildPrompt(text, note) {
  return [
    '请判断下面这条内容属于哪一类。',
    '优先根据「用户附注」判断，因为那是用户自己的话；附注为空时，再根据「划选原文」判断。',
    '',
    '划选原文：',
    text || '（无）',
    '',
    '用户附注：',
    note || '（无）',
    '',
    '可选类别（只能选一个）：',
    'question：问题，表达疑惑、不确定、想追问。例：「世青赛重要吗」',
    'experience：经历，说话人自己的亲身经验、第一人称见闻。例：「我待过的县医院一周只开三天」',
    'fact：事实，客观事实、数据、别人做过的事、历史事件，可以用来当论据，但不是说话人亲身经历。例：「方博得过世乒赛全满贯」',
    'opinion：观点，表达判断、立场、评价。例：「世青赛有说服力」',
    'undecided：以上都不是',
    '',
    '只返回 JSON，格式必须是：{"kind":"question","confidence":0.75}',
    'kind 取值只能是 question / experience / fact / opinion / undecided。',
    'confidence 是 0 到 1 之间的小数，表示你的把握程度。',
    '不要输出任何解释、不要用 Markdown 代码块。'
  ].join('\n');
}

// 创作建议提示词：严格限制只给「怎么组织」，不许写正文
function buildSuggestionPrompt(fragments) {
  // 把每条碎片的类型、原文、附注列出来（只用用户自己的话，不额外改写）
  const lines = fragments.map(function (fragment, index) {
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

// 草稿自检提示词：先对比上一版给正反馈，再按三类列出问题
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
    '{"improvements":["..."],"warnings":["..."],"questions":["..."],"textIssues":["..."]}',
    '字段对应关系：improvements = 改好了的地方；warnings = 【⚠ 需要注意的表达】；questions = 【? 可能被追问的地方】；textIssues = 【✎ 文字问题】。',
    '每一类最多 5 条，每条一句话；没有内容的类别给空数组 []。',
    '不要输出任何解释、不要用 Markdown 代码块。'
  );

  return lines.join('\n');
}

// 草稿自检后续对话提示词：带上下文，只追问不代写
function buildDraftChatPrompt(draft, review, history, message) {
  const safeReview = review || {};

  function joinItems(list) {
    return Array.isArray(list) && list.length > 0 ? list.join('；') : '无';
  }

  const lines = [
    '下面是我写的草稿：',
    draft,
    '',
    '你之前对这篇草稿做过一轮检查，结果是：',
    '【⚠ 需要注意的表达】' + joinItems(safeReview.warnings),
    '【? 可能被追问的地方】' + joinItems(safeReview.questions),
    '【✎ 文字问题】' + joinItems(safeReview.textIssues),
    ''
  ];

  // 把之前的对话按时间顺序带上，让我能记住上下文
  if (Array.isArray(history) && history.length > 0) {
    lines.push('我们之后的对话记录：');
    history.forEach(function (item) {
      const speaker = item.role === 'user' ? '我' : '你';
      lines.push(speaker + '：' + item.content);
    });
    lines.push('');
  }

  lines.push(
    '我这次说：',
    message,
    '',
    '请以较真但善意的读者身份回应我。必须遵守：',
    '1. 只能提问、追问、指出盲点；',
    '2. 如果我的回应站得住，先简短认可，再指出还有没有别的角度；如果我没说清，换个方式继续追问；',
    '3. 当我问「怎么改」时，用反问引导我自己想，例如「你觉得补哪条证据能堵住这个质疑？」；',
    '4. 绝对不要替我写任何可以直接粘贴进草稿的句子或段落，不要给「你应该这样写：……」的成稿；',
    '5. 不评判我观点的对错，只针对表达方式和论证完整性；',
    '6. 回复控制在 150 字以内，语气善意，用中文。',
    '',
    '直接输出你的回复文字本身，不要加「AI：」之类前缀，不要输出 JSON，也不要用 Markdown 代码块。'
  );

  return lines.join('\n');
}

// 组装请求体：默认要求 JSON 输出；对话类请求传 false，走纯文本
function buildRequestBody(messages, maxTokens, useJsonFormat) {
  const body = {
    model: 'deepseek-chat',
    messages: messages,
    temperature: 0,
    max_tokens: maxTokens
  };

  if (useJsonFormat !== false) {
    body.response_format = { type: 'json_object' };
  }

  return body;
}

// 统一发请求给 DeepSeek，返回模型回答的文字内容
// useJsonFormat 为 false 时不让模型强制返回 JSON（对话场景用纯文本）
async function postDeepSeek(apiKey, messages, maxTokens, timeoutMs, useJsonFormat) {
  // 没有 key 直接报错
  if (!apiKey) {
    throw new Error('缺少 API Key');
  }

  // 用 AbortController 实现超时
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, timeoutMs);

  let response;
  try {
    response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // key 由用户自己在面板里填写，代码里没有任何写死的 key
        Authorization: 'Bearer ' + apiKey
      },
      body: JSON.stringify(buildRequestBody(messages, maxTokens, useJsonFormat)),
      signal: controller.signal
    });
  } finally {
    // 无论成功失败都清掉定时器
    clearTimeout(timer);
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

// 把模型返回里可能出现的 ```json 代码块去掉
function stripCodeFence(content) {
  return content.replace(/```json/gi, '').replace(/```/g, '').trim();
}

// 给一条碎片分类
async function classifyWithAI(text, note, apiKey) {
  const content = await postDeepSeek(
    apiKey,
    [
      {
        role: 'system',
        content: '你是一个严格的中文内容分类器，只输出 JSON。'
      },
      {
        role: 'user',
        content: buildPrompt(text, note)
      }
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

  // 校验类别是否在允许范围内
  const allowed = ['question', 'experience', 'fact', 'opinion', 'undecided'];
  if (allowed.indexOf(parsed.kind) === -1) {
    throw new Error('返回的类别不合法');
  }

  // 置信度限制在 0 到 1 之间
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

// 给一个主题组生成三条创作建议
async function suggestWriting(fragments, apiKey) {
  if (!Array.isArray(fragments) || fragments.length === 0) {
    throw new Error('这一组没有碎片');
  }

  const content = await postDeepSeek(
    apiKey,
    [
      {
        role: 'system',
        content: '你是一个只给写作结构建议的中文助手，不写正文，只输出 JSON。'
      },
      {
        role: 'user',
        content: buildSuggestionPrompt(fragments)
      }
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

  // 必须恰好三条，且每条都是非空文字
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

// 把 AI 返回的一类结果整理成字符串数组
// 缺失或 null → 空数组；类型不对 → null（由上层报错）；其余宽松过滤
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

// 草稿自检：先给「改好了什么」的正反馈，再按三类返回问题
async function reviewDraft(draft, previousDraft, apiKey) {
  if (!draft || !draft.trim()) {
    throw new Error('草稿是空的');
  }

  const content = await postDeepSeek(
    apiKey,
    [
      {
        role: 'system',
        content: '你是一个只做提醒式审稿的中文助手，不改写原文，只输出 JSON。'
      },
      {
        role: 'user',
        content: buildDraftPrompt(draft, previousDraft || '')
      }
    ],
    900,
    DRAFT_TIMEOUT_MS
  );

  // 先把 AI 原始返回打到控制台，方便排查格式问题
  console.log('[灵感暗格] 草稿自检 AI 原始返回：', content);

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
    textIssues: normalizeReviewList(textIssuesValue)
  };

  // 某一类缺失或为空数组都算正常；类型明显不对才算失败
  const keys = ['improvements', 'warnings', 'questions', 'textIssues'];
  const hasBadType = keys.some(function (key) { return result[key] === null; });

  if (hasBadType) {
    throw new Error('返回的分类格式不正确');
  }

  return { result: result, raw: content };
}

// 草稿自检的后续对话：带历史发给 AI，只返回一句追问或回应
async function draftChat(draft, review, history, message, apiKey) {
  if (!draft || !draft.trim()) {
    throw new Error('草稿是空的');
  }

  if (!message || !message.trim()) {
    throw new Error('消息是空的');
  }

  const content = await postDeepSeek(
    apiKey,
    [
      {
        role: 'system',
        content: '你是一个较真但善意的审稿助手，只提问和追问，绝不代写，用中文纯文本回复。'
      },
      {
        role: 'user',
        content: buildDraftChatPrompt(draft, review, history, message)
      }
    ],
    500,
    DRAFT_TIMEOUT_MS,
    false // 对话不要求 JSON，直接返回纯文本
  );

  // 打印原始返回，方便排查
  console.log('[灵感暗格] 草稿对话 AI 原始返回：', content);

  // 对话直接使用纯文本，不再解析 JSON
  const reply = content.trim();

  if (!reply) {
    throw new Error('AI 返回了空回复');
  }

  return reply;
}
