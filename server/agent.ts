import type { ChatMessage } from "../shared/chat.ts";
import type { TaskStore } from "./task-store.ts";
import { interpretWithDeepSeek, readIntent } from "./model.ts";

type Task = ReturnType<TaskStore["list"]>[number];
type Command =
  | { action: "add"; title: string; dueDate?: string }
  | { action: "complete" | "delete"; title: string }
  | { action: "list"; filter: "all" | "open" | "done" | "today" };

const help = "可以说「提醒我买牛奶」「看看我的待办」「牛奶买好了」或「删除买牛奶」。";

function localDate(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function parseCommand(text: string): Command | undefined {
  const add = text.match(
    /^(?:请)?(?:帮我|给我)?(?:再)?(?:记一下|记一条|记下|提醒我|添加(?:一条)?(?:待办|任务)?|新增(?:一条)?(?:待办|任务)?)[：:\s]*(.*)$/u,
  );
  if (add) {
    const when = add[1].trim().match(/^(今天|明天|后天)\s*(.*)$/u);
    if (when)
      return {
        action: "add",
        title: when[2],
        dueDate: localDate(["今天", "明天", "后天"].indexOf(when[1])),
      };
    return { action: "add", title: add[1].trim() };
  }
  if (/今天/u.test(text) && /到期/u.test(text) && /哪些|什么|查看|看看|列出/u.test(text))
    return { action: "list", filter: "today" };

  if (
    /^(?:(?:再)?(?:给我|帮我)?(?:看一?看|看看|查看|列出)|我有(?:哪些|什么)|有哪些|还有哪些|清单$|待办$)/u.test(
      text,
    ) &&
    /清单|任务|待办/u.test(text)
  ) {
    const filter = /未完成|没完成|待处理/u.test(text)
      ? "open"
      : /已完成/u.test(text)
        ? "done"
        : "all";
    return { action: "list", filter };
  }
  const remove =
    text.match(/^(?:请)?(?:帮我)?(?:删掉|删除|移除)\s*(.+)$/u) ??
    text.match(
      /^(?:请)?(?:帮我)?(?:把|将)?(.+?)(?:这条(?:任务|待办)?|这项(?:任务|待办)?)?\s*(?:删掉|删除|移除)(?:了|吧)?$/u,
    );
  if (remove) return { action: "delete", title: remove[1].trim() };
  const mark =
    text.match(/^(?:把|将)?(.+?)(?:标记为|设为)(?:已)?完成$/u) ??
    text.match(/^(.+?)(?:已经|已)?(?:完成了|做完了|搞定了)$/u);
  if (mark) return { action: "complete", title: mark[1].trim() };
  // 中文常把宾语放在句首，例如「衣服洗好了」对应清单里的「洗衣服」。
  const finished = text.match(
    /^(.+?)(?:已经|已)?(买|取|洗|写|交|寄|看|读|修|做)(?:好了|完了|到了)$/u,
  );
  if (finished) return { action: "complete", title: finished[2] + finished[1] };
  return undefined;
}

function renderList(tasks: Task[], filter: Extract<Command, { action: "list" }>["filter"]): string {
  if (filter === "today") {
    const today = localDate();
    const due = tasks.filter((task) => !task.done && task.dueDate === today);
    return due.length ? "今天到期 · " + renderList(due, "open") : "今天没有到期的待办。";
  }
  const groups = [];
  for (const [done, label] of [
    [false, "待办"],
    [true, "已完成"],
  ] as const) {
    if ((done && filter === "open") || (!done && filter === "done")) continue;
    const entries = tasks.filter((task) => task.done === done);
    if (entries.length)
      groups.push(
        label +
          "（" +
          entries.length +
          "）\n" +
          entries
            .map((task) => "· " + task.title + (task.dueDate ? " · " + task.dueDate : ""))
            .join("\n"),
      );
  }
  return groups.join("\n\n") || (filter === "all" ? "清单是空的。" : "当前没有符合条件的任务。");
}

function applyCommand(tasks: TaskStore, command: Command): string {
  const entries = tasks.list();
  if (command.action === "list") return renderList(entries, command.filter);
  const title = command.title.trim();
  if (!title || title.length > 200) return "请提供 1 至 200 个字符的任务名称。";
  if (command.action === "add") {
    const existing = entries.find(
      (task) => task.title === title && !task.done && task.dueDate === command.dueDate,
    );
    if (existing) return "清单里已经有待办「" + title + "」了。";
    tasks.create(title, command.dueDate);
    return (
      "已添加待办「" + title + "」" + (command.dueDate ? "，" + command.dueDate + " 到期。" : "。")
    );
  }
  const exact = entries.filter((task) => task.title === title);
  let matches = exact.length ? exact : entries.filter((task) => task.title.includes(title));
  if (command.action === "complete" && matches.some((task) => !task.done))
    matches = matches.filter((task) => !task.done);
  if (!matches.length) return "找不到「" + title + "」，可以先说「看看清单」。";
  if (matches.length > 1) {
    const verb = command.action === "delete" ? "删除" : "完成";
    const choices = matches.map(
      (task, i) =>
        i +
        1 +
        ". " +
        task.title.replace(/\s+/gu, " ") +
        (task.dueDate ? " · " + task.dueDate : "") +
        " · " +
        (task.done ? "已完成" : "待办") +
        " #" +
        task.id.slice(0, 8),
    );
    return "你要" + verb + "哪一项？请回复序号。\n" + choices.join("\n");
  }
  return changeTask(tasks, command.action, matches[0]);
}

function changeTask(tasks: TaskStore, action: "delete" | "complete", task: Task) {
  if (action === "delete") {
    tasks.remove(task.id);
    return "已删除「" + task.title + "」。";
  }
  if (task.done) return "「" + task.title + "」已经完成了。";
  tasks.update(task.id, { done: true });
  return "已完成「" + task.title + "」。";
}

function answerChoice(tasks: TaskStore, text: string, previous?: ChatMessage) {
  if (previous?.role !== "assistant") return;
  const prompt = previous.content.match(/^你要(删除|完成)哪一项？请回复序号。\n/u);
  if (!prompt) return;
  if (/^(?:算了|取消|不用了)$/u.test(text)) return "好的，清单保持原样。";
  const choice = text.match(/^第?([1-9]\d*|[一二两三四五六七八九十])(?:个|项|条)?$/u);
  if (!choice) return;
  const index =
    Number(choice[1]) || "一二三四五六七八九十".indexOf(choice[1].replace("两", "二")) + 1;
  const line = previous.content.split("\n")[index];
  const ref = line?.match(/ #([a-f0-9]{8})$/u)?.[1];
  if (!ref) return previous.content;
  const matches = tasks.list().filter((task) => task.id.startsWith(ref));
  if (matches.length !== 1) return "候选任务已变动，请重新查看清单后指定任务。";
  return changeTask(tasks, prompt[1] === "删除" ? "delete" : "complete", matches[0]);
}

const verbs = { add: "添加", delete: "删除", complete: "完成" } as const;

export function createAgent(
  tasks: TaskStore,
  interpret = process.env.DEEPSEEK_API_KEY ? interpretWithDeepSeek : undefined,
) {
  return async (messages: ChatMessage[]): Promise<string> => {
    const raw = messages.at(-1)!.content.trim();
    const text = raw.replace(/[。！？!?]+$/u, "");
    const previous = messages.at(-2);
    if (!/[?？]/u.test(raw)) {
      const choice = answerChoice(tasks, text, previous);
      if (choice) return choice;
      const confirm =
        previous?.role === "assistant" &&
        previous.content.match(
          /^要(添加|删除|完成)待办「([^「」\r\n]+)」吗？请回复“确认”或“取消”。$/u,
        );
      if (confirm) {
        if (/^(取消|不用了|算了)$/u.test(text)) return "已取消。";
        if (text === "确认") {
          const action =
            confirm[1] === "添加" ? "add" : confirm[1] === "删除" ? "delete" : "complete";
          return applyCommand(tasks, { action, title: confirm[2] });
        }
      }
    }
    const command = parseCommand(text);
    const cautious = /[?？]|(?:吗|么)$|^(?:别|不要|不用)|还没|没有|尚未/u.test(raw);
    if (command) {
      if (command.action !== "list" && cautious) return "清单保持原样。" + help;
      return applyCommand(tasks, command);
    }
    if (!interpret || text.length > 500) return help;
    let inferred;
    try {
      inferred = readIntent(await interpret(raw));
    } catch {
      return help;
    }
    if (!inferred) return help;
    if (inferred.action === "list") return applyCommand(tasks, inferred);
    if (cautious) return "清单保持原样。" + help;
    return (
      "要" + verbs[inferred.action] + "待办「" + inferred.title + "」吗？请回复“确认”或“取消”。"
    );
  };
}
