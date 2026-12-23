export class AiConfigurationError extends Error { }

export interface IProviderChoice {
  name: string;
  /** An empty string if the provider doesn't need a key. */
  apiKey: string;
}

// A local provider doesn't need a key
const keyVariables: { [provider: string]: string | undefined } = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  ollama: undefined
};

export function readVariable(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] || "").trim();
}

/**
 * Chooses an AI provider by the first of the `nameVariables` that is set.
 * If none of them is set, chooses the first of the `supported` providers that has an API key.
 */
export function chooseProvider(env: NodeJS.ProcessEnv, nameVariables: string[], supported: string[]): IProviderChoice {
  const nameVariable = nameVariables.find(variable => readVariable(env, variable));
  const name = nameVariable
    ? readVariable(env, nameVariable).toLowerCase()
    : supported.find(provider => readVariable(env, keyVariables[provider] || ""));
  if (!name) {
    throw new AiConfigurationError("AI provider is not configured. Set AI_PROVIDER or an API key in the .env file (see .env.example)");
  }
  if (!supported.includes(name)) {
    throw new AiConfigurationError(`Unknown ${nameVariable} "${name}". Supported providers: ${supported.join(", ")}`);
  }
  const keyVariable = keyVariables[name];
  const apiKey = keyVariable ? readVariable(env, keyVariable) : "";
  // Report a missing key here, before a request to the provider
  if (keyVariable && !apiKey) {
    throw new AiConfigurationError(`${keyVariable} is not set. Add it to the .env file (see .env.example)`);
  }
  return { name, apiKey };
}
