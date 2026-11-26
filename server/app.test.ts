import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { createApp } from "./app.ts";
import { createAgent } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function startTestApp(t: TestContext, useAgent = false, existingFile?: string) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = existingFile ?? join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const app = createApp({
    tasks: createJsonTaskStore(filename),
    reply: useAgent
      ? undefined
      : async (messages) => {
          conversations.push(messages);
          return "收到";
        },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  return { request, conversations, filename };
}

async function startConversation(t: TestContext, existingFile?: string) {
  const { request, filename } = await startTestApp(t, true, existingFile);
  const messages: ChatMessage[] = [];
  async function say(content: string) {
    messages.push({ role: "user", content });
    const { status, body } = await request("POST", "/api/chat", { messages });
    assert.equal(status, 200);
    messages.push({ role: "assistant", content: body.reply });
    return String(body.reply);
  }
  return { say, filename, request };
}

test("按招聘题中的六轮对话操作，新的服务实例仍能读出最后的清单", async (t) => {
  const { say, filename, request } = await startConversation(t);
  assert.match(await say("帮我记一下买牛奶"), /买牛奶/);
  assert.match(await say("再记一条取快递"), /取快递/);
  const list = await say("我有哪些任务？");
  assert.match(list, /待办/);
  assert.match(list, /买牛奶/);
  assert.match(list, /取快递/);
  await say("牛奶买好了");
  const snapshot = (await request("GET", "/api/tasks")).body;
  assert.deepEqual(
    snapshot.map(({ title, done }: { title: string; done: boolean }) => [title, done]),
    [
      ["买牛奶", true],
      ["取快递", false],
    ],
  );
  await say("取快递这条删掉吧");
  for (const answer of [
    await say("再给我看看清单"),
    await (await startConversation(t, filename)).say("看看我的待办"),
  ]) {
    assert.match(answer, /已完成[^]*买牛奶/);
    assert.doesNotMatch(answer, /快递/);
  }
});

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, { status: 200, body: { ...task, title: "买面包", done: true } });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("今天到期只列今日未完成任务，并保留到期日供任务 API 查询", async (t) => {
  const { say, request } = await startConversation(t);
  await say("提醒我今天交报告");
  await say("提醒我明天取快递");
  await say("提醒我洗衣服");
  const answer = await say("今天有哪些任务到期？");
  assert.match(answer, /交报告/);
  assert.doesNotMatch(answer, /快递|洗衣服/);
  const tasks = (await request("GET", "/api/tasks")).body;
  assert.match(
    tasks.find((task: { title: string }) => task.title === "交报告").dueDate,
    /^\d{4}-\d{2}-\d{2}$/,
  );
  await say("报告交好了");
  assert.match(await say("今天有哪些任务到期？"), /没有/);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, priority: 1 };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });

  const invalid = await request("POST", "/api/chat", { messages: messages.slice(0, 2) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
});

test("重试添加、同名关键词、否定和疑问都不会误删或误完成", async (t) => {
  const { say, request } = await startConversation(t);
  await say("提醒我买低脂牛奶");
  await say("提醒我买低脂牛奶");
  await say("提醒我买全脂牛奶");
  assert.match(await say("删除牛奶"), /买低脂牛奶[^]*买全脂牛奶/);
  assert.equal((await request("GET", "/api/tasks")).body.length, 2);
  await say("第二个");
  await say("低脂牛奶买好了？");
  await say("别把低脂牛奶删掉");
  const items = (await request("GET", "/api/tasks")).body;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "买低脂牛奶");
  assert.equal(items[0].done, false);
  await say("提醒我洗衣服");
  assert.match(await say("衣服洗好了"), /已完成「洗衣服」/);
});

