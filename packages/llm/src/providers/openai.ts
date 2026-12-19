import type { LlmProviderFactory } from "../types.js";
import { OpenAICompatibleClient } from "./openai-compatible.js";

export class OpenAIClient extends OpenAICompatibleClient {}

export const openAIProvider: LlmProviderFactory = (configuration) =>
  new OpenAIClient(configuration);
