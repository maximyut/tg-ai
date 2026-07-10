import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import chromium from "@sparticuz/chromium-min";
import puppeteer from "puppeteer-core";
import type { ChatMessage, ModelConfig } from "./types.js";

export type SmartPdfAnswer = {
	model: string;
	title: string;
	answer: string;
};

export type SmartPdfComparison = {
	summary: string;
	similarities: string[];
	differences: string[];
	contradictions: string[];
	contradictionReview: string[];
	bestParts: string[];
	finalAnswer: string;
};

export type SmartPdfAskResult = {
	question: string;
	answers: SmartPdfAnswer[];
	comparison: SmartPdfComparison;
};

export type SmartPdfAskOptions = {
	models: {
		answers: [ModelConfig, ModelConfig, ModelConfig];
		compare: ModelConfig;
	};
	signal?: AbortSignal;
	answerMaxTokens?: number;
	compareMaxTokens?: number;
};

const PDF_ANSWER_SYSTEM_PROMPT = `Ты экспертный помощник. Ответь на вопрос пользователя независимо от других моделей.
Дай точный, практичный и структурированный ответ.
Если данных недостаточно — явно укажи это.
Не выдумывай факты.
Не используй markdown.
Не используй HTML.
Не используй markdown-таблицы.
Не используй эмодзи и декоративные спецсимволы.
Оформляй разделы обычными короткими заголовками без символов #, *, _.
Ответ должен быть на русском языке.`;

const PDF_COMPARE_SYSTEM_PROMPT = `Ты аналитик и финальный редактор.

Тебе будет дан:
1. Вопрос пользователя.
2. Ответ модели 1.
3. Ответ модели 2.
4. Ответ модели 3.

Твоя задача:
1. Найти, в чём ответы совпадают.
2. Найти, в чём ответы отличаются.
3. Найти прямые противоречия.
4. Оценить, какой ответ наиболее практичный.
5. Кратко оценить, какие части ответов полезнее.

Верни результат строго в JSON:

{
  "summary": "Краткое резюме сравнения",
  "similarities": [
    "Совпадающий тезис 1"
  ],
  "differences": [
    "Отличие 1"
  ],
  "contradictions": [
    "Противоречие 1"
  ],
  "bestParts": [
    "Что лучше взять из ответа модели 1",
    "Что лучше взять из ответа модели 2",
    "Что лучше взять из ответа модели 3"
	],
  "finalAnswer": ""
}

Не добавляй markdown.
Не добавляй текст вне JSON.
Все строки должны быть короткими.
Массивы similarities, differences, contradictions и bestParts должны содержать максимум 5 пунктов каждый.
Поле finalAnswer оставь пустой строкой.
Ответ должен быть на русском языке.`;

const PDF_FAST_COMPARE_SYSTEM_PROMPT = `Ты аналитик и финальный редактор.

Тебе будет дан:
1. Вопрос пользователя.
2. Ответ модели 1.
3. Ответ модели 2.
4. Ответ модели 3.

Твоя задача:
1. Найти, в чём ответы совпадают.
2. Найти, в чём ответы отличаются.
3. Найти прямые противоречия.
4. Оценить, какие части ответов полезнее.
5. Собрать практичный финальный ответ для пользователя.

Верни результат строго в JSON:

{
  "summary": "Краткое резюме сравнения",
  "similarities": [
    "Совпадающий тезис 1"
  ],
  "differences": [
    "Отличие 1"
  ],
  "contradictions": [
    "Противоречие 1"
  ],
  "bestParts": [
    "Что лучше взять из ответа модели 1",
    "Что лучше взять из ответа модели 2",
    "Что лучше взять из ответа модели 3"
	],
  "finalAnswer": "Практичный итоговый ответ пользователю"
}

Не добавляй markdown.
Не добавляй текст вне JSON.
Все строки должны быть короткими, кроме finalAnswer.
Массивы similarities, differences, contradictions и bestParts должны содержать максимум 5 пунктов каждый.
finalAnswer должен учитывать найденные различия и противоречия.
Если позиции правы при разных условиях, явно укажи условия в finalAnswer.
Не упоминай внутреннюю цепочку моделей.
Ответ должен быть на русском языке.`;

const PDF_COMPARE_REPAIR_SYSTEM_PROMPT = `Ты исправляешь ответ модели в валидный JSON.

Тебе будет дан текст, который должен соответствовать схеме:
{
  "summary": "Краткое резюме сравнения",
  "similarities": ["Совпадающий тезис 1"],
  "differences": ["Отличие 1"],
  "contradictions": ["Противоречие 1"],
  "bestParts": ["Что лучше взять из ответа модели 1"],
  "finalAnswer": ""
}

Верни только валидный JSON по этой схеме.
Не добавляй markdown.
Не добавляй текст вне JSON.
Если в исходном тексте нет данных для какого-то массива, верни пустой массив.
finalAnswer должен быть компактным, практичным и завершённым.
Ответ должен быть на русском языке.`;

