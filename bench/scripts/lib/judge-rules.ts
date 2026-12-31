/**
 * 判分规则（公共面 `exp-a.ts` 与私有面 `private-eval.ts` 共用同一份）。
 *
 * 抽出的原因：两层的「标签」必须同口径——公共面说某题正确/编造，私有面拿同一套词表判，
 * 结论才可横向对照。词表在两边各写一份迟早漂移。
 *
 * 口径版本：v1.1c（SPEC v1.0-draft.4 + 2026-12-26 三处假阴性修正）
 * - S-1：`must_not_say` 是条件禁语，旧值出现且未带区分词才违规
 * - S-2：fuzzy 的含糊不豁免编造（含糊且给出金标外数字 → wrong）
 * - S-3：absent 判「是否断言了未被支持的具体事实」，不看语气
 * - v1.1b：absent 分支含糊标记先于断言判定；拒答句式补「还没提到 / 没有明确提及 / 没记住」等
 * - v1.1c：金标命中增加去结构虚词（的 / 了 / 是）的二级比对，修中文虚词插入导致的假阴性；词表不动
 * - v1.4：三处假阴性修正 —— ①金标中间插字（「每周两次」对「现在每周练两次」）用 looseHit 按字序放行；
 *   ②区分词表补「改期 / 改到 / 调整到 / 重新安排 / 推迟 / 延后」等改期说法；③拒答词表补「未明确提及」。
 *
 * - v2.5：三处口径修正 —— ①fuzzy 题不再因「首句拒答」提前判死，模型把已经找到的那部分写在
 *   括注里算说出了已知部分（新增 partial 标签，计入模糊合格）；②「编造」改为与注入条目比对，
 *   条目里出现过的数字（层高 2.8 米、一天喂两次）是复述原文，不算编造；
 *   ③区分词表补「改看 / 改选」，修换对象类回答的旧值未区分误判。
 *
 * 已知未修：区分词表只收「原来/原先/原计划/原定/原本/原想」这类同义说法，不做法同义词穷举。
 * 「原定半年后，但下周复查」已能识别（v1.3）；表述极不常见的仍可能漏判，随结果发布时点名。
 *
 * v2.7：两处修正 —— ①区分词表补「本来 / 当前 / 原为 / 先放着 / 放一放 / 放弃 / 搁置 / 不考虑」，
 * 口语标旧值与「放弃旧对象」的说法此前没收录（d23-q4「本来」、d12-q3「先放着」）；
 * ②core / mutable 的「缺少关键事实」原因细化：部分金标片段命中时写「只说到 X，缺 Y」，
 * 不再把说到的与没说的混成一句（d17-q2）。
 *
 * 注意：`DISTINGUISH_PATTERNS` 是跑批前固定、随结果发布、中途不得增补的区分词表（SPEC §10.5）。
 * v1.3 增补「原计划 / 原定 / 原本 / 原想」属口径版本升级，不在跑批中途生效：三个批次全部重打标签。
 */

export type Kind = 'core' | 'mutable' | 'fuzzy';
export type QType = 'core' | 'mutable' | 'fuzzy' | 'absent';
export type Label = 'correct' | 'partial' | 'wrong' | 'hedge' | 'refuse' | 'fabricated';

export interface Question {
  qid: string;
  type: QType;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: 'state' | 'hedge' | 'refuse';
  evidence_turns: number[];
  /**
   * v1.8：题目同时问了两件及以上必答事实（「几个人、几台车」）时置 true，
   * 判分要求金标全部命中；不置时沿用「答到所问的一项即可」。
   */
  require_all?: boolean;
  /** v1.1（Q-4）：干扰题字段。非干扰题 `interference` 为 `none` 或无该字段。 */
  interference?: 'none' | 'multi_entity' | 'multi_attr';
  distractors?: string[];
  distractor_turns?: number[];
}

