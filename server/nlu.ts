// 规则层：把一句中文归约成一条指令，并判断一句话指的是清单里的哪条任务。
// 全部是无状态纯函数，不访问任务存储，也不调用模型。

export type ListFilter = "all" | "open" | "done";

export type Command =
  | { action: "add"; title: string; dueDate?: string }
  | { action: "complete" | "delete" | "reopen"; title: string }
  | { action: "list"; filter: ListFilter; dueDate?: string | "any" }
  | { action: "completeAll" | "deleteAll"; scope: "all" | "open" | "done" }
  | { action: "undo" }
  | { action: "chat"; kind: "greet" | "thanks" | "help" | "cancel" };

export type Change = Extract<Command, { action: "complete" | "delete" | "reopen" }>;
export type Batch = Extract<Command, { action: "completeAll" | "deleteAll" }>;
export type Action = Change["action"];

const dayWords = ["今天", "明天", "后天", "大后天"];

export function localDate(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function daysFromToday(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const [thisYear, thisMonth, thisDay] = localDate().split("-").map(Number);
  const midnight = Date.UTC(year, month - 1, day);
  return Math.round((midnight - Date.UTC(thisYear, thisMonth - 1, thisDay)) / 86400000);
}

/** 距今天 offset 天的说法；超出「大后天」时返回 undefined。 */
export function dayWord(offset: number) {
  return dayWords[offset];
}

/** 去掉句末标点并合并空白。 */
export function tidy(raw: string) {
  return raw
    .trim()
    .replace(/[\s。．.！!？?…~～]+$/u, "")
    .replace(/\s+/gu, " ");
}

export function isQuestion(raw: string, text: string) {
  return /[?？]/u.test(raw) || /(?:吗|么|没有|没)$/u.test(text);
}

const leadingPunctuation = /^[\s,，、;；:：。.]+/u;
const trailingPunctuation = /[\s,，、;；:：。.!！]+$/u;
const outerQuotes = /^["'“”‘’「」『』]([^"'“”‘’「」『』]+)["'“”‘’「」『』]$/u;
// 「提醒我别忘记买牛奶」记的是「买牛奶」，不是「别忘记买牛奶」。
const fillers = /^(?:请|麻烦|别忘了|别忘记|不要忘记|不用忘记|记得(?:要)?)/u;
const particles = /(?:了|吧|啦|哦|喽|咯|呗|呢|啊|呀|哈|哇|耶|谢谢|多谢)+$/u;
const referent = /(?:这|那)(?:一)?(?:条|项|件|个)(?:任务|待办|事项|事情|事)?$/u;

/**
 * 清洗任务名：去掉引号、首尾标点、口语填充词和句末语气词。
 * reference 为真时再去掉「这条」「这件事」这类指代后缀。
 */
export function cleanTitle(value: string, reference = false) {
  let title = value;
  for (let pass = 0; pass < 4; pass++) {
    const before = title;
    title = title
      .trim()
      .replace(outerQuotes, "$1")
      .replace(leadingPunctuation, "")
      .replace(fillers, "")
      .replace(/^(?:一下)(?=\S)/u, "")
      .replace(particles, "")
      .replace(trailingPunctuation, "");
    if (reference) title = title.replace(referent, "").replace(particles, "");
    title = title.replace(/\s+/gu, " ");
    if (title === before) break;
  }
  return title;
}

const compact = (value: string) => value.replace(/[\s\p{P}\p{S}]+/gu, "");

/** 任务名的字按原顺序出现，中间最多插入一个字：「喝了水」对应「喝水」。 */
function inOrder(name: string, body: string) {
  for (let start = body.indexOf(name[0]); start !== -1; start = body.indexOf(name[0], start + 1)) {
    let cursor = start;
    let matched = 1;
    for (let index = 1; index < name.length; index++) {
      const found = body.indexOf(name[index], cursor + 1);
      if (found === -1) break;
      cursor = found;
      matched++;
    }
    if (matched === name.length && cursor - start + 1 <= name.length + 1) return true;
  }
  return false;
}

export type Affinity = "full" | "partial";

/**
 * 判断一句话和某个任务名是不是在说同一件事。
 * full：任务名完整出现，允许中文常见的宾语前置（「洗衣服」→「衣服洗好了」）或插入一个字。
 * partial：任务名里连续的一半以上出现，例如「快递拿到了」对应「取快递」。
 */
export function affinity(title: string, text: string): Affinity | undefined {
  const name = compact(title);
  const body = compact(text);
  if (!name || !body) return undefined;
  if (body.includes(name)) return "full";
  for (let start = 1; start < name.length; start++) {
    if (body.includes(name.slice(start) + name.slice(0, start))) return "full";
  }
  if (inOrder(name, body)) return "full";
  if (name.length < 2) return undefined;

  let longest = 0;
  for (let from = 0; from < name.length; from++) {
    for (let to = from + longest + 1; to <= name.length; to++) {
      if (body.includes(name.slice(from, to))) longest = to - from;
    }
  }
  return longest >= 2 && longest * 2 >= name.length ? "partial" : undefined;
}

/** 句末有「了 / 完 / 好 / 搞定 / 一半」等标记，才算是在陈述一件事的进度。 */
const completionCue = /(?:了|完|好|妥|搞定|办妥|完事|一半|ok)[吧呗哦呢啊呀～~]*$/iu;

// 否定、计划、忘记都不是「做完了」：「牛奶没买好」「我要去买牛奶了」「忘记吃药了」。
const notDone =
  /没|不|未|别|忘记|忘了|还要|还得|需要|必须|打算|准备|应该|记得|要去|得去|一半|部分/u;

export function statesCompletion(text: string) {
  return completionCue.test(text) && !notDone.test(text);
}

/** 句末像在说「做完了」，但带着否定、计划或忘记：「忘记吃药了」「我要去买牛奶了」。 */
export function deniesCompletion(text: string) {
  return completionCue.test(text) && notDone.test(text);
}

const LEAD = "(?:请|麻烦|帮我|给我|替我)?";
const REFERENCE = "(?:这|那)(?:一)?(?:条|项|件|个)(?:任务|待办|事项|事情|事)?";

function parseChat(text: string): Command | undefined {
  if (/^(?:你|您)好|^嗨$|^哈喽$|^哈啰$|^hello$|^hi$|^hey$/iu.test(text))
    return { action: "chat", kind: "greet" };
  if (/^(?:谢谢|多谢|感谢|谢啦|辛苦了|thanks|thank you)/iu.test(text))
    return { action: "chat", kind: "thanks" };
  if (/^(?:取消|算了|不用了)$/u.test(text)) return { action: "chat", kind: "cancel" };
  if (
    /^(?:帮助|help|使用说明|怎么用|怎么操作|你会什么|能做什么|有什么功能|可以做什么)$/iu.test(text)
  )
    return { action: "chat", kind: "help" };
  return undefined;
}

function parseAdd(text: string, question: boolean): Command | undefined {
  const add = text.match(
    /^(?:请|麻烦|好的|嗯)?(?:帮我|给我|替我|帮忙)?(?:再|也)?(?:记一下|记一条|记下|记住|提醒我|添加(?:一条|一个|一项|个)?(?:待办|任务|事项)?|新增(?:一条|一个|一项|个)?(?:待办|任务|事项)?|加(?:一条|一个|一项|个)(?:待办|任务)?|建(?:一条|一个|个)(?:待办|任务)?)[：:，,\s]*(?:一下)?(.*)$/u,
  );
  if (!add) return undefined;
  // 「提醒我今天有哪些任务到期？」是在问，不是在记。
  if (question && /有哪些|有什么|有没有|到期/u.test(add[1])) return parseList(text);
  const when = add[1].match(/^(今天|明天|后天|大后天)\s*(.*)$/u);
  const title = cleanTitle(when ? when[2] : add[1]);
  return when && title
    ? { action: "add", title, dueDate: localDate(dayWords.indexOf(when[1])) }
    : { action: "add", title };
}

function parseBatch(text: string): Command | undefined {
  // 「都」「全部」必须独立出现，避免把「删除成都出差」当成批量操作。
  const every =
    /(?:^|[，,])(?:的)?(?:全部|所有|都)|(?:删除|删掉|移除|清掉|清理|取消)(?:全部|所有)|把[^，,]{0,8}(?:全部|所有|都)|(?:任务|待办|清单|事项)(?:全部|都|全都)|清空/u;
  if (!every.test(text)) return undefined;
  if (/(?:删除|删掉|移除|去掉|清掉|清理|清空)/u.test(text))
    return { action: "deleteAll", scope: /已完成|完成(?:的|了的)/u.test(text) ? "done" : "all" };
  if (/(?:完成|搞定|做完|勾掉|勾选)/u.test(text) && !/未完成|没完成|没有完成/u.test(text))
    return { action: "completeAll", scope: /待办|未完成/u.test(text) ? "open" : "all" };
  return undefined;
}

function parseList(text: string): Command {
  let filter: ListFilter = "all";
  if (
    /未完成|没完成|没有完成|没做完|没做的|没干的|还有什么|还有哪些|待处理|要做的?$|要做(?:什么|啥)|还要做/u.test(
      text,
    )
  )
    filter = "open";
  else if (/已完成|已经完成|做完的|完成的/u.test(text)) filter = "done";

  const day = text.match(/今天|明天|后天|大后天/u)?.[0];
  if (day && /到期|有哪些|有什么|要做什么|要干什么|要做啥|做啥|需要做什么|做什么/u.test(text))
    return { action: "list", filter: "open", dueDate: localDate(dayWords.indexOf(day)) };
  if (/到期/u.test(text)) return { action: "list", filter: "open", dueDate: "any" };
  return { action: "list", filter };
}

const LIST_NOUN = /清单|任务|待办|事项|安排/u;
const LIST_VIEW =
  /^(?:请|麻烦|帮我|给我|再|也|那|那么)*(?:都)?(?:看一?看|看看|查看|查一查|查询|列出|列一下|列出来|显示|展示|报一下|说一说|说说|告诉我|念一下|读一下|我(?:的)?|有(?:哪些|什么)|还有|清单|待办|任务|全部|所有)/u;

function parseChange(text: string): Command | undefined {
  const patterns: [Action, RegExp][] = [
    [
      "reopen",
      new RegExp(
        `^${LEAD}(?:把|将)?(.+?)(?:${REFERENCE})?(?:标记为|设为|设置为|改成|改为|改回|恢复为|恢复成)(?:未完成|没完成|待办|未做)(?:状态)?$`,
        "u",
      ),
    ],
    [
      "complete",
      new RegExp(
        `^${LEAD}(?:把|将)?(.+?)(?:${REFERENCE})?(?:标记为|设为|设置为|标记成|改成|改为)(?:为)?(?:已)?完成(?:了|啦|吧)?$`,
        "u",
      ),
    ],
    [
      "complete",
      /^(.+?)(?:已经|已)(?:完成了|做完了|搞定了|办完了|弄完了|弄好了|做好了|办好了|完事了)$/u,
    ],
    ["complete", /^(.+?)(?:已经|已)?(?:完成|搞定|办妥)(?:了|啦)?$/u],
    [
      "delete",
      new RegExp(`^${LEAD}(?:删掉|删除|移除|去掉|清掉|取消|撤掉)(?:一下|下)?\\s*(.+)$`, "u"),
    ],
    [
      "delete",
      new RegExp(
        `^${LEAD}(?:把|将)?(.+?)(?:${REFERENCE})?(?:删掉|删除|移除|去掉|不要了|不用了|取消了|撤了)(?:吧|了|啦|哦)?$`,
        "u",
      ),
    ],
  ];
  for (const [action, pattern] of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const title = cleanTitle(match[1], true);
    if (
      action === "delete" &&
      /^(?:全部|所有|清单|任务|待办)(?:任务|待办)?$|(?:所有|全部)?已经?完成(?:的|了的)(?:任务|待办)?$/u.test(
        title,
      )
    )
      return { action: "deleteAll", scope: /完成/u.test(title) ? "done" : "all" };
    if (action === "complete" && /^(?:任务|待办|所有?任务|所有?待办)$/.test(title))
      return { action: "completeAll", scope: "open" };
    return { action, title };
  }
  return undefined;
}

/** 解析一句话。question 为真表示这句话带有疑问，调用方据此拒绝改动清单。 */
export function parseCommand(text: string, question = false): Command | undefined {
  const hasStatusWord = /未完成|没完成|没做完|已完成|已经完成|做完的/u.test(text);
  // 「今天有哪些任务到期？」「明天要做什么？」不一定以查看词开头。
  const asksAboutDay =
    /今天|明天|后天|大后天/u.test(text) && /到期|有哪些|有什么|要做什么|要干什么/u.test(text);
  return (
    parseChat(text) ??
    parseAdd(text, question) ??
    parseBatch(text) ??
    (/^(?:撤销|撤回|回退|undo)(?:上一步|上一次|刚才(?:的)?(?:操作|那步))?$/iu.test(text)
      ? ({ action: "undo" } as Command)
      : undefined) ??
    parseChange(text) ??
    ((LIST_NOUN.test(text) && LIST_VIEW.test(text)) || hasStatusWord || asksAboutDay
      ? parseList(text)
      : undefined)
  );
}