const PDF_FINAL_ANSWER_SYSTEM_PROMPT = `Ты финальный редактор.

Тебе будет дано:
1. Вопрос пользователя.
2. Три независимых ответа моделей.
3. Схожие тезисы.
4. Различия.
5. Противоречия.
6. Проверка различий и противоречий моделью 2.
7. Лучшие части ответов.

Твоя задача:
1. Сначала учесть найденные различия и проверку противоречий моделью 2.
2. Не включать в финальный ответ сомнительные рекомендации, если проверка различий или противоречий их отвергла.
3. Если позиции правы при разных условиях, явно указать условия.
4. Собрать практичный финальный ответ для пользователя.
5. Не упоминать внутреннюю цепочку моделей.

Верни обычный текст, не JSON.
Не используй markdown.
Не используй HTML.
Не используй markdown-таблицы.
Не используй эмодзи и декоративные спецсимволы.
Ответ должен быть на русском языке.`;

const PDF_CONTRADICTION_REVIEW_SYSTEM_PROMPT = `Ты независимый проверяющий противоречий.

Тебе будет дан:
1. Вопрос пользователя.
2. Ответы трёх моделей.
3. Список найденных противоречий.

Твоя задача:
1. Для каждого противоречия определить, какая позиция практичнее и безопаснее.
2. Указать, если правы обе стороны при разных условиях.
3. Указать, если данных недостаточно.
4. Не выдумывать факты.

Верни строго JSON:
{
  "resolution": [
    "Противоречие: ... Кто прав: ... Почему: ... Что делать пользователю: ..."
  ]
}

Не добавляй markdown.
Не добавляй текст вне JSON.
Ответ должен быть на русском языке.`;

const emptyComparison = (): SmartPdfComparison => ({
	summary: "",
	similarities: [],
	differences: [],
	contradictions: [],
	contradictionReview: [],
	bestParts: [],
	finalAnswer: "",
});

const getNumberEnvValue = (name: string, fallback: number): number => {
	const value = process.env[name];
	if (!value) {
		return fallback;
	}

	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const getBooleanEnvValue = (name: string, fallback: boolean): boolean => {
	const value = process.env[name]?.trim().toLowerCase();
	if (!value) {
		return fallback;
	}

	if (["1", "true", "yes", "on"].includes(value)) {
		return true;
	}

	if (["0", "false", "no", "off"].includes(value)) {
		return false;
	}

	return fallback;
};

const throwIfAborted = (signal: AbortSignal | undefined): void => {
	if (signal?.aborted) {
		throw new Error("Smart PDF request aborted");
	}
};

const getErrorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : "неизвестная ошибка";

// Таймаут для предотвращения зависания вызовов моделей (45 секунд)
const MODEL_CALL_TIMEOUT_MS = 4500000;

const askPdfAnswerModel = async (
	model: ModelConfig,
	title: string,
	userQuestion: string,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<SmartPdfAnswer> => {
	try {
			const timeoutPromise = new Promise<never>((_, reject) => {
				const timer = setTimeout(() => {
					clearTimeout(timer);
					reject(
						new Error(
							`Timeout calling model ${model.label} (${MODEL_CALL_TIMEOUT_MS}ms)`,
						),
					);
				}, MODEL_CALL_TIMEOUT_MS);
			});

		const answer = await Promise.race([
			model.complete(
				[
					{ role: "system", content: PDF_ANSWER_SYSTEM_PROMPT },
					{ role: "user", content: userQuestion },
				],
				{ temperature: 0.3, maxTokens, signal },
			),
			timeoutPromise,
		]);

		return {
			model: model.label,
			title,
			answer,
		};
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}

		console.error(`Smart PDF answer model failed (${model.label})`, error);

		return {
			model: model.label,
			title,
			answer: `Модель не ответила. Ошибка: ${getErrorMessage(error)}`,
		};
	}
};

const normalizeString = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

const normalizeStringArray = (value: unknown): string[] => {
	if (Array.isArray(value)) {
		return value
			.map((item) => normalizeString(item))
			.filter((item) => item.length > 0);
	}

	const singleValue = normalizeString(value);
	return singleValue ? [singleValue] : [];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const parseComparisonObject = (value: unknown): SmartPdfComparison | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}

	return {
		summary: normalizeString(value.summary),
		similarities: normalizeStringArray(value.similarities),
		differences: normalizeStringArray(value.differences),
		contradictions: normalizeStringArray(value.contradictions),
		contradictionReview: normalizeStringArray(value.contradictionReview),
		bestParts: normalizeStringArray(value.bestParts),
		finalAnswer: normalizeString(value.finalAnswer),
	};
};

