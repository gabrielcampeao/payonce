import { randomUUID } from "node:crypto";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
}

export type Message =
  | { role: "system" | "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export interface Tool {
  type: "function";
  function: { name: string; description: string; parameters: object };
}

export type Model = (messages: Message[], tools: Tool[]) => Promise<AssistantMessage>;

export function createModel(options: {
  url: string;
  name: string;
  key: string | undefined;
  timeoutMs: number;
}): Model {
  return async (messages, tools) => {
    const reply = await fetch(`${options.url}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
      },
      body: JSON.stringify({
        model: options.name,
        messages,
        tools,
        tool_choice: "required",
        temperature: 0,
        max_tokens: 1000,
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!reply.ok) throw new Error(`the model answered ${reply.status}`);
    const body = (await reply.json()) as { choices?: { message?: Partial<AssistantMessage> }[] };
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error("the model sent an empty answer");
    const calls = (message.tool_calls ?? []).map((call) => ({
      id: randomUUID(),
      type: "function" as const,
      function: { name: call.function.name, arguments: call.function.arguments },
    }));
    return {
      role: "assistant",
      content: message.content ?? null,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    };
  };
}
