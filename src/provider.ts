import { LLMProvider } from "ai-form-response-extractor";
import { openai, anthropic, ollama, ProviderFactory } from "ai-form-response-extractor/providers";
import { AiConfigurationError, chooseProvider, readVariable } from "./ai-config";

export { AiConfigurationError };

// A provider reads its API key from the environment itself
const factories: { [name: string]: ProviderFactory } = { openai, anthropic, ollama };

export function createProviderFromEnv(env: NodeJS.ProcessEnv = process.env): LLMProvider {
  const factory = factories[chooseProvider(env, ["AI_PROVIDER"], Object.keys(factories)).name];
  const model = readVariable(env, "AI_MODEL");
  // Without AI_MODEL the provider uses its default model
  return model ? factory(model) : (<() => LLMProvider>factory)();
}
