import type { ChatMessage } from "../shared/chat.ts";
import type { TaskStore } from "./task-store.ts";
import {
  affinity,
  type Action,
  type Batch,
  type Change,
  type Command,
  dayWord,
  daysFromToday,
  deniesCompletion,
  isQuestion,
  localDate,
  parseCommand,
  statesCompletion,
  tidy,
} from "./nlu.ts";
import { interpretWithDeepSeek, readIntent } from "./model.ts";

type Task = ReturnType<TaskStore["list"]>[number];
type Addition = Extract<Command, { action: "add" }>;
type Mutation = Change | Batch | Addition;
type Step = { description: string; revert: () => void };
type Pending = { kind: "choice"; action: Action } | { kind: "confirm"; command: Mutation };

const welcome = "你好，欢迎使用小明智能体。";
const help =
  "可以说「记一下洗衣服」新增待办，「看看清单」查询，「衣服洗好了」完成，「删除洗衣服」删除；操作错了回复「撤销」。";
const chat = {
  greet: "你好！我是小明。" + help,
  thanks: "不客气！",
  help,
  cancel: "好的，没有需要取消的操作。",
} as const;
const verbs = {
  add: "添加",
  complete: "完成",
  delete: "删除",
  reopen: "恢复",
} as const;
const cancelWords = /^(?:算了|取消|不用了|不要|不用|不)$/u;
const keepList = () => "清单保持原样。" + help;

const isBatch = (command: Mutation): command is Batch =>
  command.action === "completeAll" || command.action === "deleteAll";

const CONFIRM_TAIL = "吗？请回复“确认”或“取消”。";

/** 小明的追问和确认都写在上一条回复里，刷新页面或重启服务后仍能接上。 */
function readPending(content: string): Pending | undefined {
  const choice = content.match(/^你要(删除|完成|恢复)哪一项？请回复序号。\n/u);
  if (choice) {
    const actions = { 删除: "delete", 完成: "complete", 恢复: "reopen" } as const;
    return { kind: "choice", action: actions[choice[1] as keyof typeof actions] };
  }

  const single = content.match(
    /^要(添加|删除|完成)待办「([^「」\r\n]+)」吗？请回复“确认”或“取消”。$/u,
  );
  if (single) {
    const actions = { 添加: "add", 删除: "delete", 完成: "complete" } as const;
    return {
      kind: "confirm",
      command: { action: actions[single[1] as keyof typeof actions], title: single[2] },
    };
  }

  const batch = content.match(
    /^要(删除全部|删除|完成) (\d+) 条(已完成的)?(?:任务|待办)吗？请回复“确认”或“取消”。$/u,
  );
  if (!batch) return undefined;
  return {
    kind: "confirm",
    command:
      batch[1] === "完成"
        ? { action: "completeAll", scope: "open" }
        : { action: "deleteAll", scope: batch[3] ? "done" : "all" },
  };
}