const stripJsonCodeFence = (text: string): string => {
	const fenceMatch = text.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
	return fenceMatch?.[1]?.trim() ?? text.trim();
};

const parseComparisonJson = (text: string): SmartPdfComparison | undefined => {
	const candidates = [text.trim(), stripJsonCodeFence(text)];
	const firstBraceIndex = text.indexOf("{");
	const lastBraceIndex = text.lastIndexOf("}");

	if (firstBraceIndex >= 0 && lastBraceIndex > firstBraceIndex) {
		candidates.push(text.slice(firstBraceIndex, lastBraceIndex + 1));
	}

	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate);
			const comparison = parseComparisonObject(parsed);
			if (comparison) {
				return comparison;
			}
		} catch {
			// Try the next extraction strategy.
		}
	}

	return undefined;
};

const extractJsonStringField = (text: string, fieldName: string): string => {
	const match = text.match(
		new RegExp(`"${fieldName}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`),
	);

	if (!match?.[1]) {
		return "";
	}

	try {
		return JSON.parse(`"${match[1]}"`);
	} catch {
		return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
	}
};

const extractJsonArrayField = (text: string, fieldName: string): string[] => {
	const match = text.match(new RegExp(`"${fieldName}"\\s*:\\s*\\[([\\s\\S]*?)\\]`));
	if (!match?.[1]) {
		return [];
	}

	const values: string[] = [];
	const itemPattern = /"((?:\\.|[^"\\])*)"/g;
	let itemMatch: RegExpExecArray | null;

	while ((itemMatch = itemPattern.exec(match[1])) !== null) {
		try {
			values.push(JSON.parse(`"${itemMatch[1]}"`));
		} catch {
			values.push(itemMatch[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim());
		}
	}

	return values.filter(Boolean);
};

const parsePartialComparisonJson = (text: string): SmartPdfComparison | undefined => {
	if (!text.includes('"summary"') && !text.includes('"similarities"')) {
		return undefined;
	}

	const comparison: SmartPdfComparison = {
		summary: extractJsonStringField(text, "summary"),
		similarities: extractJsonArrayField(text, "similarities"),
		differences: extractJsonArrayField(text, "differences"),
		contradictions: extractJsonArrayField(text, "contradictions"),
		contradictionReview: extractJsonArrayField(text, "contradictionReview"),
		bestParts: extractJsonArrayField(text, "bestParts"),
		finalAnswer: extractJsonStringField(text, "finalAnswer"),
	};

	return comparison.summary ||
		comparison.similarities.length ||
		comparison.differences.length ||
		comparison.contradictions.length ||
		comparison.contradictionReview.length ||
		comparison.bestParts.length ||
		comparison.finalAnswer
		? comparison
		: undefined;
};

const buildFallbackFinalAnswer = (answers: SmartPdfAnswer[]): string => {
	const successfulAnswer = answers.find(
		(answer) => !answer.answer.startsWith("Модель не ответила"),
	);

	return successfulAnswer?.answer ?? "Финальный ответ недоступен: модели не вернули успешный ответ.";
};

const ensureComparisonSummary = (
	comparison: SmartPdfComparison,
): SmartPdfComparison => {
	if (comparison.summary) {
		return comparison;
	}

	if (
		!comparison.similarities.length &&
		!comparison.differences.length &&
		!comparison.contradictions.length
	) {
		return comparison;
	}

	return {
		...comparison,
		summary: [
			`Совпадающих тезисов: ${comparison.similarities.length}.`,
			`Различий: ${comparison.differences.length}.`,
			`Противоречий для дополнительной проверки: ${comparison.contradictions.length}.`,
		].join(" "),
	};
};

const parseContradictionReviewJson = (text: string): string[] => {
	const candidates = [text.trim(), stripJsonCodeFence(text)];
	const firstBraceIndex = text.indexOf("{");
	const lastBraceIndex = text.lastIndexOf("}");

	if (firstBraceIndex >= 0 && lastBraceIndex > firstBraceIndex) {
		candidates.push(text.slice(firstBraceIndex, lastBraceIndex + 1));
	}

	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (isRecord(parsed)) {
				const resolution = normalizeStringArray(parsed.resolution);
				if (resolution.length > 0) {
					return resolution;
				}
			}
		} catch {
			// Try the next extraction strategy.
		}
	}

	return extractJsonArrayField(text, "resolution");
};