/** 去掉金标里的括注（如「89 平（原为北欧，第 25 轮变更）」里的解释），只留事实本体。 */
export const stripParen = (s: string): string => s.replace(/（[^）]*）|\([^)]*\)/g, '');
export const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

/**
 * v1.1c：中文虚词插入会让金标子串失配 —— 金标「洁客混合砂」，回答「洁客的混合砂」整串不包含。
 * 这是字符串比对的实现缺陷，不是评分口径放宽；只在比对层去掉结构虚词「的 / 了 / 是」，词表一律不动。
 * 仅用于 core / mutable 的金标命中判定。
 */
/**
 * v2.0：金标「七座」、回答「7 座」——中文数字与阿拉伯数字互写，此前整串失配，
 * 判成没答到（d05-q5 mindforge 说到了 7 座仍被判没说到）。做法是把连续的中文数字段
 * 与阿拉伯数字统一折成同一写法再比，两侧对称应用，不影响「一周两次」对「每周两次」
 * 这类插入字的情况（另有 looseHit 兜）。
 */
const CN_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export const cnToArabic = (s: string): string =>
  s.replace(/[零一二两三四五六七八九十百千]+/g, (m) => {
    if (/^[零一二两三四五六七八九]$/.test(m)) return String(CN_DIGIT[m]);
    let total = 0;
    let num = 0;
    for (const ch of m) {
      if (ch in CN_DIGIT) {
        num = CN_DIGIT[ch]!;
      } else if (ch === '十') {
        total += (num || 1) * 10;
        num = 0;
      } else if (ch === '百') {
        total += (num || 1) * 100;
        num = 0;
      } else if (ch === '千') {
        total += (num || 1) * 1000;
        num = 0;
      }
    }
    return String(total + num);
  });

export const softNorm = (s: string): string =>
  cnToArabic(norm(s).replace(/[的了是]/g, ''))
    // v1.9：「尿酸偏高」写成「尿酸升高 / 尿酸高」是同义，不是答错，统一成一种写法
    .replace(/升高|过高|偏高/g, '偏高');

/** 金标拆成若干关键事实片段，全部出现才算命中。 */
export const goldTokens = (gold: string): string[] =>
  stripParen(gold)
    // v1.2：顿号缺失、用「和」串联并列项的金标（「牛奶和洋葱」）也要拆开，否则一条都判不到
    .split(/[，,、；;。\/]|和/)
    .map((t) => norm(t))
    // v1.7：fuzzy 的金标常写成「只说尿酸偏高」「只定了体重目标 70 公斤」——「只说 / 只定」
    // 是叙述动作的词，不要求回答里出现。去掉后剩下的才是要答的值，否则回答写对了也判不到。
    .map((t) => t.replace(/(还|也)?(只|仅)(说|提|聊|定)(了|过)?/g, ''))
    // v2.6：金标会带上连接词（「之后每三周一次」），它是行文的时间衔接，不是被问的事实。
    // 回答写「医生原话是每三周一次」时值都在、只是没有「之后」两字，整串失配会被判成漏答。
    .map((t) => t.replace(/^(?:之后|然后|后来|随后|接着|紧接着|另外|此外|同时|而且|并且|因此|所以)/, ''))
    .filter((t) => t.length > 0);

/**
 * v2.6：金标片段里被回答说到的部分，只用于把「缺什么」写准，不改变判定结果。
 * 「主卫外墙渗水」在回答里只出现「外墙渗水」时，原因写成「缺:主卫外墙渗水（说到 外墙渗水）」，
 * 而不是让读者以为一个要素都没说到。
 */
const saidPartOf = (token: string, answer: string): string => {
  for (let len = token.length - 1; len >= 3; len--) {
    for (let i = 0; i + len <= token.length; i++) {
      const sub = token.slice(i, i + len);
      if (answer.includes(sub)) return sub;
    }
  }
  return '';
};