test("模型解释口语后由用户确认，模型出错仍能使用本地指令", async (t) => {
  const { filename } = await startTestApp(t);
  const tasks = createJsonTaskStore(filename);
  let result = '{"action":"add","title":"整理书架"}';
  const agent = createAgent(tasks, async () => {
    if (!result) throw new Error("timeout");
    return result;
  });
  const utterance: ChatMessage = { role: "user", content: "整理书架这事替我留个备忘" };
  const question = await agent([utterance]);
  assert.match(question, /整理书架.*确认/);
  assert.equal(tasks.list().length, 0);
  await agent([
    utterance,
    { role: "assistant", content: question },
    { role: "user", content: "确认" },
  ]);
  assert.equal(tasks.list()[0].title, "整理书架");
  for (const content of ["", "not-json", '{"action":"deleteAll"}']) {
    result = content;
    assert.match(await agent([utterance]), /可以说/);
  }
  assert.match(await agent([{ role: "user", content: "看看清单" }]), /整理书架/);
  assert.equal(tasks.list().length, 1);
});

test("没有指令词的完成说法按任务名的字面重合找到待办", async (t) => {
  const { say, request } = await startConversation(t);
  const pairs = [
    ["取快递", "快递拿到了"],
    ["剪头发", "头发剪了"],
    ["发邮件", "邮件发了"],
    ["吃药", "药吃了"],
    ["开会", "会开完了"],
    ["还房贷", "房贷还了"],
    ["预约牙医", "预约好牙医了"],
  ];
  const done = async () =>
    (await request("GET", "/api/tasks")).body
      .filter((task: { done: boolean }) => task.done)
      .map((task: { title: string }) => task.title);
  for (const [title] of pairs) await say("记一下" + title);
  assert.deepEqual(await done(), []);
  for (const [title, utterance] of pairs) {
    assert.match(await say(utterance), new RegExp("已完成「" + title + "」"));
  }
  assert.deepEqual(
    await done(),
    pairs.map(([title]) => title),
  );
});

test("任务名会去掉口语填充词、标点和语气词", async (t) => {
  const { say, request } = await startConversation(t);
  await say("帮我记一下，给妈妈打电话");
  await say("提醒我别忘记买牛奶");
  await say("记一下「洗衣服」");
  const titles = async () =>
    (await request("GET", "/api/tasks")).body.map((task: { title: string }) => task.title);
  assert.deepEqual(await titles(), ["给妈妈打电话", "买牛奶", "洗衣服"]);
  await say("删掉买牛奶吧");
  await say("帮我删除一下给妈妈打电话");
  assert.deepEqual(await titles(), ["洗衣服"]);
});

test("常见的查看说法都能列出清单", async (t) => {
  const { say } = await startConversation(t);
  await say("提醒我今天交报告");
  await say("记一下买牛奶");
  await say("记一下取快递");
  await say("牛奶买好了");
  for (const utterance of ["我的待办", "任务列表", "看看我的待办"]) {
    const answer = await say(utterance);
    assert.match(answer, /待办（2）/);
    assert.match(answer, /已完成（1）/);
  }
  for (const utterance of ["看看未完成的任务", "还有什么没做完的"]) {
    const answer = await say(utterance);
    assert.match(answer, /待办（2）/);
    assert.doesNotMatch(answer, /已完成/);
  }
  const finished = await say("看看已完成的");
  assert.match(finished, /已完成（1）/);
  assert.doesNotMatch(finished, /待办（/);
  assert.match(await say("今天要做什么？"), /交报告/);
  assert.match(await say("今天有哪些任务到期？"), /今天到期 · 待办（1）\n· 交报告$/);
  assert.match(await say("明天有什么任务？"), /明天没有到期的待办/);
});

test("指代不明确时先追问，确认序号后才改动", async (t) => {
  const { say, request } = await startConversation(t);
  await say("记一下取快递");
  await say("记一下寄快递");
  const question = await say("快递拿到了");
  assert.match(question, /你要完成哪一项？请回复序号。/);
  assert.match(question, /取快递[^]*寄快递/);
  assert.equal(
    (await request("GET", "/api/tasks")).body.some((task: { done: boolean }) => task.done),
    false,
  );
  assert.match(await say("第一个"), /已完成「取快递」/);
});

