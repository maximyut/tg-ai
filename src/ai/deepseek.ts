import OpenAI from "openai";
import { systemMessage, toMessages } from "./messages.js";
import { getResultFromCompletion } from "./result.js";
import type { AIRequestOptions, AIResult, ChatHistoryMessage } from "./types.js";

export type DeepSeekBalanceInfo = {
	currency: string;
	total_balance: string;
	granted_balance?: string;
	topped_up_balance?: string;
};

export type DeepSeekBalance = {
	is_available: boolean;
	balance_infos: DeepSeekBalanceInfo[];
};

type DeepSeekBalanceResponse = DeepSeekBalance & {
	error?: {
		message?: string;
	};
	message?: string;
};

type DeepSeekModelOptions = AIRequestOptions & {
	apiKey: string;
	thinking?: boolean;
	reasoningEffort?: "low" | "medium" | "high";
};

const getDeepSeekErrorMessage = (
	payload: DeepSeekBalanceResponse | null,
	statusText: string,
): string =>
	payload?.error?.message ?? payload?.message ?? statusText ?? "Unknown error";

export const getDeepSeekBalance = async (apiKey: string): Promise<DeepSeekBalance> => {
	const response = await fetch("https://api.deepseek.com/user/balance", {
		headers: {
			accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
	});

	const payload = (await response
		.json()
		.catch(() => null)) as DeepSeekBalanceResponse | null;

	if (!response.ok) {
		throw new Error(
			`DeepSeek balance request failed: ${response.status} ${getDeepSeekErrorMessage(payload, response.statusText)}`,
		);
	}

	if (!payload || !Array.isArray(payload.balance_infos)) {
		throw new Error("DeepSeek balance response does not contain balance_infos");
	}

	return {
		is_available: payload.is_available,
		balance_infos: payload.balance_infos,
	};
};

export const askDeepSeekModel = async (
	model: string,
	message: string,
	history: ChatHistoryMessage[] = [],
	options: DeepSeekModelOptions,
): Promise<AIResult> => {
	const openai = new OpenAI({
		baseURL: "https://api.deepseek.com",
		apiKey: options.apiKey,
	});

	const completion = await openai.chat.completions.create(
		{
			messages: [systemMessage, ...toMessages(message, history)],
			model,
			...(options.thinking ? { thinking: { type: "enabled" } } : {}),
			...(options.reasoningEffort
				? { reasoning_effort: options.reasoningEffort }
				: {}),
			stream: false,
		} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		options.signal ? { signal: options.signal } : undefined,
	);

	return getResultFromCompletion(completion, "DeepSeek");
};

export const askDeepSeek = (
	message: string,
	history: ChatHistoryMessage[] = [],
	options: AIRequestOptions & { apiKey: string },
): Promise<AIResult> =>
	askDeepSeekModel("deepseek-v4-pro", message, history, {
		apiKey: options.apiKey,
		signal: options.signal,
		thinking: true,
		reasoningEffort: "high",
	});
