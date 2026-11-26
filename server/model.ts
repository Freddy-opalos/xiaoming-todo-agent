import OpenAI from "openai";
import { z } from "zod";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({ apiKey, baseURL: "https://api.deepseek.com" });
}

const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^「」\r\n]+$/u);
const intent = z.union([
  z.strictObject({ action: z.enum(["add", "delete", "complete"]), title }),
  z.strictObject({ action: z.literal("list"), filter: z.enum(["all", "open", "done", "today"]) }),
]);

export function readIntent(json: string) {
  const parsed = intent.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : undefined;
}

export async function interpretWithDeepSeek(text: string) {
  const response = await getModelClient().chat.completions.create(
    {
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            '将这一句中文解析为单一待办指令，仅返回 JSON。写入格式 {"action":"add|complete|delete","title":"任务短语"}。查询格式 {"action":"list","filter":"all|open|done|today"}，today 仅指今天到期。否定、假设、批量操作、未指明对象或无法确定时返回 {}。保留用户提到的日期和任务内容，不猜测已有任务。',
        },
        { role: "user", content: text },
      ],
    },
    { timeout: 10000, maxRetries: 0 },
  );
  return response.choices[0]?.message.content ?? "{}";
}