export function createAgent(
  tasks: TaskStore,
  interpret = process.env.DEEPSEEK_API_KEY ? interpretWithDeepSeek : undefined,
) {
  // 只在本次服务运行期间保留，最多撤销最近 50 步。
  const undoLog: Step[] = [];

  function record(description: string, revert: () => void) {
    undoLog.push({ description, revert });
    if (undoLog.length > 50) undoLog.shift();
  }

  function undo() {
    const step = undoLog.pop();
    if (!step) return "没有可以撤销的操作。";
    step.revert();
    return "已撤销：" + step.description + "。";
  }

  function dayName(dueDate: string) {
    return dayWord(daysFromToday(dueDate)) ?? dueDate;
  }

  function describeDue(dueDate: string) {
    const days = daysFromToday(dueDate);
    return days < 0 ? "已逾期 " + -days + " 天" : dayName(dueDate) + "到期";
  }

  function describeTask(task: Task) {
    return (
      task.title.replace(/\s+/gu, " ") +
      (task.dueDate ? " · " + describeDue(task.dueDate) : "") +
      " · " +
      (task.done ? "已完成" : "待办")
    );
  }

  function askChoice(action: Action, matches: Task[]) {
    return (
      "你要" +
      verbs[action] +
      "哪一项？请回复序号。\n" +
      matches
        .map((task, index) => index + 1 + ". " + describeTask(task) + " #" + task.id.slice(0, 8))
        .join("\n")
    );
  }

  function renderList(entries: Task[], query: Extract<Command, { action: "list" }>) {
    const { filter, dueDate } = query;
    const onDay = (task: Task) =>
      !dueDate || (dueDate === "any" ? task.dueDate : task.dueDate === dueDate);
    if (dueDate && dueDate !== "any" && !entries.some((task) => onDay(task) && !task.done))
      return dayName(dueDate) + "没有到期的待办。";
    if (!entries.some(onDay))
      return filter === "all" && !dueDate ? "清单是空的。" : "当前没有符合条件的任务。";

    // 待办按到期日靠前排列，已完成按创建顺序。
    const byDue = (a: Task, b: Task) =>
      (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31");
    const groups = [];
    for (const [done, label] of [
      [false, "待办"],
      [true, "已完成"],
    ] as const) {
      if ((done && filter === "open") || (!done && filter === "done")) continue;
      const selected = entries.filter((task) => onDay(task) && task.done === done);
      if (!selected.length) continue;
      const scope = dueDate === "any" ? "有到期日的" : dueDate ? dayName(dueDate) + "到期 · " : "";
      // 已经按某一天筛选时，不必在每条任务后面重复到期日。
      const showDue = !dueDate || dueDate === "any";
      groups.push(
        scope +
          label +
          "（" +
          selected.length +
          "）\n" +
          (done ? selected : selected.toSorted(byDue))
            .map(
              (task) =>
                "· " +
                task.title +
                (showDue && task.dueDate ? " · " + describeDue(task.dueDate) : ""),
            )
            .join("\n"),
      );
    }
    return groups.join("\n\n") || "当前没有符合条件的任务。";
  }

  /** 精确同名优先；否则按「任务名包含关键词」匹配，完成和查询还接受反向包含。 */
  function resolve(title: string, action: Action | "status") {
    const entries = tasks.list();
    const exact = entries.filter((task) => task.title === title);
    if (exact.length) return exact;
    if (title.length < 2) return [];
    const loose = entries.filter(
      (task) => task.title.includes(title) || (action !== "delete" && title.includes(task.title)),
    );
    const wanted = (task: Task) =>
      action === "complete" ? !task.done : action === "reopen" ? task.done : true;
    return loose.some(wanted) ? loose.filter(wanted) : loose;
  }

  function changeTask(action: Action, task: Task) {
    if (action === "delete") {
      const index = tasks.list().findIndex((item) => item.id === task.id);
      record("删除「" + task.title + "」", () => tasks.insert(task, index));
      tasks.remove(task.id);
      return "已删除「" + task.title + "」。";
    }
    const done = action === "complete";
    if (task.done === done)
      return "「" + task.title + "」" + (done ? "已经完成了。" : "本来就是待办状态。");
    record(verbs[action] + "「" + task.title + "」", () =>
      tasks.update(task.id, { done: task.done }),
    );
    tasks.update(task.id, { done });
    return done ? "已完成「" + task.title + "」。" : "已把「" + task.title + "」改回待办。";
  }

  function batchTargets(command: Batch) {
    const entries = tasks.list();
    return command.action === "completeAll"
      ? entries.filter((task) => !task.done)
      : entries.filter((task) => command.scope === "all" || task.done);
  }

  const batchEmpty = (command: Batch) =>
    command.action === "completeAll" ? "没有待办的任务。" : "没有符合条件的任务。";

  function askConfirm(command: Mutation) {
    if (!isBatch(command))
      return "要" + verbs[command.action] + "待办「" + command.title + "」" + CONFIRM_TAIL;
    const count = batchTargets(command).length;
    const subject =
      command.action === "completeAll"
        ? "完成 " + count + " 条待办"
        : command.scope === "done"
          ? "删除 " + count + " 条已完成的任务"
          : "删除全部 " + count + " 条任务";
    return "要" + subject + CONFIRM_TAIL;
  }

  function runBatch(command: Batch) {
    const entries = tasks.list();
    const targets = entries.filter((task) =>
      command.action === "completeAll" ? !task.done : command.scope === "all" || task.done,
    );
    if (!targets.length) return batchEmpty(command);
    const affected = targets.map((task) => ({ task, index: entries.indexOf(task) }));
    if (command.action === "deleteAll") {
      record("删除 " + affected.length + " 条任务", () => {
        for (const { task, index } of affected) tasks.insert(task, index);
      });
      for (const { task } of affected) tasks.remove(task.id);
      return "已删除 " + affected.length + " 条任务。回复「撤销」可以恢复。";
    }
    record("完成 " + affected.length + " 条待办", () => {
      for (const { task } of affected) tasks.update(task.id, { done: false });
    });
    for (const { task } of affected) tasks.update(task.id, { done: true });
    return "已把 " + affected.length + " 条待办标记为完成。";
  }

  function applyCommand(command: Change | Addition) {
    const title = command.title.trim();
    if (command.action === "add") {
      if (!title || title.length > 200) return "请提供 1 至 200 个字符的任务名称。";
      // 同名的未完成待办只保留一条；再次提醒时更新到期日。
      const existing = tasks.list().find((task) => !task.done && task.title === title);
      if (existing) {
        if (command.dueDate && command.dueDate !== existing.dueDate) {
          const previous = existing.dueDate;
          record("修改「" + title + "」的到期日", () =>
            tasks.update(existing.id, previous ? { dueDate: previous } : {}),
          );
          tasks.update(existing.id, { dueDate: command.dueDate });
          return (
            "清单里已有「" +
            title +
            "」，已把到期日" +
            (previous ? "改为" : "设为") +
            dayName(command.dueDate) +
            "。"
          );
        }
        return (
          "清单里已经有待办「" +
          title +
          "」了" +
          (existing.dueDate ? "，" + describeDue(existing.dueDate) + "。" : "。")
        );
      }
      const task = tasks.create(title, command.dueDate);
      record(verbs.add + "「" + title + "」", () => tasks.remove(task.id));
      return (
        "已添加待办「" +
        title +
        "」" +
        (command.dueDate ? "，" + describeDue(command.dueDate) + "。" : "。")
      );
    }

    const matches = resolve(title, command.action);
    if (!matches.length) return "找不到「" + title + "」，可以先说「看看清单」。";
    return matches.length > 1
      ? askChoice(command.action, matches)
      : changeTask(command.action, matches[0]);
  }

  function answerPending(previousReply: string, text: string) {
    const prefix = welcome + "\n";
    const content = previousReply.startsWith(prefix)
      ? previousReply.slice(prefix.length)
      : previousReply;
    const pending = readPending(content);
    if (!pending) return undefined;
    if (cancelWords.test(text)) return "好的，清单保持原样。";

    if (pending.kind === "choice") {
      const choice = text.match(/^第?([1-9]\d*|[一二两三四五六七八九十])(?:个|项|条)?$/u);
      if (!choice) return undefined;
      const index = /^\d+$/u.test(choice[1])
        ? Number(choice[1])
        : "一二三四五六七八九十".indexOf(choice[1].replace("两", "二")) + 1;
      const line = content.split("\n")[index];
      const ref = line?.match(/ #([a-f0-9]{8})$/u)?.[1];
      if (!ref) return content; // 序号超出范围，原样再问一次
      const matches = tasks.list().filter((task) => task.id.startsWith(ref));
      if (matches.length !== 1) return "候选任务已变动，请重新查看清单后指定任务。";
      return changeTask(pending.action, matches[0]);
    }

    if (!/^(?:确认|确定|好的|好|是的|对|要|可以|嗯|ok)$/iu.test(text)) return undefined;
    const { command } = pending;
    return isBatch(command) ? runBatch(command) : applyCommand(command);
  }

  /** 按匹配强度挑出这句话可能指的任务；有完整匹配时忽略弱匹配。 */
  function rank(candidates: Task[], text: string) {
    const scored = candidates
      .map((task) => ({ task, level: affinity(task.title, text) }))
      .filter(
        (item): item is { task: Task; level: "full" | "partial" } => item.level !== undefined,
      );
    const full = scored.filter((item) => item.level === "full");
    return (full.length ? full : scored).map((item) => item.task);
  }

  const status = (task: Task) =>
    "「" +
    task.title +
    "」" +
    (task.done ? "已经完成了。" : "还没完成。") +
    (!task.done && task.dueDate ? describeDue(task.dueDate) + "。" : "");

  function describe(matches: Task[]) {
    if (!matches.length) return undefined;
    return matches.length === 1
      ? status(matches[0])
      : "有几条相近的任务：\n" +
          matches.map((task, index) => index + 1 + ". " + describeTask(task)).join("\n");
  }

  /** 「衣服洗好了」「快递拿到了」没有指令词，按任务名的字面重合找出说的是哪条待办。 */
  function guessCompletion(text: string) {
    if (!statesCompletion(text)) return undefined;
    const entries = tasks.list();
    const open = rank(
      entries.filter((task) => !task.done),
      text,
    );
    if (open.length > 1) return askChoice("complete", open);
    if (open.length === 1) return changeTask("complete", open[0]);
    // 「快递取好了」说第二遍时，对应的待办其实已经完成了。
    const done = rank(
      entries.filter((task) => task.done),
      text,
    );
    return done.length === 1 ? status(done[0]) : undefined;
  }

  /** 规则没有识别时，可选用模型解释这一句话。 */
  async function fallback(raw: string, hesitant: boolean) {
    if (!interpret || raw.length > 500) return help;
    let inferred;
    try {
      inferred = readIntent(await interpret(raw));
    } catch {
      return help;
    }
    if (!inferred) return help;
    if (inferred.action === "list")
      return renderList(tasks.list(), {
        action: "list",
        filter: inferred.filter === "today" ? "open" : inferred.filter,
        ...(inferred.filter === "today" && { dueDate: localDate() }),
      });
    if (hesitant) return keepList();
    return askConfirm({ action: inferred.action, title: inferred.title });
  }

  async function respond(messages: ChatMessage[]): Promise<string> {
    const raw = messages.at(-1)!.content.trim();
    const text = tidy(raw);
    const previous = messages.at(-2);
    const question = isQuestion(raw, text);
    // 疑问、否定和假设都不改动清单。
    const blocked = question || /^(?:别|不要|不用)/u.test(text) || /还没|没有|尚未/u.test(text);

    if (!question && previous?.role === "assistant") {
      const answer = answerPending(previous.content, text);
      if (answer !== undefined) return answer;
    }

    const command = parseCommand(text, question);
    // 「我忘记吃药了」不是指令，句末的「了」也不代表做完了。
    const hesitant = blocked || (!command && deniesCompletion(text));
    if (!command) {
      const guessed = hesitant ? undefined : guessCompletion(text);
      if (guessed) return guessed;
      // 「牛奶买好了吗？」「牛奶还没买好」只是在说进度，改动清单之前先回答现状。
      const answer = hesitant ? describe(rank(tasks.list(), text)) : undefined;
      if (answer) return answer;
      return fallback(raw, hesitant);
    }

    switch (command.action) {
      case "chat":
        return chat[command.kind];
      case "list":
        return renderList(tasks.list(), command);
      case "undo":
        return undo();
      case "add":
        return hesitant ? keepList() : applyCommand(command);
      case "complete":
      case "delete":
      case "reopen":
        return hesitant
          ? (describe(resolve(command.title, "status")) ??
              describe(rank(tasks.list(), text)) ??
              keepList())
          : applyCommand(command);
      default:
        if (hesitant) {
          const entries = tasks.list();
          const open = entries.filter((task) => !task.done).length;
          return "现在有 " + open + " 条待办、" + (entries.length - open) + " 条已完成。";
        }
        return batchTargets(command).length ? askConfirm(command) : batchEmpty(command);
    }
  }

  return async (messages: ChatMessage[]): Promise<string> => {
    const reply = await respond(messages);
    if (messages.length > 1) return reply;
    if (reply === chat.greet) return welcome + help;
    return welcome + "\n" + reply;
  };
}
