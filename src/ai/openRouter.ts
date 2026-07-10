import OpenAI from "openai";
import { requireEnv } from "../functions.js";
import {
	plainTextFormattingInstructions,
	systemMessage,
	toMessages,
} from "./messages.js";
import { getResultFromCompletion } from "./result.js";
import type {
	AIRequestOptions,
	AIResult,
	ChatHistoryMessage,
	ChatMessage,
	ModelConfig,
} from "./types.js";

export type OpenRouterLimitReset = string | null;

export type OpenRouterKeyInfo = {
	label?: string;
	limit: number | null;
	limit_remaining: number | null;
	limit_reset: OpenRouterLimitReset;
	usage: number;
	usage_daily: number;
	usage_weekly: number;
	usage_monthly: number;
	byok_usage: number;
	byok_usage_daily: number;
	byok_usage_weekly: number;
	byok_usage_monthly: number;
	include_byok_in_limit: boolean;
	is_free_tier: boolean;
	is_management_key?: boolean;
	is_provisioning_key?: boolean;
	expires_at?: string | null;
	rate_limit?: {
		requests?: number;
		interval?: string;
		note?: string;
	};
};

type OpenRouterKeyResponse = {
	data?: OpenRouterKeyInfo;
	error?: {
		message?: string;
	};
	message?: string;
};

type OpenRouterChatResponse = {
	choices?: Array<{
		message?: {
			content?: string | null;
		};
	}>;
	error?: {
		message?: string;
		code?: string | number;
	};
	message?: string;
};

export type CombinedAskOptions = {
	models: {
		author: ModelConfig;
		critic: ModelConfig;
		editor: ModelConfig;
	};
	maxTokens?: number;
	signal?: AbortSignal;
	temperatureAuthor?: number;
	temperatureCritic?: number;
	temperatureEditor?: number;
};

export type CombinedAskResult = {
	finalAnswer: string;
	authorAnswer: string;
	criticAnswer: string;
	models: {
		author: string;
		critic: string;
		editor: string;
	};
};

class OpenRouterRequestError extends Error {
	constructor(
		message: string,
		readonly userMessage: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "OpenRouterRequestError";
	}
}

export const getOpenRouterUserMessage = (error: unknown): string => {
	if (error instanceof OpenRouterRequestError) {
		return error.userMessage;
	}

	if (error instanceof Error && error.message.includes("OPENROUTER_API_KEY")) {
		return "OPENROUTER_API_KEY не задан. Добавь ключ OpenRouter в переменные окружения.";
	}

	return "Не получилось получить ответ от OpenRouter. Попробуй позже.";
};

const getEnvValue = (name: string, fallback: string): string => {
	const value = process.env[name]?.trim();
	return value || fallback;
};

const getNumberEnvValue = (name: string, fallback: number): number => {
	const value = process.env[name];
	if (!value) {
		return fallback;
	}

	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
};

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

const createOpenRouterClient = (apiKey = requireEnv("OPENROUTER_API_KEY")): OpenAI =>
	new OpenAI({
		baseURL: "https://openrouter.ai/api/v1",
		apiKey,
		defaultHeaders: getOpenRouterHeaders(),
	});

const getOpenRouterErrorMessage = (
	payload: OpenRouterKeyResponse | null,
	statusText: string,
): string =>
	payload?.error?.message ?? payload?.message ?? statusText ?? "Unknown error";

const getOpenRouterChatErrorMessage = (
	payload: OpenRouterChatResponse | null,
	statusText: string,
): string =>
	payload?.error?.message ?? payload?.message ?? statusText ?? "Unknown error";