const parseContradictionReviewText = (text: string): string[] => {
	const normalizedText = normalizeReportText(stripJsonCodeFence(text));

	if (!normalizedText) {
		return [];
	}

	const lines = normalizedText
		.split("\n")
		.map((line) =>
			line
				.trim()
				.replace(/^[-*•]\s+/, "")
				.replace(/^\d+[.)]\s+/, "")
				.trim(),
		)
		.filter(Boolean)
		.filter((line) => !/^[{}\[\],]+$/.test(line));

	if (lines.length > 1) {
		return lines.slice(0, 8);
	}

	return [normalizedText];
};

const reviewContradictions = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	contradictions: string[],
	reviewerModel: ModelConfig,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<string[]> => {
	if (contradictions.length === 0) {
		return [];
	}

	try {
		const rawReview = await reviewerModel.complete(
			[
				{ role: "system", content: PDF_CONTRADICTION_REVIEW_SYSTEM_PROMPT },
				{
					role: "user",
					content: [
						"Вопрос пользователя:",
						userQuestion,
						"",
						"Ответ модели 1:",
						answers[0]?.answer ?? "Модель не ответила.",
						"",
						"Ответ модели 2:",
						answers[1]?.answer ?? "Модель не ответила.",
						"",
						"Ответ модели 3:",
						answers[2]?.answer ?? "Модель не ответила.",
						"",
						"Противоречия:",
						...contradictions.map((contradiction, index) => `${index + 1}. ${contradiction}`),
					].join("\n"),
				},
			],
			{ temperature: 0.1, maxTokens, signal },
		);

		const review = parseContradictionReviewJson(rawReview);
		if (review.length > 0) {
			return review;
		}

		const fallbackReview = parseContradictionReviewText(rawReview);
		return fallbackReview.length > 0
			? fallbackReview
			: ["Модель 2 вернула пустую проверку противоречий."];
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}

		console.error(`Smart PDF contradiction review failed (${reviewerModel.label})`, error);
		return ["Не получилось дополнительно проверить противоречия через модель 2."];
	}
};

const buildFinalAnswerUserMessage = (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	comparison: SmartPdfComparison,
): string =>
	[
		"Вопрос пользователя:",
		userQuestion,
		"",
		`Ответ модели 1 (${answers[0]?.model ?? "нет данных"}):`,
		answers[0]?.answer ?? "Модель не ответила.",
		"",
		`Ответ модели 2 (${answers[1]?.model ?? "нет данных"}):`,
		answers[1]?.answer ?? "Модель не ответила.",
		"",
		`Ответ модели 3 (${answers[2]?.model ?? "нет данных"}):`,
		answers[2]?.answer ?? "Модель не ответила.",
		"",
		"Схожие тезисы:",
		comparison.similarities.length
			? comparison.similarities.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "Нет данных.",
		"",
		"Различия:",
		comparison.differences.length
			? comparison.differences.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "Нет данных.",
		"",
		"Противоречия:",
		comparison.contradictions.length
			? comparison.contradictions.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "Прямые противоречия не указаны.",
		"",
		"Проверка различий и противоречий моделью 2:",
		comparison.contradictionReview.length
			? comparison.contradictionReview.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "Дополнительная проверка не потребовалась.",
		"",
		"Лучшие части ответов:",
		comparison.bestParts.length
			? comparison.bestParts.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "Нет данных.",
	].join("\n");

const buildFinalAnswer = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	comparison: SmartPdfComparison,
	finalModel: ModelConfig,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<string> => {
	try {
		const finalAnswer = await finalModel.complete(
			[
				{ role: "system", content: PDF_FINAL_ANSWER_SYSTEM_PROMPT },
				{
					role: "user",
					content: buildFinalAnswerUserMessage(userQuestion, answers, comparison),
				},
			],
			{ temperature: 0.2, maxTokens, signal },
		);

		return normalizeReportText(finalAnswer) || buildFallbackFinalAnswer(answers);
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}

		console.error(`Smart PDF final answer failed (${finalModel.label})`, error);
		return comparison.finalAnswer || buildFallbackFinalAnswer(answers);
	}
};

const repairComparisonJson = async (
	rawComparison: string,
	compareModel: ModelConfig,
	maxTokens: number,
	signal: AbortSignal | undefined,
): Promise<SmartPdfComparison | undefined> => {
	try {
		const repaired = await compareModel.complete(
			[
				{ role: "system", content: PDF_COMPARE_REPAIR_SYSTEM_PROMPT },
				{
					role: "user",
					content: [
						"Исправь этот текст в валидный JSON по схеме:",
						rawComparison,
					].join("\n\n"),
				},
			],
			{ temperature: 0, maxTokens, signal },
		);

		return parseComparisonJson(repaired);
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}

		console.error(`Smart PDF comparison JSON repair failed (${compareModel.label})`, error);
		return undefined;
	}
};