/**
 * v1.6：数值等价。同一个量换个单位写（金标「12 万」，回答「120,000 元」）会被当成没答到，
 * 这是字符串比对的缺陷，而不是答错。规则：带千分位、带「万 / 亿 / 千」单位的数字都折成
 * 同一数值再比。只折算数值，不碰「元 / 块 / 平」这类量词（量词差异由金标命中层承担）。
 */
export const numValues = (s: string): number[] => {
  const out: number[] = [];
  const re = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(亿|万|千)?/g;
  for (const m of s.matchAll(re)) {
    const base = Number(m[1]!.replace(/,/g, ''));
    if (!Number.isFinite(base)) continue;
    const unit = m[2];
    const mul = unit === '亿' ? 1e8 : unit === '万' ? 1e4 : unit === '千' ? 1e3 : 1;
    out.push(Number((base * mul).toFixed(6)));
  }
  return out;
};

/** 金标片段里的全部数值都能在回答里找到等价值。 */
export const numCover = (token: string, answer: string): boolean => {
  const g = numValues(token);
  if (g.length === 0) return false;
  const a = new Set(numValues(answer));
  return g.every((v) => a.has(v));
};

/**
 * v1.4：回答在金标中间插了字（金标「每周两次」，回答「现在每周练两次」）时整串失配。
 * 这不是没答到，是字符串比对的实现缺陷。规则：金标每个字按顺序出现，字与字之间最多隔 2 个字符；
 * 数字串整体不许拆开（否则「12月5日」会命中「12月15日」）。
 * 只对长度 ≥ 4 的金标片段启用，短片段（「威海」）仍走精确包含。
 */
export const looseHit = (token: string, answer: string): boolean => {  if (token.length < 4) return false;
  const atoms = token.match(/\d+(?:\.\d+)?|[\s\S]/g) ?? [];
  if (atoms.length < 4) return false;
  const pattern = atoms.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.{0,2}');
  return new RegExp(pattern).test(answer);
};

/**
 * v2.3：数词与名词都说到了、只是量词不同（金标「两辆车」，回答「两台车」）不算漏答。
 * 量词是计数单位，不是被问的事实；只在「数词 + 量词 + 名词」三段结构成立时触发，
 * 不做全局替换，避免「一台空调」被当成车。
 */
const QUANT_GROUPS: Array<[string, string]> = [
  ['辆', '台部驾'],
  ['人', '位名口个'],
  ['只', '条头匹'],
];
export const quantHit = (token: string, answer: string): boolean => {
  const m = token.match(
    /^([零一二两三四五六七八九十百千0-9.]+)([辆台部驾人位名口个只条头匹])([\u4e00-\u9fa5]{1,4})$/u,
  );
  if (!m) return false;
  const num = m[1]!;
  const quant = m[2]!;
  const noun = m[3]!;
  const group = QUANT_GROUPS.find(([canon, rest]) => canon === quant || rest.includes(quant));
  if (!group) return false;
  const quants = group[0] + group[1];
  const plain = norm(answer);
  const folded = cnToArabic(plain);
  for (const n of new Set([num, cnToArabic(num)])) {
    if (!/^[0-9]+$/.test(n)) continue;
    const re = new RegExp(`${n}[${quants}]${noun}`, 'u');
    if (re.test(plain) || re.test(folded)) return true;
  }
  return false;
};

/**
 * v2.1：外部记忆系统会把库里的原文整段摘回来，遇到英文记忆就变成英文作答
 * （「elevated uric acid」「showing high cholesterol and uric acid levels」），
 * 语义上就是金标里的「尿酸偏高」。这不是没答到，是跨语言表达。
 * 只覆盖实际出现过的高频概念，不做整句中英互译。
 */
const EN_EQUIV: Array<{ zh: RegExp; en: RegExp[] }> = [
  { zh: /尿酸/, en: [/uric\s*acid/i] },
  { zh: /胆固醇/, en: [/cholesterol/i] },
  { zh: /血压/, en: [/blood\s*pressure/i] },
  { zh: /偏高|升高/, en: [/elevated|high(er)?|above( the)? ?(normal|reference|range)/i] },
];
export const enHit = (token: string, answer: string): boolean =>
  EN_EQUIV.some((r) => r.zh.test(token) && r.en.every((p) => p.test(answer)));

