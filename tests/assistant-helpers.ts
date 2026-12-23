import { surveyCorePrompts } from "survey-core/ai/prompts";
import { creatorPrompts } from "survey-creator-core/ai/prompts";
import { AIHandlerOptions, AIProvider, createAIHandler } from "../src/assistant-handler";

/** The prompts of all contexts: survey-core's (the form filter) and Survey Creator's. */
export const allPrompts = [surveyCorePrompts, creatorPrompts];

/** The body of one step. `over` replaces any key. */
export function stepBody(over: any = {}): any {
  return {
    protocol: "1.0", client: { name: "test" }, contextType: "property", mode: "propose", requestId: "q1", conversationId: "c1", step: 0,
    locale: { ui: "en", editing: "" }, messages: [{ role: "user", text: "hello", context: {} }], ...over
  };
}

/** A model that records its input and answers each call with the next list of tool calls (the last one repeats). */
export function recorder(answers: Array<Array<{ id: string, name: string, args: any }>>): { provider: AIProvider, inputs: any[] } {
  const inputs: any[] = [];
  const provider: AIProvider = async (input) => {
    inputs.push(input);
    return { toolCalls: answers[Math.min(inputs.length - 1, answers.length - 1)], usage: { inputTokens: 1, outputTokens: 1 } };
  };
  return { provider, inputs };
}

export async function postStep(options: Partial<AIHandlerOptions> & { provider: AIProvider }, body: any) {
  const handler = createAIHandler({ signingKey: "test-key", prompts: allPrompts, ...options });
  const res = await handler(new Request("http://x/ai/step", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
  const text = await res.text();
  return { status: res.status, text, json: parse(text) };
}

function parse(text: string): any {
  try { return JSON.parse(text); } catch{ return undefined; }
}

/** The events of a step, in order. */
export function events(text: string): Array<{ type: string, data: any }> {
  return text.split("\n\n").filter(Boolean).map(frame => {
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return { type: /^event: (.+)$/m.exec(frame)?.[1] || "", data: data ? JSON.parse(data) : undefined };
  });
}
