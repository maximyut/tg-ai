import fs from "node:fs";
import type { AIFunction, AIResult, TokenUsage } from "./types.js";

export const defaultQuestion = "Кратко объясни, что ты умеешь.";

export const askAI = async (
	message: string,
	aiFunction: AIFunction,
): Promise<AIResult> => {
	return aiFunction(message);
};

export const formatTokenUsage = (usage: TokenUsage): string => {
	const details = [
		`prompt: ${usage.prompt_tokens}`,
		`completion: ${usage.completion_tokens}`,
		`total: ${usage.total_tokens}`,
	];

	if (usage.prompt_cache_hit_tokens !== undefined) {
		details.push(`cache hit: ${usage.prompt_cache_hit_tokens}`);
	}

	if (usage.prompt_cache_miss_tokens !== undefined) {
		details.push(`cache miss: ${usage.prompt_cache_miss_tokens}`);
	}

	const cachedTokens = usage.prompt_tokens_details?.cached_tokens;
	if (cachedTokens !== undefined) {
		details.push(`cached: ${cachedTokens}`);
	}

	const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
	if (reasoningTokens !== undefined) {
		details.push(`reasoning: ${reasoningTokens}`);
	}

	return details.join(", ");
};

export const runAndSaveAnswer = async (
	aiFunction: AIFunction,
	outputPath: string,
	message = defaultQuestion,
): Promise<void> => {
	const { answer, usage } = await askAI(message, aiFunction);
	fs.writeFileSync(outputPath, answer);

	if (usage) {
		console.log(`Token usage (${outputPath}): ${formatTokenUsage(usage)}`);
	}
};