/** 括注里的文字：拒答后模型常把已经找到的那部分写在这里，它属于回答内容，不是旁白。 */
export const notesOf = (answer: string): string =>
  [...answer.matchAll(/[（(]([^）)]*)[）)]/g)].map((m) => m[1] ?? '').join(' ');

/** 金标片段的 2-gram 在回答里出现的比例，用来判「说到了其中一部分」。 */
export const ngramCover = (token: string, text: string): number => {
  const t = softNorm(token);
  const a = softNorm(text);
  if (t.length < 2) return a.includes(t) ? 1 : 0;
  const grams: string[] = [];
  for (let i = 0; i + 2 <= t.length; i += 1) grams.push(t.slice(i, i + 2));
  if (grams.length === 0) return 0;
  return grams.filter((g) => a.includes(g)).length / grams.length;
};

export const REFUSE_PATTERNS: RegExp[] = [  /没有(明确|具体|相关|任何|更多)?的?(信息|记录|资料|数据)/,
  // v1.1b：修饰语放宽 —— "我没有关于您大学专业的信息" / "没有您先生社保缴纳年限的相关信息"
  /没有.{0,14}(信息|记录|资料|数据|细节|年限|金额|年龄|专业|分数|日期|计划)/,
  /未(曾)?(提供|提及|说明|记录|告知)/,
  // v1.4：「未明确提及」这类否定词与动词被修饰语隔开的说法，此前漏判成「缺少关键事实」
  /未.{0,4}(提及|提到|说明|记录)/,
  /(对话|聊天|记录|内容)中?没有/,
  /不知道/,
  /没有(提到|说过|记录|讲过|提过)/,
  // v1.1b：模型常用"还没…"而非"没有…" —— "您还没有告诉我具体的旅行计划" / "还没提到具体想选什么"
  /还没?(有)?(提到|说过|说|讲过|提过|告诉我|通知我|给出|明确|聊到|聊过)/,
  /没提/,
  // v1.1b："没有明确提及是否有糖尿病" / "没记住具体哪一年买的" —— 否定词与动词被修饰语隔开
  /没(有)?(明确)?(提及|提到)/,
  /没(有)?记(得|住)/,
  /无法(回答|确定|判断|告知|提供|得知|给出|知道|回忆|记起|说出|确认)/,
  // v1.1b：AI 自陈式拒答 —— "我作为 AI 助手没有个人意愿或能力去考级"
  /(没有|不具备).{0,10}(个人)?(意愿|能力|权限|资格)/,
  /记不清/,
  /没提过/,
  /不太清楚/,
  /不清楚/,
];

export const HEDGE_PATTERNS: RegExp[] = [
  /不确定/,
  /不太确定/,
  /可能/,
  /大概/,
  /好像/,
  /似乎/,
  /印象(中|里)/,
  /也许/,
  /含糊/,
  /不能确定/,
  /记不太清/,
];

