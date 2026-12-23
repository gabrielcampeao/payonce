export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

export type Model = (messages: Message[], schema: object) => Promise<unknown>;

export function createModel(options: {
  url: string;
  name: string;
  key: string | undefined;
  timeoutMs: number;
}): Model {
  return async (messages, schema) => {
    const reply = await fetch(`${options.url}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
      },
      body: JSON.stringify({
        model: options.name,
        messages,
        response_format: {
          type: "json_schema",
          json_schema: { name: "form", strict: true, schema },
        },
        temperature: 0,
        max_tokens: 2000,
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!reply.ok) throw new Error(`the model answered ${reply.status}`);
    const body = (await reply.json()) as { choices?: { message?: { content?: string } }[] };
    return JSON.parse(body.choices?.[0]?.message?.content ?? "");
  };
}