test("重复提醒同名待办不会新增，而是更新到期日", async (t) => {
  const { say, request } = await startConversation(t);
  const monthAndDay = (offset: number) => {
    const day = new Date();
    day.setDate(day.getDate() + offset);
    return day.getMonth() + 1 + "-" + day.getDate();
  };
  await say("记一下取快递");
  assert.match(await say("提醒我明天取快递"), /已有「取快递」，已把到期日设为明天/);
  assert.match(await say("提醒我后天取快递"), /已把到期日改为后天/);
  assert.match(await say("记一下取快递"), /已经有待办「取快递」/);
  const tasks = (await request("GET", "/api/tasks")).body;
  assert.equal(tasks.length, 1);
  const [title, done, dueDate] = [tasks[0].title, tasks[0].done, tasks[0].dueDate];
  assert.deepEqual(
    [title, done, dueDate.split("-").slice(1).map(Number).join("-")],
    ["取快递", false, monthAndDay(2)],
  );
});

test("批量操作先确认再执行，撤销后任务回到原来的位置", async (t) => {
  const { say, request } = await startConversation(t);
  const ids = async () =>
    (await request("GET", "/api/tasks")).body.map((task: { id: string }) => task.id);
  await say("记一下买牛奶");
  await say("记一下取快递");
  await say("记一下洗衣服");
  await say("牛奶买好了");
  const before = await ids();

  assert.match(await say("都删掉"), /要删除全部 3 条任务吗？/);
  assert.match(await say("取消"), /清单保持原样/);
  assert.deepEqual(await ids(), before);

  assert.match(await say("删除已完成的任务"), /要删除 1 条已完成的任务吗？/);
  assert.match(await say("确认"), /已删除 1 条任务/);
  assert.deepEqual(await ids(), before.slice(1));
  assert.match(await say("撤销"), /已撤销/);
  assert.deepEqual(await ids(), before);
  assert.equal((await request("GET", "/api/tasks")).body[0].done, true);

  assert.match(await say("全部标记为完成"), /要完成 2 条待办吗？/);
  assert.match(await say("确认"), /已把 2 条待办标记为完成/);
  assert.match(await say("撤销"), /已撤销/);
  assert.deepEqual(
    (await request("GET", "/api/tasks")).body.map((task: { done: boolean }) => task.done),
    [true, false, false],
  );

  assert.match(await say("删除全部"), /要删除全部 3 条任务吗？/);
  await say("确认");
  assert.deepEqual(await ids(), []);
  await say("撤销");
  assert.deepEqual(await ids(), before);
  assert.match(await say("都删掉了吗？"), /现在有 2 条待办、1 条已完成/);
  assert.deepEqual(await ids(), before);
});

test("撤销可以逐步回退添加、完成和删除", async (t) => {
  const { say, request } = await startConversation(t);
  const open = async () =>
    (await request("GET", "/api/tasks")).body
      .filter((task: { done: boolean }) => !task.done)
      .map((task: { title: string }) => task.title);
  await say("记一下取快递");
  await say("记一下买牛奶");
  await say("记一下洗衣服");
  const before = (await request("GET", "/api/tasks")).body.map((task: { id: string }) => task.id);

  await say("删除买牛奶");
  assert.deepEqual(await open(), ["取快递", "洗衣服"]);
  assert.match(await say("撤销"), /已撤销：删除「买牛奶」/);
  assert.deepEqual(
    (await request("GET", "/api/tasks")).body.map((task: { id: string }) => task.id),
    before,
  );

  await say("衣服洗好了");
  await say("牛奶买好了");
  assert.deepEqual(await open(), ["取快递"]);
  await say("撤销");
  await say("撤销");
  assert.deepEqual(await open(), ["取快递", "买牛奶", "洗衣服"]);
  // 撤销按后进先出回退，最后添加的最先被撤掉。
  for (const step of ["洗衣服", "买牛奶", "取快递"]) {
    assert.match(await say("撤销"), new RegExp("已撤销：添加「" + step + "」"));
  }
  assert.match(await say("撤销"), /没有可以撤销的操作/);
});