const getOpenRouterStatusUserMessage = (
	status: number,
	fallbackMessage: string,
): string => {
	if (status === 401) {
		return "OpenRouter отклонил запрос: неверный или отсутствующий OPENROUTER_API_KEY.";
	}

	if (status === 402) {
		return "OpenRouter отклонил запрос: недостаточно кредитов или доступного лимита для выбранной модели.";
	}

	if (status === 429) {
		return "OpenRouter ограничил частоту запросов. Подожди немного и попробуй снова.";
	}

	if (status >= 500) {
		return "OpenRouter временно недоступен. Попробуй позже.";
	}

	return `OpenRouter вернул ошибку ${status}: ${fallbackMessage}`;
};

const getRequestOptions = (
	signal: AbortSignal | undefined,
): { signal: AbortSignal } | undefined =>
	signal ? { signal } : undefined;

const throwIfAborted = (signal: AbortSignal | undefined): void => {
	if (signal?.aborted) {
		throw new Error("Request aborted");
	}
};

export const getOpenRouterKeyInfo = async (
	apiKey = requireEnv("OPENROUTER_API_KEY"),
): Promise<OpenRouterKeyInfo> => {
	const response = await fetch("https://openrouter.ai/api/v1/key", {
		headers: {
			accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
			...getOpenRouterHeaders(),
		},
	});

	const payload = (await response
		.json()
		.catch(() => null)) as OpenRouterKeyResponse | null;

	if (!response.ok) {
		throw new Error(
			`OpenRouter key metadata request failed: ${response.status} ${getOpenRouterErrorMessage(payload, response.statusText)}`,
		);
	}

	if (!payload?.data) {
		throw new Error("OpenRouter key metadata response does not contain data");
	}

	return payload.data;
};

export const askOpenRouterModel = async (
	model: string,
	message: string,
	history: ChatHistoryMessage[] = [],
	options: AIRequestOptions = {},
): Promise<AIResult> => {
	const openai = createOpenRouterClient();

	const completion = await openai.chat.completions.create(
		{
			model,
			messages: [systemMessage, ...toMessages(message, history)],
			stream: false,
		} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		getRequestOptions(options.signal),
	);

	return getResultFromCompletion(completion, "OpenRouter");
};

export const openRouterChatCompletion = async (
	model: string,
	messages: ChatMessage[],
	temperature: number,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<string> => {
	const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		signal,
		headers: {
			Authorization: `Bearer ${requireEnv("OPENROUTER_API_KEY")}`,
			"Content-Type": "application/json",
			"HTTP-Referer": getEnvValue("OPENROUTER_SITE_URL", "http://localhost"),
			"X-Title": getEnvValue(
				"OPENROUTER_APP_NAME",
				"Telegram Multi Model Assistant",
			),
		},
		body: JSON.stringify({
			model,
			messages,
			max_tokens: maxTokens,
			temperature,
			stream: false,
		}),
	});

	const payload = (await response
		.json()
		.catch(() => null)) as OpenRouterChatResponse | null;

	if (!response.ok) {
		const apiMessage = getOpenRouterChatErrorMessage(payload, response.statusText);
		throw new OpenRouterRequestError(
			`OpenRouter chat completion failed: ${response.status} ${apiMessage}`,
			getOpenRouterStatusUserMessage(response.status, apiMessage),
			response.status,
		);
	}

	const content = payload?.choices?.[0]?.message?.content;
	if (!content) {
		throw new OpenRouterRequestError(
			"OpenRouter chat completion response does not contain content",
			"OpenRouter вернул пустой ответ. Попробуй позже.",
		);
	}

	return content.trim();
};

const AUTHOR_SYSTEM_PROMPT = `Ты экспертный помощник. Ответь на вопрос пользователя максимально точно, полезно и структурированно.
Если данных недостаточно — явно скажи, чего не хватает.
Не выдумывай факты.
Если вопрос связан с кодом — дай практическое решение с примерами.
Если вопрос связан с выбором технологии — объясни плюсы, минусы и рекомендацию.
${plainTextFormattingInstructions}
Ответ должен быть на русском языке.`;

