/**
 * AI services reached through their OpenAI-compatible APIs. Each needs only an API key; the model can be
 * changed in the owner console. `free` marks services with a free tier (no card needed at sign-up).
 * Pure data: imported by env.ts, the provider chain and the owner console.
 */
export type CompatProvider = {
  id: "gemini" | "groq" | "openrouter" | "mistral" | "deepseek" | "xai";
  label: string;
  keyVar: "GEMINI_API_KEY" | "GROQ_API_KEY" | "OPENROUTER_API_KEY" | "MISTRAL_API_KEY" | "DEEPSEEK_API_KEY" | "XAI_API_KEY";
  modelVar: "GEMINI_MODEL" | "GROQ_MODEL" | "OPENROUTER_MODEL" | "MISTRAL_MODEL" | "DEEPSEEK_MODEL" | "XAI_MODEL";
  defaultModel: string;
  baseURL: string;
  free: boolean;
  keyHelp: string;
};

export const COMPAT_PROVIDERS: CompatProvider[] = [
  {
    id: "gemini",
    label: "Google Gemini",
    keyVar: "GEMINI_API_KEY",
    modelVar: "GEMINI_MODEL",
    defaultModel: "gemini-flash-latest",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    free: true,
    keyHelp: "Free tier. Google AI Studio (aistudio.google.com/apikey) → Create API key.",
  },
  {
    id: "groq",
    label: "Groq",
    keyVar: "GROQ_API_KEY",
    modelVar: "GROQ_MODEL",
    defaultModel: "openai/gpt-oss-120b",
    baseURL: "https://api.groq.com/openai/v1",
    free: true,
    keyHelp: "Free tier, no card. console.groq.com/keys → Create API key. Very fast.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    keyVar: "OPENROUTER_API_KEY",
    modelVar: "OPENROUTER_MODEL",
    defaultModel: "openrouter/free",
    baseURL: "https://openrouter.ai/api/v1",
    free: true,
    keyHelp: "Free models. openrouter.ai/keys → Create key. The default model openrouter/free picks a free model per request; any model on OpenRouter (Claude, GPT, Llama…) works too.",
  },
  {
    id: "mistral",
    label: "Mistral",
    keyVar: "MISTRAL_API_KEY",
    modelVar: "MISTRAL_MODEL",
    defaultModel: "mistral-small-latest",
    baseURL: "https://api.mistral.ai/v1",
    free: true,
    keyHelp: "Free Experiment plan. console.mistral.ai/api-keys → Create new key.",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    keyVar: "DEEPSEEK_API_KEY",
    modelVar: "DEEPSEEK_MODEL",
    defaultModel: "deepseek-chat",
    baseURL: "https://api.deepseek.com",
    free: false,
    keyHelp: "Low-cost, prepaid. platform.deepseek.com/api_keys.",
  },
  {
    id: "xai",
    label: "xAI Grok",
    keyVar: "XAI_API_KEY",
    modelVar: "XAI_MODEL",
    defaultModel: "grok-4",
    baseURL: "https://api.x.ai/v1",
    free: false,
    keyHelp: "Paid. console.x.ai → API keys. Check the model name there.",
  },
];

/** Every provider id the AI_PROVIDER setting accepts, in the default fallback order. */
export const AI_PROVIDER_IDS = ["anthropic", "openai", ...COMPAT_PROVIDERS.map((p) => p.id), "gateway"] as const;
