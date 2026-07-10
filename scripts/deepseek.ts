import { askDeepSeekModel, runAndSaveAnswer } from "../src/ai/index.js";

const modelId = process.argv[2] ?? "deepseek-v4-pro";
const apiKey = process.argv[3];
const thinking = modelId === "deepseek-v4-pro";

if (!apiKey) {
	throw new Error("Usage: yarn deepseek <model> <api_key>");
}

await runAndSaveAnswer(
	(message, history = [], options = {}) =>
		askDeepSeekModel(modelId, message, history, {
			apiKey,
			signal: options.signal,
			...(thinking
				? {
						thinking,
						reasoningEffort: "high" as const,
					}
				: {}),
		}),
	"deepseek_answer.txt",
);