const CRITIC_SYSTEM_PROMPT = `Ты строгий критик и проверяющий.
Тебе будет дан вопрос пользователя и ответ другой модели.

Твоя задача:
1. Найти возможные ошибки.
2. Найти слабые места.
3. Найти необоснованные утверждения.
4. Указать, что можно улучшить.
5. Проверить, не ушёл ли ответ от сути вопроса.
6. Проверить, достаточно ли практичен ответ.

Не переписывай весь ответ полностью.
Дай структурированную критику.
Если ответ хороший, всё равно предложи улучшения.
Ответ должен быть на русском языке.`;

const EDITOR_SYSTEM_PROMPT = `Ты финальный редактор и сборщик лучшего ответа.
Тебе будет дан:
1. Исходный вопрос пользователя.
2. Ответ модели-автора.
3. Критика модели-критика.

Твоя задача:
- Собрать финальный ответ для пользователя.
- Исправить ошибки автора.
- Учесть критику.
- Не упоминать внутреннюю цепочку моделей, если пользователь сам не попросил.
- Не писать “модель-автор”, “модель-критик” и т.п. в обычном ответе.
- Дать максимально полезный, практичный и понятный ответ.
- Если есть неопределённость, честно укажи её.
- Если вопрос требует свежих данных из интернета, предупреди, что без веб-поиска ответ может быть неполным.
${plainTextFormattingInstructions}
Ответ должен быть на русском языке.`;

export const combinedAsk = async (
	userQuestion: string,
	options: CombinedAskOptions,
): Promise<CombinedAskResult> => {
	const maxTokens =
		options.maxTokens ?? getNumberEnvValue("MAX_TOKENS", 2000);
	const temperatures = {
		author:
			options.temperatureAuthor ??
			getNumberEnvValue("TEMPERATURE_AUTHOR", 0.4),
		critic:
			options.temperatureCritic ??
			getNumberEnvValue("TEMPERATURE_CRITIC", 0.2),
		editor:
			options.temperatureEditor ??
			getNumberEnvValue("TEMPERATURE_EDITOR", 0.3),
	};

	const authorAnswer = await options.models.author.complete(
		[
			{ role: "system", content: AUTHOR_SYSTEM_PROMPT },
			{ role: "user", content: userQuestion },
		],
		{
			temperature: temperatures.author,
			maxTokens,
			signal: options.signal,
		},
	);

	throwIfAborted(options.signal);

	let criticAnswer = "Критика недоступна из-за ошибки";
	try {
		criticAnswer = await options.models.critic.complete(
			[
				{ role: "system", content: CRITIC_SYSTEM_PROMPT },
				{
					role: "user",
					content: [
						"Вопрос пользователя:",
						userQuestion,
						"",
						"Ответ другой модели:",
						authorAnswer,
					].join("\n"),
				},
			],
			{
				temperature: temperatures.critic,
				maxTokens,
				signal: options.signal,
			},
		);
	} catch (error) {
		if (options.signal?.aborted) {
			throw error;
		}
		console.error(error);
	}

	throwIfAborted(options.signal);

	let finalAnswer: string;
	try {
		finalAnswer = await options.models.editor.complete(
			[
				{ role: "system", content: EDITOR_SYSTEM_PROMPT },
				{
					role: "user",
					content: [
						"Исходный вопрос пользователя:",
						userQuestion,
						"",
						"Ответ модели-автора:",
						authorAnswer,
						"",
						"Критика модели-критика:",
						criticAnswer,
					].join("\n"),
				},
			],
			{
				temperature: temperatures.editor,
				maxTokens,
				signal: options.signal,
			},
		);
	} catch (error) {
		if (options.signal?.aborted) {
			throw error;
		}
		console.error(error);
		finalAnswer = `${authorAnswer}\n\nПредупреждение: финальная проверка не была выполнена из-за ошибки редактора.`;
	}

	return {
		finalAnswer,
		authorAnswer,
		criticAnswer,
		models: {
			author: options.models.author.label,
			critic: options.models.critic.label,
			editor: options.models.editor.label,
		},
	};
};