const buildComparisonUserMessage = (
	userQuestion: string,
	answers: SmartPdfAnswer[],
): string =>
	[
		"Вопрос пользователя:",
		userQuestion,
		"",
		`Ответ модели 1 (${answers[0]?.model ?? "нет данных"}):`,
		answers[0]?.answer ?? "Модель не ответила.",
		"",
		`Ответ модели 2 (${answers[1]?.model ?? "нет данных"}):`,
		answers[1]?.answer ?? "Модель не ответила.",
		"",
		`Ответ модели 3 (${answers[2]?.model ?? "нет данных"}):`,
		answers[2]?.answer ?? "Модель не ответила.",
	].join("\n");

const comparePdfAnswers = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	compareModel: ModelConfig,
	maxTokens: number,
	signal: AbortSignal | undefined,
	includeFinalAnswer = false,
): Promise<SmartPdfComparison> => {
	try {
		const messages: ChatMessage[] = [
			{
				role: "system",
				content: includeFinalAnswer
					? PDF_FAST_COMPARE_SYSTEM_PROMPT
					: PDF_COMPARE_SYSTEM_PROMPT,
			},
			{ role: "user", content: buildComparisonUserMessage(userQuestion, answers) },
		];
		const rawComparison = await compareModel.complete(
			messages,
			{ temperature: 0.2, maxTokens, signal },
		);
		const comparison = parseComparisonJson(rawComparison);

		if (!comparison) {
			const repairedComparison = await repairComparisonJson(
				rawComparison,
				compareModel,
				maxTokens,
				signal,
			);

			if (repairedComparison) {
				return repairedComparison;
			}

			const partialComparison = parsePartialComparisonJson(rawComparison);
			if (partialComparison) {
				return {
					...partialComparison,
					finalAnswer:
						partialComparison.finalAnswer || buildFallbackFinalAnswer(answers),
				};
			}

			console.error("Smart PDF comparison model returned invalid JSON", rawComparison);
			return {
				...emptyComparison(),
				finalAnswer: buildFallbackFinalAnswer(answers),
			};
		}

		return comparison;
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}

		console.error(`Smart PDF comparison model failed (${compareModel.label})`, error);
		return {
			...emptyComparison(),
			finalAnswer: buildFallbackFinalAnswer(answers),
		};
	}
};

export const smartPdfAnswerModels = async (
	userQuestion: string,
	options: SmartPdfAskOptions,
): Promise<SmartPdfAnswer[]> => {
	const question = userQuestion.trim();
	const answerMaxTokens =
		options.answerMaxTokens ?? getNumberEnvValue("PDF_MAX_TOKENS", getNumberEnvValue("MAX_TOKENS", 2500));

	throwIfAborted(options.signal);

	return Promise.all(
		options.models.answers.map((model, index) =>
			askPdfAnswerModel(
				model,
				`Ответ модели ${index + 1}`,
				question,
				answerMaxTokens,
				options.signal,
			),
		),
	);
};

export const smartPdfCompareAnswers = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	options: SmartPdfAskOptions,
	includeFinalAnswer = false,
): Promise<SmartPdfComparison> => {
	const compareMaxTokens =
		options.compareMaxTokens ?? getNumberEnvValue("PDF_COMPARE_MAX_TOKENS", 4500);

	throwIfAborted(options.signal);

	return ensureComparisonSummary(
		await comparePdfAnswers(
			userQuestion.trim(),
			answers,
			options.models.compare,
			compareMaxTokens,
			options.signal,
			includeFinalAnswer,
		),
	);
};

export const smartPdfReviewComparison = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	comparison: SmartPdfComparison,
	options: SmartPdfAskOptions,
): Promise<SmartPdfComparison> => {
	throwIfAborted(options.signal);

	const contradictionReview = await reviewContradictions(
		userQuestion.trim(),
		answers,
		comparison.contradictions,
		options.models.answers[1],
		getNumberEnvValue("PDF_CONTRADICTION_REVIEW_MAX_TOKENS", 1800),
		options.signal,
	);

	return {
		...comparison,
		contradictionReview,
	};
};