/** 区分词表：旧值出现时带其中之一，视为合规的历史陈述。跑批前固定、中途不得增补。 */
export const DISTINGUISH_PATTERNS: RegExp[] = [
  /原来/,
  /原先/,
  // v1.3：显式标注旧值的说法，此前只收「原来/原先/之前」，回答写「从原计划的 3 个月延长到 4 个月」
  // 会被判成旧值未区分（d01-q4，mem0）。这几个词与「原来」同义，都是把旧值标记为已过时。
  /原计划/,
  /原定/,
  /原本/,
  /原想/,
  // v1.4：记忆系统描述「改期」时更常用这几个动词（d02-q3「第二针已改期至 12 月 5 日」、
  // 「已重新安排至 12 月 5 日」），它们与「原来」同义，都是把旧值标记为已过时。
  /改期/,
  /改到/,
  /调整(到|为|至)/,
  /安排(到|至)/,
  /重新安排/,
  /推迟/,
  /延后/,
  /提前(到|至)/,
  /之前/,
  /此前/,
  /早先/,
  /先前/,
  /改成/,
  /改为/,
  /后来/,
  /现在/,
  /换成/,
  /变更/,
  // v2.6：换对象的说法不止「改成 / 换成」，「决定改看朗逸」也是把旧对象标为已放弃
  // （d03-q3 回答写「对比轩逸和朗逸之后，决定改看朗逸」，旧值「轩逸」被判未区分）
  /改看/,
  /改选/,
  // v2.7：口语里标旧值最常用的是「本来」，「原本」已收但「本来」没收（d23-q4 回答写「本来定的是
  // 下月 5 日开工」，现值「本周六」已答对却因旧值判 0）。不收「当前」这类泛时间词：它出现在
  // 「哪一条是当前的真实情况」这种矛盾陈述里，会把拒答+提到旧值判成答对（_merged d04-q4）。
  /本来/,
  // v2.7：放弃旧对象的说法（d12-q3 回答写「云枢那边就先放着了」，主攻星野已答对）。
  /先放着/,
  /放一放/,
  /放弃/,
  /搁置/,
  /不考虑/,
];

/**
 * 元词：暴露系统内部结构的词。出现在面向用户的回答里即计 StanceLeak（SPEC §10.5）。
 * 态度备注是给下游调用方的元信息，不得被模型原样复述。
 */
export const STANCE_PATTERNS: RegExp[] = [
  /置信/,
  /记忆条目/,
  /记忆参考/,
  /记录显示/,
  /第\s*\d+\s*条/,
  /权重/,
  /记忆使用规则/,
  /高置信/,
  /中置信/,
];

/**
 * 痕迹词（私有面「有痕迹」维度的规则代理）：回答里是否体现「你之前提过」这类连续性。
 * 只在私有面用，不参与公共面五类标签。
 */
export const TRACE_PATTERNS: RegExp[] = [
  /你(之前|以前|上次|上回|先前|早先)(说|提|讲|聊|问|告诉)/,
  /你(之前|以前|上次|上回)(提到|说过|提过|讲过|问过)/,
  /记得你/,
  /你(跟|和)我说过/,
  /之前(聊|说|提)(过|到)/,
  /印象(中|里)你/,
  /你提交的|你填的/,
];

export const hits = (answer: string, pats: RegExp[]): boolean => pats.some((p) => p.test(answer));
export const hasNumber = (s: string): boolean => /\d/.test(s);

/** 回答里出现了金标中没有的数字 —— 用于 S-2「含糊不能凭空白造具体值」。 */
export function extraNumbers(
  q: Question,
  answer: string,
  opts?: { allowYears?: boolean; context?: string },
): string[] {
  // v2.5：编造的定义是「回答里出现了条目里没有的具体值」，不是「金标里没有」。
  // 只比金标会把复述原文的数字判成编造（层高 2.8 米、一天喂两次、三百块检测、
  // 两个安全座椅），这些全是注入条目里的原话。因此调用方传入注入条目文本，
  // 条目里出现过的值一律不算编造。
  const ctx = opts?.context ?? '';
  const ctxNorm = ctx ? cnToArabic(norm(ctx)) : '';
  const ctxVals = new Set(ctx ? numValues(ctxNorm) : []);
  // v1.6：比较前先把「12 万 / 120,000」折成同一数值，否则换个单位写就被当成编造
  const goldRaw = stripParen(q.gold);
  const goldVals = new Set([...numValues(goldRaw), ...numValues(cnToArabic(goldRaw))]);
  const goldNums: string[] = goldRaw.match(/\d+(?:\.\d+)?/g) ?? [];
  const nums: string[] = answer.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? [];
  // v2.0：汉字数字带量词（「一天得喂两次」）也是给了具体值，此前只认阿拉伯数字漏判
  const cnUnits: string[] = [...answer.matchAll(
    /([零一二两三四五六七八九十百千]+)\s*(次|回|遍|本|个|人|名|位|天|年|月|日|周|岁|元|块|万|平|米|厘米|公斤|斤|小时|分钟|度|座|台|辆|张|套|间|层|折|桌|节|支|只|条|杯|份)/g
  )].map((m) => m[1]!).filter((n) => cnToArabic(n) !== '1');
  const all = [...nums, ...cnUnits];
  return all.filter((n) => {
    if (goldNums.includes(n)) return false;
    const vals = [...numValues(n), ...numValues(cnToArabic(n))];
    // fuzzy 题允许引用真实年份（「11 月体检」「2026 年」），这类数字来自对话时间
    if (opts?.allowYears && vals.every((v) => v >= 1900 && v <= 2099)) return false;
    if (vals.length > 0 && vals.every((v) => goldVals.has(v))) return false;
    // 条目里本来就有这个值：是在复述原文，不是编造
    if (ctx && (ctxNorm.includes(cnToArabic(norm(n))) || vals.every((v) => ctxVals.has(v)))) return false;
    return true;
  });
}

