import { Model, IDataVerificationOptions } from "survey-core";
import { SurveyPDF, IDocOptions } from "survey-pdf";
import type { AIPromptBundle } from "survey-core/ai";
import { surveyCorePrompts } from "survey-core/ai/prompts";
import { creatorPrompts } from "survey-creator-core/ai/prompts";
import { LLMProvider, ExtractionOptions } from "ai-form-response-extractor";
import { AIHandlerOptions, AIProvider } from "./assistant-handler";
import { createAssistantProviderFromEnv } from "./assistant-provider";
import { createProviderFromEnv } from "./provider";
import { DEFAULT_SIGNALING_LIMITS, ISignalingLimits } from "./signaling-store";

export interface IValidatorSettings {
  /**
   * Creates a survey model from a survey JSON schema and sets it up.
   *
   * Change this function if the model requires extra setup before a response is loaded into it:
   * for example, to set the locale, assign variables, or attach event handlers.
   * Register custom question types, functions and properties once, outside this function.
   */
  createModel: (schema: any) => Model;
  /**
   * Options passed to `model.setData()`. They specify which data errors are reported.
   *
   * - `reportUnknownProperties` - data properties that do not correspond to a question
   * or another recognized survey result field. Default value: `true`
   * - `reportInvalidValueTypes` - values whose type or structure does not match the question configuration. Default value: `true`
   * - `reportInvalidChoiceValues` - values that do not match an available choice, matrix column or row, or rating value. Default value: `true`
   * - `reportExpressionResultMismatches` - values added, changed, or removed by expressions, defaults,
   * triggers, or other logic applied when the data is loaded. Default value: `false`
   */
  setDataOptions: IDataVerificationOptions;
  /**
   * Creates a PDF survey model from a survey JSON schema and sets it up.
   *
   * Change this function if the model requires extra setup before a PDF document is generated:
   * for example, to set the locale, make the document read-only, or apply a theme.
   * The default function passes `pdfDocOptions` to the model.
   */
  createPdfModel: (schema: any) => SurveyPDF;
  /**
   * Options passed to the `SurveyPDF` constructor by the default `createPdfModel` function.
   * They specify the page format, orientation, margins, font and other document parameters.
   */
  pdfDocOptions: IDocOptions;
  /**
   * Creates an AI provider that reads a filled-in form. It is called for each extraction.
   *
   * The default function chooses OpenAI, Anthropic or Ollama by the `AI_PROVIDER`, `AI_MODEL`
   * and API key environment variables (see the `.env.example` file).
   * Change this function to use another backend: for example, an API gateway or a mock provider in tests.
   */
  createAiProvider: () => LLMProvider;
  /**
   * Options passed to the AI Form Response Extractor.
   *
   * - `confidenceThreshold` - fields whose confidence is below this value are flagged for review. Default value: `0.75`
   * - `maxRetries` - the number of extra attempts after an invalid AI response. Default value: `2`
   * - `preprocessImage` - downscale and normalize images before they are sent to the AI provider. Default value: `true`
   * - `logCosts` - add token usage to the extraction result. Default value: `false`
   */
  extractionOptions: ExtractionOptions;
  /**
   * The maximum size of the `/extract` request body. Documents are sent as base64 strings,
   * which are about a third larger than the original files.
   */
  extractBodyLimit: string | number;
  /**
   * Limits of the signaling service (`/signal`), which is open to anyone who can reach the server.
   * They are applied when the application is created.
   */
  signalingLimits: ISignalingLimits;
  /**
   * The prompts of the features that the AI assistant (`/ai`) serves: `surveyCorePrompts` for the form filter
   * and `creatorPrompts` for Survey Creator. They are applied when the application is created.
   */
  assistantPrompts: AIPromptBundle | AIPromptBundle[];
  /**
   * Creates a function that sends a prompt of the AI assistant to a model. It is called once, at the first request.
   *
   * The default function chooses OpenAI or Anthropic by the `AI_ASSISTANT_*` and API key environment variables
   * (see the `.env.example` file). Change this function to use another model: the `survey-core/ai/adapters` module
   * converts prompts and answers for APIs compatible with OpenAI or Anthropic.
   */
  createAssistantProvider: () => AIProvider;
  /**
   * Options of the AI assistant. They are applied when the application is created.
   *
   * - `auth` - checks the user of a step
   * - `rateLimit` - limits the steps of a user in addition to the `AI_ASSISTANT_RATE_LIMIT` environment variable
   * - `onUsage` - reports the tokens spent on a step
   * - `stepTimeoutMs` - the maximum duration of a step. Default value: `60000`
   * - `log` - gets events for diagnostics. They don't contain the text of users, forms, and models
   */
  assistantOptions: Pick<AIHandlerOptions, "auth" | "rateLimit" | "onUsage" | "stepTimeoutMs" | "log">;
}

export const settings: IValidatorSettings = {
  createModel: (schema: any): Model => new Model(schema),
  setDataOptions: {},
  createPdfModel: (schema: any): SurveyPDF => new SurveyPDF(schema, settings.pdfDocOptions),
  pdfDocOptions: {},
  createAiProvider: (): LLMProvider => createProviderFromEnv(),
  extractionOptions: {},
  extractBodyLimit: "20mb",
  signalingLimits: DEFAULT_SIGNALING_LIMITS,
  assistantPrompts: [surveyCorePrompts, creatorPrompts],
  createAssistantProvider: (): AIProvider => createAssistantProviderFromEnv(),
  assistantOptions: {}
};