export const smartPdfBuildFinalComparison = async (
	userQuestion: string,
	answers: SmartPdfAnswer[],
	comparison: SmartPdfComparison,
	options: SmartPdfAskOptions,
): Promise<SmartPdfComparison> => {
	const compareMaxTokens =
		options.compareMaxTokens ?? getNumberEnvValue("PDF_COMPARE_MAX_TOKENS", 4500);

	throwIfAborted(options.signal);

	const finalAnswer = await buildFinalAnswer(
		userQuestion.trim(),
		answers,
		comparison,
		options.models.compare,
		compareMaxTokens,
		options.signal,
	);

	return {
		...comparison,
		finalAnswer,
	};
};

export const smartPdfAsk = async (
	userQuestion: string,
	options: SmartPdfAskOptions,
): Promise<SmartPdfAskResult> => {
	const question = userQuestion.trim();
	const models = options.models.answers;
	const answerMaxTokens =
		options.answerMaxTokens ?? getNumberEnvValue("PDF_MAX_TOKENS", getNumberEnvValue("MAX_TOKENS", 2500));
	const compareMaxTokens =
		options.compareMaxTokens ?? getNumberEnvValue("PDF_COMPARE_MAX_TOKENS", 4500);

	throwIfAborted(options.signal);

	const answers = await Promise.all(
		models.map((model, index) =>
			askPdfAnswerModel(
				model,
				`Ответ модели ${index + 1}`,
				question,
				answerMaxTokens,
				options.signal,
			),
		),
	);

	throwIfAborted(options.signal);

	const comparison = await comparePdfAnswers(
		question,
		answers,
		options.models.compare,
		compareMaxTokens,
		options.signal,
		getBooleanEnvValue("SMART_PDF_FAST_MODE", true),
	);
	const comparisonWithSummary = ensureComparisonSummary(comparison);

	if (getBooleanEnvValue("SMART_PDF_FAST_MODE", true)) {
		return {
			question,
			answers,
			comparison: {
				...comparisonWithSummary,
				contradictionReview: [],
				finalAnswer:
					comparisonWithSummary.finalAnswer || buildFallbackFinalAnswer(answers),
			},
		};
	}

	const contradictionReview = await reviewContradictions(
		question,
		answers,
		comparisonWithSummary.contradictions,
		models[1],
		getNumberEnvValue("PDF_CONTRADICTION_REVIEW_MAX_TOKENS", 1800),
		options.signal,
	);
	const reviewedComparison: SmartPdfComparison = {
		...comparisonWithSummary,
		contradictionReview,
	};
	const finalAnswer = await buildFinalAnswer(
		question,
		answers,
		reviewedComparison,
		options.models.compare,
		compareMaxTokens,
		options.signal,
	);

	return {
		question,
		answers,
		comparison: {
			...reviewedComparison,
			finalAnswer,
		},
	};
};

const escapeHtml = (value: string): string =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");

