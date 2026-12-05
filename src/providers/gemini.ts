import { nativeGeminiAdapter } from "./native/gemini.js";
import { parseModelOptions, type ModelOptions } from "./options.js";
export function createGeminiProvider(config: ModelOptions) {
  const options = parseModelOptions(config, true);
  return nativeGeminiAdapter({
    ...options,
    model: options.model ?? "gemini-3.8-flash",
    serverTools: options.serverTools ?? ["web_search"],
  });
}