test("任务存储可以把任务放回原来的位置", async (t) => {
  const { filename } = await startTestApp(t);
  const store = createJsonTaskStore(filename);
  const first = store.create("买牛奶");
  const second = store.create("取快递");
  store.remove(first.id);
  store.insert({ ...first, priority: 1 }, 0);
  const restored = createJsonTaskStore(filename).list();
  assert.deepEqual(
    restored.map((task) => task.id),
    [first.id, second.id],
  );
  assert.equal(restored[0].priority, 1);
});

test("疑问、否定和计划只是在说进度，不会改动清单", async (t) => {
  const { say, request } = await startConversation(t);
  for (const title of ["吃药", "开会", "买牛奶", "喝水"]) await say("记一下" + title);
  assert.match(await say("我忘记吃药了"), /「吃药」还没完成/);
  assert.match(await say("我要去买牛奶了"), /「买牛奶」还没完成/);
  assert.match(await say("药吃了一半"), /「吃药」还没完成/);
  assert.match(await say("不要删掉买牛奶"), /「买牛奶」还没完成/);
  await say("今天一共开了三个会，累死了");
  await say("我刚喝了口水");
  const tasks = (await request("GET", "/api/tasks")).body;
  assert.equal(tasks.length, 4);
  assert.equal(
    tasks.some((task: { done: boolean }) => task.done),
    false,
  );
});

test("询问进度会回答现状，已完成的任务可以改回待办", async (t) => {
  const { say, request } = await startConversation(t);
  await say("记一下取快递");
  assert.match(await say("快递到了吗？"), /「取快递」还没完成/);
  await say("快递取到了");
  assert.match(await say("快递到了吗"), /「取快递」已经完成了/);
  assert.match(await say("快递取好了"), /「取快递」已经完成了/);
  assert.match(await say("把取快递改回待办"), /已把「取快递」改回待办/);
  assert.equal((await request("GET", "/api/tasks")).body[0].done, false);
});

test("问候、致谢和无法识别的说法有对应回复", async (t) => {
  const { say, request } = await startConversation(t);
  assert.match(await say("你好"), /你好/);
  assert.match(await say("谢谢"), /不客气/);
  assert.match(await say("把洗衣服改名为洗床单"), /可以说/);
  assert.match(await say("记一下"), /1 至 200 个字符/);
  assert.deepEqual((await request("GET", "/api/tasks")).body, []);
});

test("启动或刷新后的第一句先欢迎，再照常处理这句话", async (t) => {
  const { say, request } = await startConversation(t);
  assert.match(
    await say("帮我记一下买牛奶"),
    /^你好，欢迎使用小明智能体。\n已添加待办「买牛奶」。$/,
  );
  assert.equal((await request("GET", "/api/tasks")).body[0].title, "买牛奶");
  // 第二句起不再重复欢迎语。
  assert.equal(await say("再记一条取快递"), "已添加待办「取快递」。");
});

test("首句追问带欢迎语，下一轮仍能选择、确认或取消", async (t) => {
  const other = await startConversation(t);
  for (const title of ["取快递", "寄快递"]) await other.request("POST", "/api/tasks", { title });
  const ask = await other.say("删除快递");
  assert.match(ask, /^你好，欢迎使用小明智能体。\n你要删除哪一项？请回复序号。\n/u);
  assert.match(await other.say("第九个"), /^你要删除哪一项/u);
  assert.match(await other.say("第一个"), /已删除「取快递」/);
  for (const answer of ["取消", "确认"]) {
    const fresh = await startConversation(t, other.filename);
    assert.match(await fresh.say("都删掉"), /^你好，欢迎使用小明智能体。\n要删除全部 1 条任务吗/u);
    await fresh.say(answer);
    assert.equal((await fresh.request("GET", "/api/tasks")).body.length, answer === "取消" ? 1 : 0);
  }
});
