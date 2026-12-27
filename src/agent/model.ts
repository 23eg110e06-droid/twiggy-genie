import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from "ai";

const PROVIDERS = {
  google: {
    keyVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    model: "gemini-3.5-flash-lite",
    create: (apiKey: string, id: string): LanguageModel => createGoogle({ apiKey })(id),
  },
  groq: {
    keyVar: "GROQ_API_KEY",
    model: "openai/gpt-oss-120b",
    create: (apiKey: string, id: string): LanguageModel => {
      const model = createGroq({ apiKey })(id);
      if (!id.startsWith("openai/gpt-oss")) return model;
      // Tool routing needs little reasoning, and the free tier counts every token.
      return wrapLanguageModel({
        model,
        middleware: defaultSettingsMiddleware({ settings: { providerOptions: { groq: { reasoningEffort: "low" } } } }),
      });
    },
  },
  openrouter: {
    keyVar: "OPENROUTER_API_KEY",
    model: "openrouter/free",
    create: (apiKey: string, id: string): LanguageModel => compatible("https://openrouter.ai/api/v1", apiKey)(id),
  },
  // Any OpenAI-compatible endpoint: set LLM_BASE_URL and LLM_MODEL.
  custom: {
    keyVar: "LLM_API_KEY",
    model: "",
    create: (apiKey: string, id: string): LanguageModel => {
      const baseURL = process.env.LLM_BASE_URL;
      if (!baseURL || !id) throw new ModelNotConfiguredError("Set LLM_BASE_URL and LLM_MODEL for the custom provider");
      return compatible(baseURL, apiKey)(id);
    },
  },
};

function compatible(baseURL: string, apiKey: string) {
  return createOpenAICompatible({ name: "llm", baseURL, apiKey, includeUsage: true });
}

export class ModelNotConfiguredError extends Error {}

export function getModel(): { model: LanguageModel; id: string } {
  const name = (process.env.LLM_PROVIDER || "google") as keyof typeof PROVIDERS;
  const provider = PROVIDERS[name];
  if (!provider) throw new ModelNotConfiguredError(`LLM_PROVIDER must be one of ${Object.keys(PROVIDERS).join(", ")}`);
  const apiKey = process.env[provider.keyVar];
  if (!apiKey) throw new ModelNotConfiguredError(`Set ${provider.keyVar} in .env to chat with Genie`);
  const id = process.env.LLM_MODEL || provider.model;
  return { model: provider.create(apiKey, id), id: `${name}/${id}` };
}
