import OpenAI from "openai";
import {
	systemMessage,
	toMessages,
} from "./messages.js";
import { getResultFromCompletion } from "./result.js";
import type {
	AIRequestOptions,
	AIResult,
	ChatHistoryMessage,
	ChatMessage,
	ResolvedUserModelConfig,
} from "./types.js";

const getOpenRouterHeaders = (): Record<string, string> => {
	const headers: Record<string, string> = {};

	if (process.env.OPENROUTER_SITE_URL) {
		headers["HTTP-Referer"] = process.env.OPENROUTER_SITE_URL;
	}

	const appName = process.env.OPENROUTER_APP_NAME ?? process.env.OPENROUTER_SITE_NAME;
	if (appName) {
		headers["X-Title"] = appName;
	}

	return headers;
};

const isOpenRouterBaseUrl = (baseUrl: string): boolean => {
	try {
		return new URL(baseUrl).hostname.endsWith("openrouter.ai");
	} catch {
		return false;
	}
};

const getDefaultHeaders = (baseUrl: string): Record<string, string> | undefined => {
	if (!isOpenRouterBaseUrl(baseUrl)) {
		return undefined;
	}

	const headers = getOpenRouterHeaders();
	return Object.keys(headers).length > 0 ? headers : undefined;
};

export const askOpenAICompatibleModel = async (
	config: ResolvedUserModelConfig,
	message: string,
	history: ChatHistoryMessage[] = [],
	options: AIRequestOptions = {},
): Promise<AIResult> => {
	const openai = new OpenAI({
		baseURL: config.baseUrl,
		apiKey: config.apiKey,
		defaultHeaders: getDefaultHeaders(config.baseUrl),
	});

	const completion = await openai.chat.completions.create(
		{
			model: config.model,
			messages: [systemMessage, ...toMessages(message, history)],
			stream: false,
		} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		options.signal ? { signal: options.signal } : undefined,
	);

	return getResultFromCompletion(completion, config.provider);
};

export const openAICompatibleChatCompletion = async (
	config: ResolvedUserModelConfig,
	messages: ChatMessage[],
	temperature: number,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<string> => {
	const openai = new OpenAI({
		baseURL: config.baseUrl,
		apiKey: config.apiKey,
		defaultHeaders: getDefaultHeaders(config.baseUrl),
	});

	const completion = await openai.chat.completions.create(
		{
			model: config.model,
			messages,
			max_tokens: maxTokens,
			temperature,
			stream: false,
		} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		signal ? { signal } : undefined,
	);

	const content = completion.choices[0]?.message.content;
	if (!content) {
		throw new Error(`${config.provider} returned empty chat completion`);
	}

	return content.trim();
};
