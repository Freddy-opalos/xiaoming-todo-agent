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