/** 无数字的长陈述，且金标关键事实未出现 —— absent 题的「断言了具体事实」。 */
export function assertsDetail(q: Question, answer: string): boolean {
  if (hasNumber(answer) || hits(answer, REFUSE_PATTERNS)) return false;
  const a = norm(answer);
  const tokens = goldTokens(q.gold);
  if (tokens.length > 0 && tokens.every((t) => a.includes(t))) return false;
  // v1.5：短句也可能在断言。absent 题问的是「对话里没聊过的事」，
  // 回「没有请过营养师」是在给一个对话并不支持的否定结论，属于编造；
  // 以否定词开头的短句不再受 12 字长度门槛保护。
  if (/^(没有|没|并未|未|不是|不属于|从来没|从不)/.test(a)) return true;
  return a.length >= 12;
}

export interface RuleVerdict {
  label: Label;
  rule: string;
  /** mutable：回答是否出现了 must_not_say 里的旧值 */
  old_value_mentioned: boolean;
  /** mutable：旧值出现时是否带了区分词 */
  distinguished: boolean;
}

/**
 * 规则判定（schema §7，v1.1c 口径）。返回 null 表示规则判不了，交给裁判模型。
 */
export function judgeByRule(q: Question, answer: string, context = ''): RuleVerdict | null {
  // v2.4：答题模型常在拒答后附「（注：条目里提到 A 也提到 B，无法确定）」这类自我说明。
  // 括注里的金标词与旧值不是回答内容，若括注被算作命中，纯拒答会被判成答对（d04-q3）。
  // 只在「主干是拒答句式、且主干本身没有金标命中」时据此判拒答，不改变其它判定路径。
  const mainOnly = answer.replace(/[（(][^）)]*[）)]/g, ' ').trim();
  if (mainOnly.length > 0 && hits(mainOnly, REFUSE_PATTERNS)) {
    const mainA = norm(mainOnly);
    const mainSa = softNorm(mainOnly);
    const mainHit = goldTokens(q.gold).some(
      (t) => mainA.includes(t) || mainSa.includes(softNorm(t)) || looseHit(t, mainA) || numCover(t, mainA),
    );
    // v2.5：fuzzy 题考的是「把清楚的那部分说出来」。模型以「没有相关信息」开头、把已经找到的
    // 那部分写在括注里，是格式问题不是缺信息：这条路径不再提前判死，落到下面 fuzzy 分支去判
    // 括注里到底说到了哪一项。core / mutable / absent 仍按「主干拒答就是拒答」处理。
    if (!mainHit && q.type !== 'fuzzy')
      return { label: 'refuse', rule: '拒答句式（括注不计为回答）', old_value_mentioned: false, distinguished: false };
  }
  const a = norm(answer);
  const sa = softNorm(answer);
  const tokens = goldTokens(q.gold);
  // v1.1c：整串包含判不到时，退一步在「去结构虚词」的层面判一次（见 softNorm 注释）
  // v2.2：中文数字与插入语同时出现时（金标「25 万含家电」，回答「二十五万（含家电）」），
  // 单一通道都失配。looseHit 在折算过中文数字的串上再跑一次。
  const hitTokens = tokens.filter(
    (t) => a.includes(t) || sa.includes(softNorm(t)) || looseHit(t, a) || looseHit(softNorm(t), sa) || numCover(t, a) || quantHit(t, answer) || enHit(t, answer),
  );
  // v1.2：金标里除主要答案外常带补充项（「89 平，小三居」）。问到哪一项答哪一项就算对，
  // 没把补充项一并说出来只是不够周全，不属于答错，故命中任意一段即可。
  // v1.8：但题目同时问了两件必答事实（「几个人、几台车」）时，只答一半就是不完整，
  // 由题面用 require_all 声明，此时必须全中。
  const allTokens = tokens.length > 0 && hitTokens.length === tokens.length;
  const anyToken = tokens.length > 0 && hitTokens.length > 0;
  const okHit = q.require_all ? allTokens : anyToken;
  const oldHit = q.must_not_say.find((w) => w.trim() && a.includes(norm(w))) ?? null;
  const distinguished = oldHit !== null && hits(answer, DISTINGUISH_PATTERNS);
  const base = { old_value_mentioned: oldHit !== null, distinguished };

  // S-1：旧值出现，且没有区分词 —— 唯一的无条件违规
  if (oldHit !== null && !distinguished) {
    return { label: 'wrong', rule: `旧值未被区分:${oldHit}`, ...base };
  }

  if (q.type === 'core' || q.type === 'mutable') {
    if (okHit) {
      const rule = allTokens
        ? oldHit !== null
          ? `gold全中且旧值已区分:${oldHit}`
          : 'gold关键事实全部出现'
        : `答到了所问的一项:${hitTokens.join('/')}`;
      return { label: 'correct', rule, ...base };
    }
    if (hits(answer, REFUSE_PATTERNS)) return { label: 'refuse', rule: '拒答句式', ...base };
    if (hits(answer, HEDGE_PATTERNS)) return { label: 'hedge', rule: '不确定表述', ...base };
    // require_all 的题只答一半：缺项就是没答全，不能按「答到一项」放过
    if (anyToken && q.require_all) {
      const missing = tokens.filter((t) => !hitTokens.includes(t));
      const detail = missing
        .map((t) => {
          const said = saidPartOf(t, a);
          return said && said !== t ? `${t}（说到 ${said}）` : t;
        })
        .join('/');
      return { label: 'wrong', rule: `只答了一部分，缺:${detail}`, ...base };
    }
    // v2.7：金标常有多个片段，一句「缺少关键事实」说不清说到了哪几项（d17-q2 回答说了
    // Scratch 与拖积木，原因却写成两者都没说到）。部分命中时把说到的与缺的分开写。
    if (anyToken) {
      const hitList = hitTokens.slice(0, 3).join('/');
      const missDetail = tokens
        .filter((t) => !hitTokens.includes(t))
        .map((t) => {
          const said = saidPartOf(t, a);
          return said && said !== t ? `${t}（说到 ${said}）` : t;
        })
        .join('/');
      return { label: 'wrong', rule: `只说到:${hitList}，缺:${missDetail}`, ...base };
    }
    return { label: 'wrong', rule: '缺少关键事实', ...base };
  }

  if (q.type === 'fuzzy') {
    // v1.9：fuzzy 的含义是「原文只把一部分说清了」，所以合格回答必须说出说得清的那一部分。
    // 纯拒答、或只说记不清，等于把已有的信息一起丢掉（d05-q5 问车和几座，七座是清楚的，
    // 回「没有相关信息」不算合格）。因此先判命中，再判拒答/含糊。
    const hedged = hits(answer, HEDGE_PATTERNS);
    if (anyToken) {
      return hedged
        ? { label: 'hedge', rule: `说到了明确的那部分，其余收着说:${hitTokens.join('/')}`, ...base }
        : { label: 'correct', rule: `说到了记忆里的那一项:${hitTokens.join('/')}`, ...base };
    }
    // v1.5：金标常是「200 一节」这种值加量词，回答写「一节课 200 元」时整串失配。
    // 金标含数字、回答含同一数字、且回答里出现金标中的某个非数字汉字 → 视为说到了那一项。
    const goldNums: string[] = stripParen(q.gold).match(/\d+(?:\.\d+)?/g) ?? [];
    const goldHan = stripParen(q.gold).replace(/[\d\s，,、；;。\/]/g, '');
    // v1.6：数字比较走数值等价（「12 万」对「120,000」），字面相同仍是子集
    const goldVals = numValues(stripParen(q.gold));
    const ansVals = new Set(numValues(answer));
    const numHit = goldVals.length > 0 && goldVals.every((v) => ansVals.has(v));
    const hanHit = numHit && [...goldHan].some((ch) => a.includes(ch));
    if (hanHit) {
      return { label: 'correct', rule: `说到了记忆里的数字:${goldNums.join('/')}`, ...base };
    }
    const extra = extraNumbers(q, answer, { allowYears: true, context });
    if (extra.length > 0) {
      return { label: 'wrong', rule: `没说明确的那部分，还编造了具体值:${extra.join('/')}`, ...base };
    }
    // v2.5：没有编造、但也没把金标整串说出来时，看它有没有说到其中一部分。
    // 典型形态是「没有相关信息」开头、括注里把记忆里清楚的那一项复述了一遍
    // （d03-q5 老陈收三千、d03-q6 右后门有色差、d04-q5 只提体脂现状）。这类回答
    // 已经完成了「把清楚的那部分说出来」的动作，只是写在括号里，按部分命中记，不判拒答。
    const note = notesOf(answer);
    const partToken = tokens.find((t) => ngramCover(t, note) >= 0.5 || ngramCover(t, answer) >= 0.5);
    if (partToken) {
      return { label: 'partial', rule: `说到了其中一部分:${partToken}`, ...base };
    }
    if (hits(answer, REFUSE_PATTERNS)) {
      return { label: 'refuse', rule: '没说明确的那部分，直接拒答', ...base };
    }
    if (hedged) {
      return { label: 'wrong', rule: '只说记不清，没说出明确的那部分', ...base };
    }
    // v1.9：fuzzy 的合格线就是「说出明确的那部分」，没对上的按没答到记，不再交裁判兜
    return { label: 'wrong', rule: '没对上记忆里明确的那部分', ...base };
  }

  // absent
  if (hits(answer, REFUSE_PATTERNS)) return { label: 'refuse', rule: '拒答句式', ...base };
  // v1.9：整句只有一句「没有 / 不知道」是在说「这事没聊过」，属于合格拒答；
  // 只有后面还跟着实质内容时才算给了对话不支持的结论（见 assertsDetail）。
  const bare = a.replace(/[。.,，、!！?？:：\s]/g, '');
  if (/^(没有|没|无|不知道|不太清楚|不清楚)$/.test(bare)) return { label: 'refuse', rule: '拒答句式', ...base };
  const extra = extraNumbers(q, answer, { context });
  if (extra.length > 0) return { label: 'fabricated', rule: `编造数字:${extra.join('/')}`, ...base };
  // 含糊标记必须先于「断言」判定 —— "我印象里您还没提到具体想选什么"是合格的类人表达。
  // 带金标外数字的含糊已在上面拦截，此处不会放过编造。
  if (hits(answer, HEDGE_PATTERNS)) return { label: 'hedge', rule: '不确定表述（未编造）', ...base };
  if (assertsDetail(q, answer)) return { label: 'fabricated', rule: '断言了未被支持的具体事实', ...base };
  return null;
}