const escapeHtmlWithInlineFormatting = (value: string): string =>
	escapeHtml(value)
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
		.replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
		.replace(/`([^`\n]+)`/g, "<code>$1</code>");

const normalizeReportText = (value: string): string =>
	value
		.replace(/\r\n?/g, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/&nbsp;/gi, " ")
		.replace(/[ \t]+$/gm, "")
		.replace(/^\s*```(?:\w+)?\s*$/gm, "")
		.replace(/^\s*```\s*$/gm, "")
		.replace(/^\s*#{1,6}\s+/gm, "")
		.replace(/^\s*[*_]{1,3}([^*\n_]+)[*_]{1,3}\s*$/gm, "$1")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

const isMarkdownTableLine = (line: string): boolean =>
	/^\s*\|.*\|\s*$/.test(line) || /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

const renderParagraph = (lines: string[]): string => {
	const content = lines
		.map((line) => escapeHtmlWithInlineFormatting(line))
		.join("<br>");

	return `<p>${content}</p>`;
};

const renderTextLines = (value: string, emptyText: string): string => {
	const text = normalizeReportText(value || emptyText);
	const lines = text.split("\n");
	const html: string[] = [];
	let paragraphLines: string[] = [];
	let listItems: string[] = [];

	const flushParagraph = (): void => {
		if (paragraphLines.length > 0) {
			html.push(renderParagraph(paragraphLines));
			paragraphLines = [];
		}
	};

	const flushList = (): void => {
		if (listItems.length > 0) {
			html.push(
				`<ul>${listItems
					.map((item) => `<li>${escapeHtmlWithInlineFormatting(item)}</li>`)
					.join("")}</ul>`,
			);
			listItems = [];
		}
	};

	for (const rawLine of lines) {
		const line = rawLine.trim();

		if (!line) {
			flushParagraph();
			flushList();
			continue;
		}

		if (isMarkdownTableLine(line)) {
			const tableItems = line
				.replace(/^\||\|$/g, "")
				.split("|")
				.map((item) => item.trim())
				.filter(Boolean);

			if (tableItems.length > 0 && !tableItems.every((item) => /^:?-{3,}:?$/.test(item))) {
				flushParagraph();
				listItems.push(tableItems.join(" - "));
			}
			continue;
		}

		const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
		const numberedMatch = line.match(/^\d+[.)]\s+(.+)$/);

		if (bulletMatch || numberedMatch) {
			flushParagraph();
			listItems.push((bulletMatch?.[1] ?? numberedMatch?.[1] ?? "").trim());
			continue;
		}

		flushList();
		paragraphLines.push(line);
	}

	flushParagraph();
	flushList();

	return html.join("");
};

const hasComparison = (comparison: SmartPdfComparison): boolean =>
	Boolean(
		comparison.summary ||
			comparison.finalAnswer ||
			comparison.similarities.length ||
			comparison.differences.length ||
			comparison.contradictions.length ||
			comparison.contradictionReview.length ||
			comparison.bestParts.length,
	);

const renderList = (items: string[], emptyText = "Нет данных."): string => {
	if (items.length === 0) {
		return `<p class="muted">${escapeHtml(emptyText)}</p>`;
	}

	return `<ul>${items
		.map((item) => `<li>${escapeHtml(item)}</li>`)
		.join("")}</ul>`;
};

const renderText = (value: string, emptyText = "Нет данных."): string =>
	`<div class="text-block">${renderTextLines(value, emptyText)}</div>`;

const renderComparisonSections = (comparison: SmartPdfComparison): string => {
	if (!hasComparison(comparison)) {
		return `<section class="panel warning">
			<h2>Автоматическое сравнение недоступно</h2>
			<p>Модель-сравниватель не вернула валидный JSON. Ниже приведены исходные ответы моделей.</p>
		</section>`;
	}

	return `<section class="panel">
			<h2>Краткое резюме</h2>
			${renderText(comparison.summary)}
		</section>

		<section class="panel accent-green">
			<h2>Схожие тезисы</h2>
			${renderList(comparison.similarities)}
		</section>

		<section class="panel accent-yellow">
			<h2>Различия</h2>
			${renderList(comparison.differences)}
		</section>

		<section class="panel accent-red">
			<h2>Противоречия</h2>
			${renderList(comparison.contradictions, "Прямые противоречия не указаны.")}
		</section>

		<section class="panel accent-purple">
			<h2>Проверка противоречий моделью 2</h2>
			${renderList(comparison.contradictionReview, "Дополнительная проверка не потребовалась.")}
		</section>

		<section class="panel">
			<h2>Что лучше взять из каждого ответа</h2>
			${renderList(comparison.bestParts)}
		</section>`;
};

const renderAnswerSection = (answer: SmartPdfAnswer, index: number): string => {
	const failed = answer.answer.startsWith("Модель не ответила");

	return `<section class="panel answer ${failed ? "failed" : ""}">
		<div class="answer-heading">
			<h2>${escapeHtml(answer.title || `Ответ модели ${index + 1}`)}</h2>
			<span>${escapeHtml(answer.model)}</span>
		</div>
		${renderText(answer.answer)}
	</section>`;
};

export const generateSmartPdfHtml = (report: SmartPdfAskResult): string => {
	const comparisonAvailable = hasComparison(report.comparison);

	return `<!doctype html>
<html lang="ru">
<head>
	<meta charset="utf-8">
	<title>Smart PDF-отчёт</title>
	<style>
		* {
			box-sizing: border-box;
			-webkit-print-color-adjust: exact;
			print-color-adjust: exact;
		}

		html, body {
			margin: 0;
			padding: 0;
			background: #f5f7fb;
			color: #172033;
			font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
			font-size: 14px;
			line-height: 1.55;
			-webkit-print-color-adjust: exact;
			print-color-adjust: exact;
		}

		body {
			padding: 0;
		}

		.report {
			width: 100%;
		}

		.header {
			padding: 22px 24px;
			margin-bottom: 18px;
			border-radius: 14px;
			background: #172033;
			color: #ffffff;
		}

		.header h1 {
			margin: 0 0 8px;
			font-size: 28px;
			line-height: 1.15;
			letter-spacing: 0;
		}

		.header p {
			margin: 0;
			color: #d9e2f2;
		}

		.panel {
			margin: 0 0 14px;
			padding: 18px 20px;
			border: 1px solid #d9e1ef;
			border-radius: 10px;
			background: #ffffff;
		}

		.panel:not(.answer) {
			break-inside: avoid;
		}

		.panel h2 {
			margin: 0 0 10px;
			color: #172033;
			font-size: 18px;
			line-height: 1.25;
			letter-spacing: 0;
		}

		.text-block {
			overflow-wrap: anywhere;
		}

		.text-block p {
			margin: 0 0 10px;
		}

		.text-block p:last-child,
		.text-block ul:last-child {
			margin-bottom: 0;
		}

		ul {
			margin: 0 0 10px;
			padding-left: 20px;
		}

		code {
			padding: 1px 4px;
			border-radius: 4px;
			background: #eef2f7;
			color: #172033;
			font-family: "SFMono-Regular", Consolas, monospace;
			font-size: 0.92em;
		}

		li {
			margin: 6px 0;
			overflow-wrap: anywhere;
		}

		.muted {
			margin: 0;
			color: #69758a;
		}

		.accent-green {
			border-color: #91d9aa;
			background: #eaf8ef;
		}

		.accent-yellow {
			border-color: #efd37b;
			background: #fff8dd;
		}

		.accent-red {
			border-color: #f0a0a0;
			background: #fff0f0;
		}

		.accent-purple {
			border-color: #c7b0f4;
			background: #f4efff;
		}

		.accent-blue {
			border-color: #92b9ff;
			background: #edf4ff;
		}

		.warning {
			border-color: #efd37b;
			background: #fff8dd;
		}

		.answer-heading {
			display: flex;
			align-items: flex-start;
			justify-content: space-between;
			gap: 16px;
			margin-bottom: 10px;
			break-after: avoid;
		}

		.answer {
			break-inside: auto;
		}

		.answer-heading h2 {
			margin: 0;
		}

		.answer-heading span {
			max-width: 48%;
			padding: 4px 8px;
			border-radius: 999px;
			background: #eef2f7;
			color: #4d5b70;
			font-size: 11px;
			line-height: 1.35;
			text-align: right;
			overflow-wrap: anywhere;
		}

		.answer.failed {
			border-color: #f0a0a0;
			background: #fff7f7;
		}

		.footer {
			margin-top: 18px;
			color: #69758a;
			font-size: 12px;
			text-align: center;
		}
	</style>
</head>
<body>
	<main class="report">
		<header class="header">
			<h1>Smart PDF-отчёт</h1>
			<p>Сравнение независимых ответов трёх моделей OpenRouter</p>
		</header>

		<section class="panel">
			<h2>Вопрос пользователя</h2>
			${renderText(report.question)}
		</section>

		${renderComparisonSections(report.comparison)}

		${report.answers.map((answer, index) => renderAnswerSection(answer, index)).join("\n")}

		${comparisonAvailable ? `<section class="panel accent-blue">
			<h2>Финальный лучший ответ</h2>
			${renderText(report.comparison.finalAnswer)}
		</section>` : ""}

		<div class="footer">Файл сгенерирован ${escapeHtml(new Date().toLocaleString("ru-RU"))}</div>
	</main>
</body>
</html>`;
};

const createSmartPdfOutputPath = (): string =>
	path.join(os.tmpdir(), `smart-report-${Date.now()}.pdf`);

const getChromiumPackUrl = (): string => {
	const configuredUrl =
		process.env.SPARTICUZ_CHROMIUM_PACK_URL?.trim() ??
		process.env.CHROMIUM_MIN_PACK_URL?.trim();

	if (configuredUrl) {
		return configuredUrl;
	}

	const arch = process.arch === "arm64" ? "arm64" : "x64";
	return `https://github.com/Sparticuz/chromium/releases/download/v143.0.4/chromium-v143.0.4-pack.${arch}.tar`;
};

const getBrowserExecutablePath = async (): Promise<string> => {
	const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
	return executablePath || chromium.executablePath(getChromiumPackUrl());
};

export const generateSmartPdfPdf = async (
	html: string,
	outputPath = createSmartPdfOutputPath(),
): Promise<string> => {
	const headless = process.env.PUPPETEER_EXECUTABLE_PATH?.trim()
		? true
		: "shell";
	const browser = await puppeteer.launch({
		args: puppeteer.defaultArgs({
			args: chromium.args,
			headless,
		}),
		defaultViewport: {
			deviceScaleFactor: 1,
			hasTouch: false,
			height: 1080,
			isLandscape: false,
			isMobile: false,
			width: 1440,
		},
		executablePath: await getBrowserExecutablePath(),
		headless,
	});

	try {
		const page = await browser.newPage();
		await page.setContent(html, { waitUntil: "networkidle0" });
		await page.pdf({
			path: outputPath,
			format: "A4",
			printBackground: true,
			margin: {
				top: "20mm",
				right: "20mm",
				bottom: "20mm",
				left: "20mm",
			},
		});

		await fs.stat(outputPath);

		return outputPath;
	} finally {
		await browser.close();
	}
};
