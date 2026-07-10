import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Markup, Telegraf } from "telegraf";
import type { Context } from "telegraf";
import {
	askModel,
	combinedAsk,
	formatTokenUsage,
	getDeepSeekBalance,
	getModel,
	getOpenRouterUserMessage,
	getOpenRouterKeyInfo,
	listModels,
	resolveModelId,
	type DeepSeekBalance,
	type ModelId,
	type ModelTier,
	type OpenRouterKeyInfo,
	type OpenRouterLimitReset,
	type UserModelConfig,
} from "./ai/index.js";
import {
	generateSmartPdfHtml,
	generateSmartPdfPdf,
	smartPdfAsk,
} from "./ai/smartPdf.js";
import { requireEnv } from "./functions.js";
import {
	appendUserHistory,
	addUserApiCredential,
	addUserCustomModel,
	clearUserActiveRequest,
	clearUserPendingAction,
	createSmartPdfWorkflowJob,
	consumeSystemModelDailyRequest,
	getUserApiCredentials,
	getUserActiveRequest,
	getUserCustomModels,
	getUserHistory,
	getUserModel,
	getUserPendingAction,
	getUserSmartModelSettings,
	isUserActiveRequestStopRequested,
	isAllowedUser,
	removeUserApiCredential,
	removeUserCustomModel,
	requestUserActiveRequestStop,
	resetUserHistory,
	resolveUserModelCredential,
	setUserPendingAction,
	setUserSmartModelRole,
	setUserModel,
	tryStartUserActiveRequest,
	type SystemModelDailyUsage,
	type UserActiveRequestKind,
	type UserPendingActionKind,
	type UserSmartModelRole,
} from "./storage.js";
import {
	getSmartPdfWorkflowEnabled,
	triggerSmartPdfWorkflow,
} from "./smartPdfWorkflow.js";

const maxTelegramMessageLength = 3900;
const typingRefreshIntervalMs = 4000;
const defaultAiRequestTimeoutMs = 280_000;
const defaultTelegramHandlerTimeoutMs = 290_000;

type ActiveAiRequest = {
	id: string;
	controller: AbortController;
	kind: UserActiveRequestKind;
	stopping: boolean;
	timedOut: boolean;
	timeoutTimer?: ReturnType<typeof setTimeout>;
};

type TelegramKeyboard = Parameters<Context["reply"]>[1];
type InlineKeyboard = ReturnType<typeof Markup.inlineKeyboard>;

type ProviderConfig = {
	id: "openrouter" | "deepseek" | "openai";
	label: "OpenRouter" | "DeepSeek" | "OpenAI";
	baseUrl: string;
	systemApiKeyEnv?: string;
};

const providerConfigs: Record<ProviderConfig["id"], ProviderConfig> = {
	openrouter: {
		id: "openrouter",
		label: "OpenRouter",
		baseUrl: "https://openrouter.ai/api/v1",
		systemApiKeyEnv: "OPENROUTER_API_KEY",
	},
	deepseek: {
		id: "deepseek",
		label: "DeepSeek",
		baseUrl: "https://api.deepseek.com",
	},
	openai: {
		id: "openai",
		label: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
	},
};

const replyMenuLabels = {
	chat: "💬 Чат",
	limits: "📊 Лимиты и баланс",
	settings: "⚙️ Настройки",
	back: "⬅️ Главное меню",
	smart: "🧠 Smart ответ",
	smartPdf: "📄 Smart PDF",
	reset: "🧹 Очистить историю",
	stop: "⏹ Остановить запрос",
	selectModel: "🤖 Модель по умолчанию",
	myApis: "🔑 Мои API",
	addApi: "➕ Добавить API",
	myModels: "📚 Мои модели",
	smartModels: "🧠 Smart модели",
} as const;

const activeAiRequests = new Map<number, ActiveAiRequest>();

const codeFencePattern = /^\s*(```|~~~)/;
const htmlLineBreakPattern = /[ \t]*(?:<br\s*\/?>|&lt;br\s*\/?&gt;)[ \t]*/gi;
const inlineCodePattern = /(`[^`]*`)/g;

const getUserId = (ctx: Context): number | undefined => ctx.from?.id;

const getMessageText = (ctx: Context): string | undefined => {
	const message = ctx.message;
	return message && "text" in message ? message.text : undefined;
};

const getCallbackData = (ctx: Context): string | undefined => {
	const callbackQuery = ctx.callbackQuery;
	return callbackQuery && "data" in callbackQuery ? callbackQuery.data : undefined;
};

const isInterruptCommand = (text: string | undefined): boolean =>
	Boolean(text?.trim().match(/^\/stop(@\w+)?(?:\s|$)/i));

const isInterruptAction = (data: string | undefined): boolean =>
	data === "cmd:stop";

const isSmartPdfCommand = (text: string | undefined): boolean =>
	Boolean(text?.trim().match(/^\/smart_pdf(@\w+)?(?:\s|$)/i));

const getPositiveNumberEnvValue = (name: string, fallback: number): number => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0
		? value
		: fallback;
};

const getAiRequestTimeoutMs = (): number =>
	getPositiveNumberEnvValue("AI_REQUEST_TIMEOUT_MS", defaultAiRequestTimeoutMs);

const getTelegramHandlerTimeoutMs = (): number =>
	getPositiveNumberEnvValue(
		"TELEGRAM_HANDLER_TIMEOUT_MS",
		defaultTelegramHandlerTimeoutMs,
	);

const replyActiveAiRequest = async (ctx: Context): Promise<void> => {
	const message =
		"Я уже думаю над предыдущим запросом. Дождись ответа или останови текущий запрос кнопкой.";

	if (ctx.callbackQuery) {
		await ctx.answerCbQuery(message).catch(console.error);
		return;
	}

	await ctx.reply(message, stopKeyboard());
};

const replyActiveSmartPdfRequest = async (ctx: Context): Promise<void> => {
	const message =
		"Я ещё готовлю предыдущий smart PDF-отчёт. Дождись результата или останови текущий запрос кнопкой.";

	if (ctx.callbackQuery) {
		await ctx.answerCbQuery(message).catch(console.error);
		return;
	}

	await ctx.reply(message, stopKeyboard());
};

const getAiRequestAbortMessage = (request: ActiveAiRequest): string =>
	request.timedOut
		? "AI-запрос занял слишком много времени и был остановлен. Попробуй сократить вопрос или запустить его позже."
		: "AI-запрос остановлен. Можешь отправить новый вопрос.";

const getSmartPdfUserMessage = (error: unknown): string => {
	const message = error instanceof Error ? error.message : "";

	if (
		message &&
		!message.includes("OpenRouter") &&
		!message.includes("OPENROUTER_API_KEY")
	) {
		return `Ошибка PDF: ${message}`;
	}

	return getOpenRouterUserMessage(error);
};

const getSmartUserMessage = (error: unknown): string => {
	const message = error instanceof Error ? error.message : "";

	if (message.includes("OpenRouter") || message.includes("OPENROUTER_API_KEY")) {
		return getOpenRouterUserMessage(error);
	}

	return "Не получилось получить ответ от выбранных smart-моделей. Проверь API key и модели в настройках.";
};

const clearAiRequestTimeout = (request: ActiveAiRequest): void => {
	if (request.timeoutTimer) {
		clearTimeout(request.timeoutTimer);
		request.timeoutTimer = undefined;
	}
};

const startAiRequest = async (
	userId: number,
	kind: UserActiveRequestKind = "ai",
): Promise<ActiveAiRequest | undefined> => {
	if (activeAiRequests.has(userId)) {
		return undefined;
	}

	const request: ActiveAiRequest = {
		id: randomUUID(),
		controller: new AbortController(),
		kind,
		stopping: false,
		timedOut: false,
	};

	request.timeoutTimer = setTimeout(() => {
		request.timedOut = true;
		stopAiRequest(request);
	}, getAiRequestTimeoutMs());

	const started = await tryStartUserActiveRequest(userId, request.id, kind);
	if (!started) {
		clearAiRequestTimeout(request);
		return undefined;
	}

	activeAiRequests.set(userId, request);

	return request;
};

const finishAiRequest = async (
	userId: number,
	request: ActiveAiRequest,
): Promise<void> => {
	if (activeAiRequests.get(userId) === request) {
		activeAiRequests.delete(userId);
	}

	clearAiRequestTimeout(request);
	await clearUserActiveRequest(userId, request.id).catch(console.error);
};

const stopAiRequest = (request: ActiveAiRequest): void => {
	if (!request.stopping) {
		request.stopping = true;
		request.controller.abort();
	}
};

const syncAiRequestStop = async (
	userId: number,
	request: ActiveAiRequest,
): Promise<void> => {
	if (
		request.controller.signal.aborted ||
		(await isUserActiveRequestStopRequested(userId, request.id))
	) {
		stopAiRequest(request);
	}
};

const throwIfAiRequestStopped = async (
	userId: number,
	request: ActiveAiRequest,
): Promise<void> => {
	await syncAiRequestStop(userId, request);

	if (request.controller.signal.aborted) {
		throw new Error("AI request stopped");
	}
};

const requireAllowedUser = async (ctx: Context): Promise<number | undefined> => {
	const userId = getUserId(ctx);

	if (!userId || !isAllowedUser(userId)) {
		await ctx.reply("Доступ к боту ограничен.");
		return undefined;
	}

	return userId;
};

const chunkText = (text: string): string[] => {
	const chunks: string[] = [];
	let remainingText = text.trim();

	while (remainingText.length > maxTelegramMessageLength) {
		let splitIndex = remainingText.lastIndexOf("\n\n", maxTelegramMessageLength);

		if (splitIndex < maxTelegramMessageLength / 2) {
			splitIndex = remainingText.lastIndexOf("\n", maxTelegramMessageLength);
		}

		if (splitIndex < maxTelegramMessageLength / 2) {
			splitIndex = remainingText.lastIndexOf(" ", maxTelegramMessageLength);
		}

		if (splitIndex <= 0) {
			splitIndex = maxTelegramMessageLength;
		}

		chunks.push(remainingText.slice(0, splitIndex).trimEnd());
		remainingText = remainingText.slice(splitIndex).trimStart();
	}

	if (remainingText) {
		chunks.push(remainingText);
	}

	return chunks.length > 0 ? chunks : [text];
};

const normalizeTelegramText = (text: string): string => {
	let insideCodeFence = false;
	const normalizedLines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
		if (codeFencePattern.test(line)) {
			insideCodeFence = !insideCodeFence;
			return line;
		}

		if (insideCodeFence) {
			return line;
		}

		return line
			.split(inlineCodePattern)
			.map((segment) =>
				segment.startsWith("`")
					? segment
					: segment.replace(htmlLineBreakPattern, "\n").replace(/&nbsp;/gi, " "),
			)
			.join("");
	});

	return normalizedLines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim();
};

const replyLongText = async (
	ctx: Context,
	text: string,
	finalKeyboard?: TelegramKeyboard,
): Promise<void> => {
	const chunks = chunkText(normalizeTelegramText(text));

	for (const [index, chunk] of chunks.entries()) {
		await ctx.reply(chunk, index === chunks.length - 1 ? finalKeyboard : undefined);
	}
};

const startTypingLoop = (
	ctx: Context,
	userId?: number,
	request?: ActiveAiRequest,
): (() => void) => {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const sendTyping = async (): Promise<void> => {
		if (stopped) return;

		try {
			if (userId && request) {
				await syncAiRequestStop(userId, request);
				if (request.controller.signal.aborted) {
					return;
				}
			}

			await ctx.sendChatAction("typing");
		} catch (error) {
			console.error(error);
		}

		if (!stopped) {
			timer = setTimeout(() => {
				void sendTyping();
			}, typingRefreshIntervalMs);
		}
	};

	void sendTyping();

	return () => {
		stopped = true;
		if (timer) {
			clearTimeout(timer);
		}
	};
};

const withTypingLoop = async <T>(
	ctx: Context,
	action: () => Promise<T>,
	userId?: number,
	request?: ActiveAiRequest,
): Promise<T> => {
	const stopTyping = startTypingLoop(ctx, userId, request);

	try {
		return await action();
	} finally {
		stopTyping();
	}
};

const mainMenuKeyboard = () =>
	Markup.keyboard([
		[replyMenuLabels.chat],
		[replyMenuLabels.limits, replyMenuLabels.settings],
	]).resize();

const chatSectionKeyboard = () =>
	Markup.keyboard([
		[replyMenuLabels.smart, replyMenuLabels.smartPdf],
		[replyMenuLabels.reset, replyMenuLabels.stop],
		[replyMenuLabels.back],
	]).resize();

const settingsKeyboard = () =>
	Markup.keyboard([
		[replyMenuLabels.selectModel],
		[replyMenuLabels.myApis, replyMenuLabels.addApi],
		[replyMenuLabels.myModels, replyMenuLabels.smartModels],
		[replyMenuLabels.back],
	]).resize();

const providerReplyKeyboard = () =>
	Markup.keyboard([
		[providerConfigs.openrouter.label, providerConfigs.deepseek.label],
		[providerConfigs.openai.label],
		[replyMenuLabels.settings, replyMenuLabels.back],
	]).resize();

const limitsReplyKeyboard = (credentials: Array<{ label: string }>) =>
	Markup.keyboard([
		...credentials.map((credential) => [`📈 ${truncateText(credential.label, 46)}`]),
		[replyMenuLabels.back],
	]).resize();

const userApisReplyKeyboard = (credentials: Array<{ label: string }>) =>
	Markup.keyboard([
		...credentials.map((credential) => [`🔑 ${truncateText(credential.label, 46)}`]),
		[replyMenuLabels.addApi, replyMenuLabels.settings],
		[replyMenuLabels.back],
	]).resize();

const userModelsReplyKeyboard = (models: Array<{ label: string }>) =>
	Markup.keyboard([
		...models.map((model) => [`🤖 ${truncateText(model.label, 46)}`]),
		[replyMenuLabels.settings, replyMenuLabels.back],
	]).resize();

const backToMenuKeyboard = () =>
	Markup.inlineKeyboard([[Markup.button.callback("Назад в меню", "cmd:menu")]]);

const backToSettingsKeyboard = () =>
	Markup.inlineKeyboard([[Markup.button.callback("Назад в настройки", "cmd:settings")]]);

const pendingQuestionKeyboard = () =>
	Markup.inlineKeyboard([
		[
			Markup.button.callback("Отмена", "cmd:cancel_pending"),
			Markup.button.callback("Меню", "cmd:menu"),
		],
	]);

const resetConfirmKeyboard = () =>
	Markup.inlineKeyboard([
		[
			Markup.button.callback("Очистить", "cmd:reset_confirm"),
			Markup.button.callback("Отмена", "cmd:reset_cancel"),
		],
		[Markup.button.callback("Назад в меню", "cmd:menu")],
	]);

const stopKeyboard = () =>
	Markup.inlineKeyboard([[Markup.button.callback("Остановить запрос", "cmd:stop")]]);

const truncateText = (value: string, maxLength: number): string =>
	value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`;

const smartModelRoleLabels: Record<UserSmartModelRole, string> = {
	author: "Smart автор",
	critic: "Smart критик",
	editor: "Smart редактор",
	pdf1: "PDF модель 1",
	pdf2: "PDF модель 2",
	pdf3: "PDF модель 3",
	pdfCompare: "PDF сравнение",
};

const smartModelRoles: UserSmartModelRole[] = [
	"author",
	"critic",
	"editor",
	"pdf1",
	"pdf2",
	"pdf3",
	"pdfCompare",
];

const smartModelRoleCallbackCodes: Record<UserSmartModelRole, string> = {
	author: "a",
	critic: "c",
	editor: "e",
	pdf1: "p1",
	pdf2: "p2",
	pdf3: "p3",
	pdfCompare: "pc",
};

const smartModelRoleByCallbackCode: Record<string, UserSmartModelRole> = {
	a: "author",
	author: "author",
	c: "critic",
	critic: "critic",
	e: "editor",
	editor: "editor",
	p1: "pdf1",
	pdf1: "pdf1",
	p2: "pdf2",
	pdf2: "pdf2",
	p3: "pdf3",
	pdf3: "pdf3",
	pc: "pdfCompare",
	pdfCompare: "pdfCompare",
	pdf_compare: "pdfCompare",
};

const modelKeyboard = (
	currentModelId: ModelId | undefined,
	userModels: UserModelConfig[] = [],
) =>
	Markup.inlineKeyboard(
		listModels(undefined, userModels)
			.map((model) => [
				Markup.button.callback(
					`${model.id === currentModelId ? "Текущая: " : ""}${modelTierLabel(model.tier)}: ${truncateText(model.label, 44)}`,
					`model:${model.id}`,
				),
			])
			.concat([
				[Markup.button.callback("Мои модели", "cmd:my_models")],
				[Markup.button.callback("Назад в меню", "cmd:menu")],
			]),
	);

const smartModelsKeyboard = (
	settings: Record<UserSmartModelRole, ModelId>,
	userModels: UserModelConfig[],
) =>
	Markup.inlineKeyboard([
		...smartModelRoles.map((role) => {
			const model = getModel(settings[role], userModels);
			return [
				Markup.button.callback(
					`${smartModelRoleLabels[role]}: ${truncateText(model.label, 28)}`,
					`smartrole:${smartModelRoleCallbackCodes[role]}`,
				),
			];
		}),
		[Markup.button.callback("Назад в настройки", "cmd:settings")],
	]);

const smartModelRoleKeyboard = (
	role: UserSmartModelRole,
	currentModelId: ModelId,
	userModels: UserModelConfig[],
) =>
	Markup.inlineKeyboard(
		listModels(undefined, userModels)
			.map((model) => [
				Markup.button.callback(
					`${model.id === currentModelId ? "Текущая: " : ""}${truncateText(model.label, 42)}`,
					`smartmodel:${smartModelRoleCallbackCodes[role]}:${model.id}`,
				),
			])
			.concat([
				[Markup.button.callback("Назад к Smart моделям", "cmd:smart_models")],
				[Markup.button.callback("Назад в настройки", "cmd:settings")],
			]),
	);

const userModelsKeyboard = (
	userModels: UserModelConfig[],
	currentModelId?: ModelId,
) =>
	Markup.inlineKeyboard(
		userModels
			.map((model) => [
				Markup.button.callback(
					`${model.id === currentModelId ? "Текущая: " : ""}${truncateText(model.label, 34)}`,
					`model:${model.id}`,
				),
				Markup.button.callback("Удалить", `delm:${model.id}`),
			])
			.concat([
				[Markup.button.callback("Как добавить модель", "cmd:add_model_help")],
				[Markup.button.callback("Назад в меню", "cmd:menu")],
			]),
	);

const providerKeyboard = () =>
	Markup.inlineKeyboard([
		[
			Markup.button.callback("OpenRouter", "addapi:openrouter"),
			Markup.button.callback("DeepSeek", "addapi:deepseek"),
		],
		[Markup.button.callback("OpenAI", "addapi:openai")],
		[Markup.button.callback("Назад в настройки", "cmd:settings")],
	]);

const userApisKeyboard = (
	credentials: Array<{ id: string; label: string }>,
) =>
	Markup.inlineKeyboard(
		credentials
			.map((credential) => [
				Markup.button.callback(
					truncateText(credential.label, 30),
					`api:${credential.id}`,
				),
				Markup.button.callback("+ модель", `addmodel:${credential.id}`),
				Markup.button.callback("Удалить", `delapi:${credential.id}`),
			])
			.concat([
				[Markup.button.callback("Добавить API", "cmd:add_api")],
				[Markup.button.callback("Назад в настройки", "cmd:settings")],
			]),
	);

const limitsApiKeyboard = (
	credentials: Array<{ id: string; label: string }>,
) =>
	Markup.inlineKeyboard(
		credentials
			.map((credential) => [
				Markup.button.callback(
					truncateText(credential.label, 44),
					`limitapi:${credential.id}`,
				),
			])
			.concat([[Markup.button.callback("Назад в меню", "cmd:menu")]]),
	);

const balanceProviderKeyboard = () =>
	Markup.inlineKeyboard([
		[
			Markup.button.callback("OpenRouter", "balance:openrouter"),
			Markup.button.callback("DeepSeek", "balance:deepseek"),
		],
		[Markup.button.callback("Назад в меню", "cmd:menu")],
	]);

const modelTierTitle = (tier: ModelTier): string =>
	tier === "free"
		? "Бесплатные модели:"
		: tier === "custom"
			? "Мои модели:"
			: "Платные модели:";

const modelTierLabel = (tier: ModelTier): string =>
	tier === "free" ? "Бесплатно" : tier === "custom" ? "Моя" : "Платно";

const modelListByTierText = (
	tier: ModelTier,
	userModels: UserModelConfig[] = [],
): string | undefined => {
	const tierModels = listModels(tier, userModels);
	if (tierModels.length === 0) {
		return undefined;
	}

	return [modelTierTitle(tier)]
		.concat(tierModels.map((model) => `${model.id} - ${model.description}`))
		.join("\n");
};

const modelListText = (userModels: UserModelConfig[] = []): string =>
	(["free", "custom", "paid"] as const)
		.map((tier) => modelListByTierText(tier, userModels))
		.filter((text): text is string => Boolean(text))
		.join("\n\n");

const addModelHelpText = (): string =>
	[
		"Добавить личную OpenAI-compatible модель:",
		"/add_model <base_url> <api_key> <model> [название]",
		"",
		"Пример:",
		"/add_model https://openrouter.ai/api/v1 sk-or-... openai/gpt-oss-120b:free GPT OSS 120B",
		"",
		"API-ключ и модель сохраняются только для твоего Telegram user id.",
	].join("\n");

const getModelProviderLabel = (model: UserModelConfig): string =>
	model.provider ?? model.apiCredentialId ?? "API";

const userModelsText = (userModels: UserModelConfig[]): string => {
	if (userModels.length === 0) {
		return ["Мои модели пока не добавлены.", "", addModelHelpText()].join("\n");
	}

	return [
		"Мои модели:",
		...userModels.map(
			(model) =>
				`${model.id} - ${model.label} (${model.model}, ${getModelProviderLabel(model)})`,
		),
		"",
		"Удалить модель: /remove_model <id>",
	].join("\n");
};

const providerIdByLabel = (provider: string): ProviderConfig["id"] | undefined => {
	const normalizedProvider = provider.toLowerCase();
	return Object.values(providerConfigs).find(
		(config) => config.label.toLowerCase() === normalizedProvider,
	)?.id;
};

const getProviderIdByBaseUrl = (baseUrl: string): ProviderConfig["id"] | undefined => {
	const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
	return Object.values(providerConfigs).find(
		(config) => config.baseUrl === normalizedBaseUrl,
	)?.id;
};

type AddModelInput = Omit<UserModelConfig, "id" | "createdAt">;

const normalizeBaseUrl = (value: string): string | undefined => {
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return undefined;
		}

		return url.toString().replace(/\/+$/, "");
	} catch {
		return undefined;
	}
};

const getProviderName = (baseUrl: string): string => {
	const hostname = new URL(baseUrl).hostname.toLowerCase();

	if (hostname.endsWith("openrouter.ai")) {
		return "OpenRouter";
	}

	if (hostname === "api.deepseek.com") {
		return "DeepSeek";
	}

	if (hostname === "api.openai.com") {
		return "OpenAI";
	}

	return hostname;
};

const parseAddModelInput = (text: string): AddModelInput | undefined => {
	const input = text.replace(/^\/add_model(@\w+)?\s*/i, "").trim();
	const [baseUrlValue, apiKey, model, ...labelParts] = input.split(/\s+/);
	const baseUrl = baseUrlValue ? normalizeBaseUrl(baseUrlValue) : undefined;

	if (!baseUrl || !apiKey || !model) {
		return undefined;
	}

	const label = labelParts.join(" ").trim() || model;

	return {
		label: truncateText(label, 80),
		provider: getProviderName(baseUrl),
		baseUrl,
		apiKey,
		model,
	};
};

const getResolvedUserModels = async (
	userId: number,
): Promise<Array<UserModelConfig & { provider: string; baseUrl: string; apiKey: string }>> =>
	(
		await Promise.all(
			(await getUserCustomModels(userId)).map((model) =>
				resolveUserModelCredential(userId, model),
			),
		)
	).filter(
		(model): model is UserModelConfig & { provider: string; baseUrl: string; apiKey: string } =>
			Boolean(model),
	);

const replyOrEditText = async (
	ctx: Context,
	text: string,
	keyboard?: TelegramKeyboard,
): Promise<void> => {
	const isInlineKeyboard = Boolean(
		keyboard &&
		"reply_markup" in keyboard &&
		keyboard.reply_markup &&
		"inline_keyboard" in keyboard.reply_markup,
	);

	if (ctx.callbackQuery && isInlineKeyboard) {
		try {
			await ctx.editMessageText(text, keyboard as InlineKeyboard);
			return;
		} catch (error) {
			console.error(error);
		}
	}

	await ctx.reply(text, keyboard);
};

const mainMenuText = (currentModel: ReturnType<typeof getModel>): string =>
	[
		"AI bot готов.",
		`Текущая модель: ${currentModel.label}`,
		"",
		"Выбери действие кнопками ниже.",
		"Обычный вопрос можно просто отправить текстом.",
	].join("\n");

const getUserModelSelection = async (
	userId: number,
): Promise<{
	currentModel: ReturnType<typeof getModel>;
	currentModelId: ModelId;
	userModels: UserModelConfig[];
}> => {
	const [storedModelId, userModels] = await Promise.all([
		getUserModel(userId),
		getResolvedUserModels(userId),
	]);
	const currentModel = getModel(storedModelId, userModels);

	return {
		currentModel,
		currentModelId: currentModel.id,
		userModels,
	};
};

const resolveSmartModelSettings = async (
	userId: number,
): Promise<{
	settings: Record<UserSmartModelRole, ModelId>;
	userModels: UserModelConfig[];
}> => {
	const [storedModelId, userModels, smartSettings] = await Promise.all([
		getUserModel(userId),
		getResolvedUserModels(userId),
		getUserSmartModelSettings(userId),
	]);
	const currentModel = getModel(storedModelId, userModels);
	const getRoleModelId = (
		role: UserSmartModelRole,
		fallbackRole?: UserSmartModelRole,
	): ModelId =>
		getModel(
			smartSettings[role] ??
				(fallbackRole ? smartSettings[fallbackRole] : undefined) ??
				currentModel.id,
			userModels,
		).id;

	return {
		userModels,
		settings: {
			author: getRoleModelId("author"),
			critic: getRoleModelId("critic"),
			editor: getRoleModelId("editor"),
			pdf1: getRoleModelId("pdf1", "author"),
			pdf2: getRoleModelId("pdf2", "critic"),
			pdf3: getRoleModelId("pdf3", "editor"),
			pdfCompare: getRoleModelId("pdfCompare", "author"),
		},
	};
};

const getSmartAskModels = async (
	userId: number,
): Promise<{
	author: ReturnType<typeof getModel>;
	critic: ReturnType<typeof getModel>;
	editor: ReturnType<typeof getModel>;
}> => {
	const { settings, userModels } = await resolveSmartModelSettings(userId);
	return {
		author: getModel(settings.author, userModels),
		critic: getModel(settings.critic, userModels),
		editor: getModel(settings.editor, userModels),
	};
};

const getSmartPdfModels = async (
	userId: number,
): Promise<{
	answers: [
		ReturnType<typeof getModel>,
		ReturnType<typeof getModel>,
		ReturnType<typeof getModel>,
	];
	compare: ReturnType<typeof getModel>;
}> => {
	const { settings, userModels } = await resolveSmartModelSettings(userId);
	return {
		answers: [
			getModel(settings.pdf1, userModels),
			getModel(settings.pdf2, userModels),
			getModel(settings.pdf3, userModels),
		],
		compare: getModel(settings.pdfCompare, userModels),
	};
};

const smartModelsText = (
	settings: Record<UserSmartModelRole, ModelId>,
	userModels: UserModelConfig[],
): string =>
	[
		"🧠 Smart модели",
		"",
		...smartModelRoles.map((role) => {
			const model = getModel(settings[role], userModels);
			return `${smartModelRoleLabels[role]}: ${model.label}`;
		}),
		"",
		"Выбери роль, чтобы сменить модель.",
	].join("\n");

const showSmartModelsSection = async (
	ctx: Context,
	userId: number,
): Promise<void> => {
	const { settings, userModels } = await resolveSmartModelSettings(userId);
	await replyOrEditText(
		ctx,
		smartModelsText(settings, userModels),
		smartModelsKeyboard(settings, userModels),
	);
};

const showMainMenu = async (ctx: Context, userId: number): Promise<void> => {
	const { currentModel } = await getUserModelSelection(userId);
	await replyOrEditText(ctx, mainMenuText(currentModel), mainMenuKeyboard());
};

const showChatSection = async (ctx: Context, userId: number): Promise<void> => {
	const { currentModel } = await getUserModelSelection(userId);
	await replyOrEditText(
		ctx,
		[
			"💬 Чат",
			`Текущая модель: ${currentModel.label}`,
			"",
			"Просто отправь текст — отвечу текущей моделью.",
			"Или выбери действие на нижней клавиатуре.",
		].join("\n"),
		chatSectionKeyboard(),
	);
};

const showSettingsSection = async (ctx: Context, userId: number): Promise<void> => {
	const { currentModel } = await getUserModelSelection(userId);
	await replyOrEditText(
		ctx,
		[
			"⚙️ Настройки",
			`Модель по умолчанию: ${currentModel.label}`,
			"",
			"Выбери действие на нижней клавиатуре.",
		].join("\n"),
		settingsKeyboard(),
	);
};

const formatCreditAmount = (
	value: number | null | undefined,
	nullLabel = "без лимита",
): string => {
	if (value === null || value === undefined) {
		return nullLabel;
	}

	const formatter = new Intl.NumberFormat("en-US", {
		minimumFractionDigits: value >= 1 ? 2 : 4,
		maximumFractionDigits: 6,
	});

	return `$${formatter.format(value)}`;
};

const formatLimitReset = (reset: OpenRouterLimitReset): string => {
	switch (reset) {
		case "daily":
			return "ежедневно";
		case "weekly":
			return "еженедельно";
		case "monthly":
			return "ежемесячно";
		case null:
			return "не сбрасывается";
		default:
			return reset;
	}
};

const formatOptionalDate = (value: string | null | undefined): string => {
	if (!value) {
		return "не истекает";
	}

	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return value;
	}

	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

const formatSystemModelLimitReset = (resetAt: string): string => {
	const date = new Date(resetAt);
	if (Number.isNaN(date.getTime())) {
		return "завтра";
	}

	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

const systemModelLimitMessage = (usage: SystemModelDailyUsage): string =>
	[
		`Лимит встроенной модели исчерпан: ${usage.limit} запросов в сутки.`,
		`Сброс: ${formatSystemModelLimitReset(usage.resetAt)}.`,
		"Можно выбрать пользовательскую модель со своим API в настройках.",
	].join("\n");

const usesSystemModel = (...models: Array<ReturnType<typeof getModel>>): boolean =>
	models.some((model) => model.tier !== "custom");

const ensureSystemModelDailyQuota = async (
	ctx: Context,
	userId: number,
	...models: Array<ReturnType<typeof getModel>>
): Promise<boolean> => {
	if (!usesSystemModel(...models)) {
		return true;
	}

	const usage = await consumeSystemModelDailyRequest(userId);
	if (usage.allowed) {
		return true;
	}

	await ctx.reply(systemModelLimitMessage(usage), mainMenuKeyboard());
	return false;
};

const formatOpenRouterLimits = (keyInfo: OpenRouterKeyInfo): string => {
	const freeModelDailyLimit = keyInfo.is_free_tier ? 50 : 1000;
	const byokLimitMode = keyInfo.include_byok_in_limit
		? "включен в лимит"
		: "не включен в лимит";

	return [
		"Лимиты OpenRouter API",
		"Данные по текущему OPENROUTER_API_KEY.",
		keyInfo.label ? `Ключ: ${keyInfo.label}` : undefined,
		`Кредитный лимит: ${formatCreditAmount(keyInfo.limit)} (${formatLimitReset(keyInfo.limit_reset)})`,
		`Осталось: ${formatCreditAmount(keyInfo.limit_remaining, "не ограничено")}`,
		`Расход: сегодня ${formatCreditAmount(keyInfo.usage_daily)}, неделя ${formatCreditAmount(keyInfo.usage_weekly)}, месяц ${formatCreditAmount(keyInfo.usage_monthly)}, всего ${formatCreditAmount(keyInfo.usage)}`,
		`BYOK: сегодня ${formatCreditAmount(keyInfo.byok_usage_daily)}, неделя ${formatCreditAmount(keyInfo.byok_usage_weekly)}, месяц ${formatCreditAmount(keyInfo.byok_usage_monthly)}, всего ${formatCreditAmount(keyInfo.byok_usage)} (${byokLimitMode})`,
		`Free-модели OpenRouter: 20 запросов/мин, ${freeModelDailyLimit} запросов/день`,
		`Истекает: ${formatOptionalDate(keyInfo.expires_at)}`,
	]
		.filter((line): line is string => Boolean(line))
		.join("\n");
};

const formatDeepSeekBalance = (balance: DeepSeekBalance): string => {
	const totalBalances = balance.balance_infos.map(
		(info) => `total_balance (${info.currency}): ${info.total_balance}`,
	);

	return [
		"Баланс DeepSeek API",
		"Данные по выбранному DeepSeek API.",
		...(totalBalances.length > 0 ? totalBalances : ["total_balance: нет данных"]),
	].join("\n");
};

const replyOpenRouterLimits = async (
	ctx: Context,
	apiKey?: string,
	label = "OPENROUTER_API_KEY",
): Promise<void> => {
	try {
		const keyInfo = await getOpenRouterKeyInfo(apiKey);
		await ctx.reply(
			formatOpenRouterLimits(keyInfo).replace(
				"Данные по текущему OPENROUTER_API_KEY.",
				`Данные по API: ${label}.`,
			),
			backToMenuKeyboard(),
		);
	} catch (error) {
		console.error(error);
		await ctx.reply(
			"Не получилось получить лимиты OpenRouter. Проверь API key и попробуй позже.",
			backToMenuKeyboard(),
		);
	}
};

const replyDeepSeekBalance = async (
	ctx: Context,
	apiKey: string | undefined,
	label: string,
): Promise<void> => {
	if (!apiKey) {
		await ctx.reply(
			"Для баланса DeepSeek выбери пользовательский DeepSeek API в списке.",
			backToMenuKeyboard(),
		);
		return;
	}

	try {
		const balance = await getDeepSeekBalance(apiKey);
		await ctx.reply(
			formatDeepSeekBalance(balance).replace(
				"Данные по выбранному DeepSeek API.",
				`Данные по API: ${label}.`,
			),
			backToMenuKeyboard(),
		);
	} catch (error) {
		console.error(error);
		await ctx.reply(
			"Не получилось получить баланс DeepSeek. Проверь API key и попробуй позже.",
			backToMenuKeyboard(),
		);
	}
};

type ApiListItem = {
	id: string;
	label: string;
	provider: string;
	baseUrl: string;
	apiKey?: string;
	isSystem: boolean;
};

const getAvailableApiList = async (userId: number): Promise<ApiListItem[]> => {
	const userCredentials = await getUserApiCredentials(userId);
	const systemCredentials = Object.values(providerConfigs)
		.filter((config) => config.systemApiKeyEnv && process.env[config.systemApiKeyEnv])
		.map((config) => ({
			id: `system:${config.id}`,
			label: `${config.label} (системный)`,
			provider: config.label,
			baseUrl: config.baseUrl,
			apiKey: process.env[config.systemApiKeyEnv as string],
			isSystem: true,
		}));

	return [
		...systemCredentials,
		...userCredentials.map((credential) => ({
			id: credential.id,
			label: `${credential.label} (${credential.provider})`,
			provider: credential.provider,
			baseUrl: credential.baseUrl,
			apiKey: credential.apiKey,
			isSystem: false,
		})),
	];
};

const stripReplyPrefix = (value: string, prefix: string): string | undefined =>
	value.startsWith(prefix) ? value.slice(prefix.length).trim() : undefined;

const findApiByReplyLabel = async (
	userId: number,
	message: string,
): Promise<ApiListItem | undefined> => {
	const label = stripReplyPrefix(message, "📈 ");
	if (!label) {
		return undefined;
	}

	return (await getAvailableApiList(userId)).find(
		(api) => truncateText(api.label, 46) === label || api.label === label,
	);
};

const findUserApiByReplyLabel = async (
	userId: number,
	message: string,
) => {
	const label = stripReplyPrefix(message, "🔑 ");
	if (!label) {
		return undefined;
	}

	return (await getUserApiCredentials(userId)).find(
		(api) => truncateText(api.label, 46) === label || api.label === label,
	);
};

const findModelByReplyLabel = async (
	userId: number,
	message: string,
) => {
	const label = stripReplyPrefix(message, "🤖 ");
	if (!label) {
		return undefined;
	}

	const userModels = await getResolvedUserModels(userId);
	return listModels(undefined, userModels).find(
		(model) => truncateText(model.label, 46) === label || model.label === label,
	);
};

const showLimitsSection = async (ctx: Context, userId: number): Promise<void> => {
	const apis = await getAvailableApiList(userId);

	if (apis.length === 0) {
		await replyOrEditText(
			ctx,
			"API пока не добавлены. Добавь API в настройках.",
			Markup.inlineKeyboard([
				[Markup.button.callback("Добавить API", "cmd:add_api")],
				[Markup.button.callback("Назад в меню", "cmd:menu")],
			]),
		);
		return;
	}

	await replyOrEditText(
		ctx,
		"📊 Лимиты и баланс\nВыбери API на нижней клавиатуре:",
		limitsReplyKeyboard(apis),
	);
};

const replyApiLimits = async (ctx: Context, userId: number, apiId: string): Promise<void> => {
	const api = (await getAvailableApiList(userId)).find((item) => item.id === apiId);
	if (!api) {
		await ctx.reply("API не найден.", backToMenuKeyboard());
		return;
	}

	const providerId = providerIdByLabel(api.provider) ?? getProviderIdByBaseUrl(api.baseUrl);
	if (providerId === "openrouter") {
		await replyOpenRouterLimits(ctx, api.apiKey, api.label);
		return;
	}

	if (providerId === "deepseek") {
		await replyDeepSeekBalance(ctx, api.apiKey, api.label);
		return;
	}

	await ctx.reply(
		[
			`API: ${api.label}`,
			`Провайдер: ${api.provider}`,
			"API добавлен и может использоваться для моделей.",
			"Баланс для OpenAI/OpenAI-compatible API недоступен через стандартный endpoint.",
		].join("\n"),
		backToMenuKeyboard(),
	);
};

const replyApiLimitsForItem = async (ctx: Context, api: ApiListItem): Promise<void> => {
	const providerId = providerIdByLabel(api.provider) ?? getProviderIdByBaseUrl(api.baseUrl);
	if (providerId === "openrouter") {
		await replyOpenRouterLimits(ctx, api.apiKey, api.label);
		return;
	}

	if (providerId === "deepseek") {
		await replyDeepSeekBalance(ctx, api.apiKey, api.label);
		return;
	}

	await ctx.reply(
		[
			`API: ${api.label}`,
			`Провайдер: ${api.provider}`,
			"API добавлен и может использоваться для моделей.",
			"Баланс для OpenAI/OpenAI-compatible API недоступен через стандартный endpoint.",
		].join("\n"),
		mainMenuKeyboard(),
	);
};

const setModelForUser = async (
	ctx: Context,
	userId: number,
	modelId: ModelId,
	userModels?: UserModelConfig[],
): Promise<void> => {
	const availableUserModels = userModels ?? (await getUserCustomModels(userId));
	const model = getModel(modelId, availableUserModels);
	await setUserModel(userId, model.id);
	await resetUserHistory(userId);
	await ctx.reply(`Модель выбрана: ${model.label}`, mainMenuKeyboard());
};

const stopActiveRequestForUser = async (
	ctx: Context,
	userId: number,
): Promise<void> => {
	const request = await requestUserActiveRequestStop(userId);
	if (!request) {
		const message = "Сейчас нет активного AI-запроса.";
		if (ctx.callbackQuery) {
			await ctx.answerCbQuery(message).catch(console.error);
		}

		await replyOrEditText(ctx, message, mainMenuKeyboard());
		return;
	}

	const localRequest = activeAiRequests.get(userId);
	if (localRequest?.id === request.id) {
		stopAiRequest(localRequest);
	}

	if (ctx.callbackQuery) {
		await ctx.answerCbQuery("Останавливаю запрос").catch(console.error);
	}

	await ctx.reply("Останавливаю текущий AI-запрос.", mainMenuKeyboard());
};

const pendingActionTitle = (kind: UserPendingActionKind): string =>
	kind === "smart_pdf" ? "smart PDF-отчёта" : "smart-ответа";

const promptForPendingQuestion = async (
	ctx: Context,
	userId: number,
	kind: UserPendingActionKind,
): Promise<void> => {
	await setUserPendingAction(userId, kind);
	await replyOrEditText(
		ctx,
		[
			`Режим ${pendingActionTitle(kind)} включён.`,
			"Отправь вопрос следующим сообщением.",
			"История диалога для этого запроса не сохранится.",
		].join("\n"),
		pendingQuestionKeyboard(),
	);
};

const promptAddApiProvider = async (ctx: Context): Promise<void> => {
	await replyOrEditText(
		ctx,
		"Выбери провайдера API на нижней клавиатуре. Base URL подставлю автоматически.",
		providerReplyKeyboard(),
	);
};

const promptAddApiKey = async (
	ctx: Context,
	userId: number,
	providerId: ProviderConfig["id"],
): Promise<void> => {
	const provider = providerConfigs[providerId];
	await setUserPendingAction(userId, "add_api_key", { provider: providerId });
	await replyOrEditText(
		ctx,
		[
			`Провайдер: ${provider.label}`,
			`Base URL: ${provider.baseUrl}`,
			"",
			"Отправь API key следующим сообщением.",
			"Сообщение с ключом я удалю, если Telegram разрешит.",
		].join("\n"),
		pendingQuestionKeyboard(),
	);
};

const promptAddModelToApi = async (
	ctx: Context,
	userId: number,
	apiCredentialId: string,
): Promise<void> => {
	const credential = (await getUserApiCredentials(userId)).find(
		(api) => api.id === apiCredentialId,
	);

	if (!credential) {
		await replyOrEditText(ctx, "API не найден.", backToSettingsKeyboard());
		return;
	}

	await setUserPendingAction(userId, "add_model_id", { apiCredentialId });
	await replyOrEditText(
		ctx,
		[
			`API: ${credential.label} (${credential.provider})`,
			"Отправь model id следующим сообщением.",
			"Например: openai/gpt-oss-20b:free, deepseek-chat или gpt-4.1-mini.",
		].join("\n"),
		pendingQuestionKeyboard(),
	);
};

const handlePendingSetupAction = async (
	ctx: Context,
	userId: number,
	kind: UserPendingActionKind,
	message: string,
	context: { provider?: string; apiCredentialId?: string; apiKey?: string; model?: string } = {},
): Promise<boolean> => {
	if (kind === "add_api_key") {
		const providerId = context.provider as ProviderConfig["id"] | undefined;
		const provider = providerId ? providerConfigs[providerId] : undefined;
		if (!provider) {
			await ctx.reply("Провайдер не найден. Начни добавление API заново.", backToSettingsKeyboard());
			return true;
		}

		await ctx.deleteMessage().catch(console.error);
		await setUserPendingAction(userId, "add_api_label", {
			provider: providerId,
			apiKey: message,
		});
		await ctx.reply(
			`Ключ принят для ${provider.label}. Теперь отправь название API, например "Мой OpenRouter".`,
			pendingQuestionKeyboard(),
		);
		return true;
	}

	if (kind === "add_api_label") {
		const providerId = context.provider as ProviderConfig["id"] | undefined;
		const provider = providerId ? providerConfigs[providerId] : undefined;
		const apiKey = context.apiKey;
		if (!provider || !apiKey) {
			await ctx.reply("Данные API не найдены. Начни добавление API заново.", backToSettingsKeyboard());
			return true;
		}

		const credential = await addUserApiCredential(userId, {
			label: truncateText(message, 80),
			provider: provider.label,
			baseUrl: provider.baseUrl,
			apiKey,
		});

		await ctx.reply(
			`API добавлен: ${credential.label}. Теперь добавим модель для этого API.`,
		);
		await promptAddModelToApi(ctx, userId, credential.id);
		return true;
	}

	if (kind === "add_model_id") {
		const apiCredentialId = context.apiCredentialId;
		if (!apiCredentialId) {
			await ctx.reply("API не найден. Начни добавление модели заново.", backToSettingsKeyboard());
			return true;
		}

		await setUserPendingAction(userId, "add_model_label", {
			apiCredentialId,
			model: message,
		});
		await ctx.reply(
			`Model id принят: ${message}. Теперь отправь название модели для меню.`,
			pendingQuestionKeyboard(),
		);
		return true;
	}

	if (kind === "add_model_label") {
		const { apiCredentialId, model } = context;
		if (!apiCredentialId || !model) {
			await ctx.reply("Данные модели не найдены. Начни добавление модели заново.", backToSettingsKeyboard());
			return true;
		}

		const credential = (await getUserApiCredentials(userId)).find(
			(api) => api.id === apiCredentialId,
		);
		if (!credential) {
			await ctx.reply("API не найден.", backToSettingsKeyboard());
			return true;
		}

		const addedModel = await addUserCustomModel(userId, {
			label: truncateText(message, 80),
			apiCredentialId,
			model,
		});
		await setUserModel(userId, addedModel.id);
		await resetUserHistory(userId);
		await ctx.reply(
			`Модель добавлена и выбрана по умолчанию: ${addedModel.label}`,
			mainMenuKeyboard(),
		);
		return true;
	}

	return false;
};

const executeSmartPdfRequest = async (
	ctx: Context,
	userId: number,
	userQuestion: string,
): Promise<void> => {
	if (!userQuestion) {
		await promptForPendingQuestion(ctx, userId, "smart_pdf");
		return;
	}

	const request = await startAiRequest(userId, "smart_pdf");
	if (!request) {
		const activeRequest =
			activeAiRequests.get(userId) ?? (await getUserActiveRequest(userId));
		if (activeRequest?.kind === "smart_pdf") {
			await replyActiveSmartPdfRequest(ctx);
			return;
		}

		await replyActiveAiRequest(ctx);
		return;
	}

	let pdfPath: string | undefined;
	let finishRequestOnExit = true;

	try {
		const models = await getSmartPdfModels(userId);
		if (
			!(await ensureSystemModelDailyQuota(
				ctx,
				userId,
				...models.answers,
				models.compare,
			))
		) {
			return;
		}

		if (getSmartPdfWorkflowEnabled()) {
			const chatId = ctx.chat?.id;
			if (typeof chatId !== "number") {
				throw new Error("Не удалось определить Telegram chat id.");
			}

			const job = await createSmartPdfWorkflowJob({
				userId,
				chatId,
				question: userQuestion,
				activeRequestId: request.id,
			});

			await ctx.reply(
				"Принял smart PDF-отчёт в обработку. Пришлю файл сюда, когда он будет готов.",
				stopKeyboard(),
			);
			await triggerSmartPdfWorkflow(job.id);
			finishRequestOnExit = false;
			return;
		}

		await ctx.reply("Готовлю smart PDF-отчёт…", stopKeyboard());

		await withTypingLoop(
			ctx,
			async () => {
				const report = await smartPdfAsk(userQuestion, {
					models,
					signal: request.controller.signal,
				});
				await throwIfAiRequestStopped(userId, request);

				const html = generateSmartPdfHtml(report);
				pdfPath = await generateSmartPdfPdf(html);
				await throwIfAiRequestStopped(userId, request);

				await ctx.sendChatAction("upload_document").catch(console.error);
				await ctx.replyWithDocument(
					{
						source: pdfPath,
						filename: path.basename(pdfPath),
					},
					mainMenuKeyboard(),
				);

				await fs.unlink(pdfPath).catch(console.error);
				pdfPath = undefined;
			},
			userId,
			request,
		);
	} catch (error) {
		if (request.controller.signal.aborted) {
			await ctx.reply(getAiRequestAbortMessage(request), mainMenuKeyboard());
			return;
		}

		console.error(error);
		await ctx.reply(
			`Не получилось сгенерировать smart PDF-отчёт. ${getSmartPdfUserMessage(error)}`,
			mainMenuKeyboard(),
		);
	} finally {
		if (pdfPath) {
			await fs.unlink(pdfPath).catch(console.error);
		}

		if (finishRequestOnExit) {
			await finishAiRequest(userId, request);
		}
	}
};

const executeSmartRequest = async (
	ctx: Context,
	userId: number,
	userQuestion: string,
): Promise<void> => {
	if (!userQuestion) {
		await promptForPendingQuestion(ctx, userId, "smart");
		return;
	}

	const request = await startAiRequest(userId, "smart");
	if (!request) {
		await replyActiveAiRequest(ctx);
		return;
	}

	try {
		const models = await getSmartAskModels(userId);
		if (
			!(await ensureSystemModelDailyQuota(
				ctx,
				userId,
				models.author,
				models.critic,
				models.editor,
			))
		) {
			return;
		}

		await ctx.reply("Запускаю smart-ответ через несколько моделей…", stopKeyboard());

		await withTypingLoop(
			ctx,
			async () => {
				const result = await combinedAsk(userQuestion, {
					models,
					signal: request.controller.signal,
				});
				await throwIfAiRequestStopped(userId, request);
				await replyLongText(ctx, result.finalAnswer, mainMenuKeyboard());
			},
			userId,
			request,
		);
	} catch (error) {
		if (request.controller.signal.aborted) {
			await ctx.reply(getAiRequestAbortMessage(request), mainMenuKeyboard());
			return;
		}

		console.error(error);
		await ctx.reply(
			`Не получилось выполнить smart-запрос. ${getSmartUserMessage(error)}`,
			mainMenuKeyboard(),
		);
	} finally {
		await finishAiRequest(userId, request);
	}
};

export const createBot = (): Telegraf => {
	const bot = new Telegraf(requireEnv("TELEGRAM_BOT_TOKEN"), {
		handlerTimeout: getTelegramHandlerTimeoutMs(),
	});
	bot.telegram.webhookReply = false;

	bot.use(async (ctx, next) => {
		const userId = getUserId(ctx);
		const messageText = getMessageText(ctx);
		const callbackData = getCallbackData(ctx);
		const activeRequest = userId
			? activeAiRequests.get(userId) ?? (await getUserActiveRequest(userId))
			: undefined;

		if (
			!activeRequest ||
			isInterruptCommand(messageText) ||
			isInterruptAction(callbackData)
		) {
			await next();
			return;
		}

		if (isSmartPdfCommand(messageText) && activeRequest.kind === "smart_pdf") {
			await replyActiveSmartPdfRequest(ctx);
			return;
		}

		await replyActiveAiRequest(ctx);
	});

	bot.start(async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showMainMenu(ctx, userId);
	});

	bot.action("cmd:menu", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showMainMenu(ctx, userId);
	});

	bot.hears(replyMenuLabels.chat, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showChatSection(ctx, userId);
	});

	bot.hears(replyMenuLabels.limits, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showLimitsSection(ctx, userId);
	});

	bot.hears(replyMenuLabels.settings, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showSettingsSection(ctx, userId);
	});

	bot.hears(replyMenuLabels.back, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showMainMenu(ctx, userId);
	});

	bot.hears(replyMenuLabels.smart, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await promptForPendingQuestion(ctx, userId, "smart");
	});

	bot.hears(replyMenuLabels.smartPdf, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await promptForPendingQuestion(ctx, userId, "smart_pdf");
	});

	bot.hears(replyMenuLabels.reset, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await resetUserHistory(userId);
		await ctx.reply("История диалога очищена.", chatSectionKeyboard());
	});

	bot.hears(replyMenuLabels.stop, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await stopActiveRequestForUser(ctx, userId);
	});

	bot.hears(replyMenuLabels.selectModel, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const { currentModel, userModels } = await getUserModelSelection(userId);
		await ctx.reply(
			`Текущая модель: ${currentModel.label}\nВыбери модель на нижней клавиатуре:`,
			userModelsReplyKeyboard(listModels(undefined, userModels)),
		);
	});

	bot.hears(replyMenuLabels.myModels, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const { userModels } = await getUserModelSelection(userId);
		await ctx.reply(userModelsText(userModels), userModelsReplyKeyboard(userModels));
	});

	bot.hears(replyMenuLabels.smartModels, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showSmartModelsSection(ctx, userId);
	});

	bot.hears(replyMenuLabels.myApis, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const credentials = await getUserApiCredentials(userId);
		await ctx.reply(
			credentials.length
				? "Выбери API на нижней клавиатуре."
				: "Пользовательские API пока не добавлены.",
			userApisReplyKeyboard(credentials),
		);
	});

	bot.hears(replyMenuLabels.addApi, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await promptAddApiProvider(ctx);
	});

	bot.hears(["OpenRouter", "DeepSeek", "OpenAI"], async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		const provider = Object.values(providerConfigs).find(
			(config) => config.label === ctx.message.text,
		);
		if (!provider) return;

		await promptAddApiKey(ctx, userId, provider.id);
	});

	bot.action("cmd:settings", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showSettingsSection(ctx, userId);
	});

	bot.action("cmd:model", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const { currentModel, currentModelId, userModels } =
			await getUserModelSelection(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			`Текущая модель: ${currentModel.label}\nВыбери модель:`,
			modelKeyboard(currentModelId, userModels),
		);
	});

	bot.action("cmd:my_models", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const { currentModelId, userModels } = await getUserModelSelection(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			userModelsText(userModels),
			userModelsKeyboard(userModels, currentModelId),
		);
	});

	bot.action("cmd:smart_models", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showSmartModelsSection(ctx, userId);
	});

	bot.action(/^smartrole:(a|c|e|p1|p2|p3|pc|author|critic|editor|pdf1|pdf2|pdf3|pdfCompare|pdf_compare)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const role = smartModelRoleByCallbackCode[ctx.match[1]];
		const { settings, userModels } = await resolveSmartModelSettings(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			`Выбери модель для роли: ${smartModelRoleLabels[role]}`,
			smartModelRoleKeyboard(role, settings[role], userModels),
		);
	});

	bot.action(/^smartmodel:(a|c|e|p1|p2|p3|pc|author|critic|editor|pdf1|pdf2|pdf3|pdfCompare|pdf_compare):(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const role = smartModelRoleByCallbackCode[ctx.match[1]];
		const userModels = await getResolvedUserModels(userId);
		const modelId = resolveModelId(ctx.match[2], userModels);
		if (!modelId) {
			await ctx.answerCbQuery("Модель не найдена").catch(console.error);
			return;
		}

		const model = getModel(modelId, userModels);
		await setUserSmartModelRole(userId, role, model.id);
		await ctx.answerCbQuery("Smart модель обновлена").catch(console.error);
		await showSmartModelsSection(ctx, userId);
	});

	bot.action("cmd:my_apis", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const credentials = await getUserApiCredentials(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			credentials.length
				? [
						"Мои API:",
						...credentials.map(
							(credential) =>
								`${credential.label} — ${credential.provider} (${credential.baseUrl})`,
						),
					].join("\n")
				: "Пользовательские API пока не добавлены.",
			userApisKeyboard(credentials),
		);
	});

	bot.action("cmd:add_api", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await promptAddApiProvider(ctx);
	});

	bot.action(/^addapi:(openrouter|deepseek|openai)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await ctx.answerCbQuery().catch(console.error);
		await promptAddApiKey(ctx, userId, ctx.match[1] as ProviderConfig["id"]);
	});

	bot.action(/^addmodel:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await ctx.answerCbQuery().catch(console.error);
		await promptAddModelToApi(ctx, userId, ctx.match[1]);
	});

	bot.action(/^api:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const apiId = ctx.match[1];
		const [credential, models] = await Promise.all([
			getUserApiCredentials(userId).then((credentials) =>
				credentials.find((item) => item.id === apiId),
			),
			getUserCustomModels(userId).then((items) =>
				items.filter((model) => model.apiCredentialId === apiId),
			),
		]);

		if (!credential) {
			await ctx.answerCbQuery("API не найден").catch(console.error);
			return;
		}

		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			[
				`API: ${credential.label}`,
				`Провайдер: ${credential.provider}`,
				`Base URL: ${credential.baseUrl}`,
				"",
				models.length
					? `Модели:\n${models.map((model) => `- ${model.label} (${model.model})`).join("\n")}`
					: "Модели для этого API пока не добавлены.",
			].join("\n"),
			Markup.inlineKeyboard([
				[Markup.button.callback("Добавить модель", `addmodel:${credential.id}`)],
				[Markup.button.callback("Удалить API", `delapi:${credential.id}`)],
				[Markup.button.callback("Назад к API", "cmd:my_apis")],
			]),
		);
	});

	bot.action(/^delapi:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const apiId = ctx.match[1];
		const selectedModelId = await getUserModel(userId);
		const modelsForApi = (await getUserCustomModels(userId)).filter(
			(model) => model.apiCredentialId === apiId,
		);
		const removed = await removeUserApiCredential(userId, apiId);
		if (!removed) {
			await ctx.answerCbQuery("API не найден").catch(console.error);
			return;
		}

		if (modelsForApi.some((model) => model.id === selectedModelId)) {
			await setUserModel(userId, getModel(undefined).id);
			await resetUserHistory(userId);
		}

		await ctx.answerCbQuery("API удалён").catch(console.error);
		const credentials = await getUserApiCredentials(userId);
		await replyOrEditText(ctx, "API удалён.", userApisKeyboard(credentials));
	});

	bot.action(/^limitapi:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery("Запрашиваю данные").catch(console.error);
		await withTypingLoop(ctx, () => replyApiLimits(ctx, userId, ctx.match[1]));
	});

	bot.action("cmd:add_model_help", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(ctx, addModelHelpText(), backToMenuKeyboard());
	});

	bot.action("cmd:smart", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await ctx.answerCbQuery().catch(console.error);
		await promptForPendingQuestion(ctx, userId, "smart");
	});

	bot.action("cmd:smart_pdf", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await ctx.answerCbQuery().catch(console.error);
		await promptForPendingQuestion(ctx, userId, "smart_pdf");
	});

	bot.action("cmd:cancel_pending", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery("Режим ввода отменён").catch(console.error);
		await showMainMenu(ctx, userId);
	});

	bot.action("cmd:balance", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showLimitsSection(ctx, userId);
	});

	bot.action("cmd:limits", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showLimitsSection(ctx, userId);
	});

	bot.action("cmd:reset", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await replyOrEditText(
			ctx,
			"Очистить историю диалога для текущей модели?",
			resetConfirmKeyboard(),
		);
	});

	bot.action("cmd:reset_confirm", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await resetUserHistory(userId);
		await ctx.answerCbQuery("История очищена").catch(console.error);
		await replyOrEditText(ctx, "История диалога очищена.", mainMenuKeyboard());
	});

	bot.action("cmd:reset_cancel", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await ctx.answerCbQuery("Отменено").catch(console.error);
		await showMainMenu(ctx, userId);
	});

	bot.action("cmd:stop", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await stopActiveRequestForUser(ctx, userId);
	});

	bot.command("stop", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await stopActiveRequestForUser(ctx, userId);
	});

	bot.command("model", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const modelId = ctx.message.text.split(/\s+/)[1];
		const userModels = await getResolvedUserModels(userId);

		if (modelId) {
			const resolvedModelId = resolveModelId(modelId, userModels);
			if (!resolvedModelId) {
				await ctx.reply(
					`Неизвестная модель. Доступные модели:\n${modelListText(userModels)}`,
					modelKeyboard((await getUserModelSelection(userId)).currentModelId, userModels),
				);
				return;
			}

			await setModelForUser(ctx, userId, resolvedModelId, userModels);
			return;
		}

		const { currentModel, currentModelId } = await getUserModelSelection(userId);
		await ctx.reply(
			`Текущая модель: ${currentModel.label}\nВыбери модель:`,
			modelKeyboard(currentModelId, userModels),
		);
	});

	bot.action(/^model:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const userModels = await getResolvedUserModels(userId);
		const modelId = resolveModelId(ctx.match[1], userModels);
		if (!modelId) {
			await ctx.answerCbQuery("Неизвестная модель");
			return;
		}

		const model = getModel(modelId, userModels);
		await setUserModel(userId, model.id);
		await resetUserHistory(userId);
		await ctx.answerCbQuery("Модель выбрана");
		await replyOrEditText(
			ctx,
			`Модель выбрана: ${model.label}`,
			mainMenuKeyboard(),
		);
	});

	bot.command(["models", "my_models"], async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const { currentModelId, userModels } = await getUserModelSelection(userId);
		await ctx.reply(
			userModelsText(userModels),
			userModelsKeyboard(userModels, currentModelId),
		);
	});

	bot.command("add_model", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const modelInput = parseAddModelInput(ctx.message.text);
		if (!modelInput) {
			await ctx.reply(addModelHelpText(), backToMenuKeyboard());
			return;
		}

		const model = await addUserCustomModel(userId, modelInput);
		await setUserModel(userId, model.id);
		await resetUserHistory(userId);
		await ctx.deleteMessage().catch(console.error);
		await ctx.reply(
			`Модель добавлена и выбрана: ${model.label}`,
			mainMenuKeyboard(),
		);
	});

	bot.command(["remove_model", "del_model"], async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const modelId = ctx.message.text
			.replace(/^\/(?:remove_model|del_model)(@\w+)?\s*/i, "")
			.trim()
			.split(/\s+/)[0];

		if (!modelId) {
			const { currentModelId, userModels } = await getUserModelSelection(userId);
			await ctx.reply(
				userModelsText(userModels),
				userModelsKeyboard(userModels, currentModelId),
			);
			return;
		}

		const selectedModelId = await getUserModel(userId);
		const removed = await removeUserCustomModel(userId, modelId);
		if (!removed) {
			await ctx.reply("Модель не найдена.", backToMenuKeyboard());
			return;
		}

		if (selectedModelId === modelId) {
			await setUserModel(userId, getModel(undefined).id);
			await resetUserHistory(userId);
		}

		const { currentModelId, userModels } = await getUserModelSelection(userId);
		await ctx.reply(
			"Модель удалена.",
			userModelsKeyboard(userModels, currentModelId),
		);
	});

	bot.action(/^delm:(.+)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const modelId = ctx.match[1];
		const selectedModelId = await getUserModel(userId);
		const removed = await removeUserCustomModel(userId, modelId);
		if (!removed) {
			await ctx.answerCbQuery("Модель не найдена").catch(console.error);
			return;
		}

		if (selectedModelId === modelId) {
			await setUserModel(userId, getModel(undefined).id);
			await resetUserHistory(userId);
		}

		const { currentModelId, userModels } = await getUserModelSelection(userId);
		await ctx.answerCbQuery("Модель удалена").catch(console.error);
		await replyOrEditText(
			ctx,
			userModelsText(userModels),
			userModelsKeyboard(userModels, currentModelId),
		);
	});

	bot.command("smart_pdf", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const userQuestion = ctx.message.text
			.replace(/^\/smart_pdf(@\w+)?\s*/i, "")
			.trim();

		await executeSmartPdfRequest(ctx, userId, userQuestion);
	});

	bot.command("smart", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		const userQuestion = ctx.message.text
			.replace(/^\/smart(@\w+)?\s*/i, "")
			.trim();

		await executeSmartRequest(ctx, userId, userQuestion);
	});

	bot.command("reset", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await resetUserHistory(userId);
		await ctx.reply("История диалога очищена.", mainMenuKeyboard());
	});

	bot.command("balance", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showLimitsSection(ctx, userId);
	});

	bot.action(/^balance:(openrouter|deepseek)$/, async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await ctx.answerCbQuery().catch(console.error);
		await showLimitsSection(ctx, userId);
	});

	bot.command(["limits", "limit"], async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		await clearUserPendingAction(userId);
		await showLimitsSection(ctx, userId);
	});

	bot.on("text", async (ctx) => {
		const userId = await requireAllowedUser(ctx);
		if (!userId) return;

		const message = ctx.message.text.trim();
		if (!message) return;

		const pendingAction = await getUserPendingAction(userId);
		if (pendingAction) {
			await clearUserPendingAction(userId);

			if (
				await handlePendingSetupAction(
					ctx,
					userId,
					pendingAction.kind,
					message,
					pendingAction.context,
				)
			) {
				return;
			}

			if (pendingAction.kind === "smart_pdf") {
				await executeSmartPdfRequest(ctx, userId, message);
				return;
			}

			await executeSmartRequest(ctx, userId, message);
			return;
		}

		const selectedApiForLimits = await findApiByReplyLabel(userId, message);
		if (selectedApiForLimits) {
			await withTypingLoop(ctx, () => replyApiLimitsForItem(ctx, selectedApiForLimits));
			return;
		}

		const selectedUserApi = await findUserApiByReplyLabel(userId, message);
		if (selectedUserApi) {
			const models = (await getUserCustomModels(userId)).filter(
				(model) => model.apiCredentialId === selectedUserApi.id,
			);
			await ctx.reply(
				[
					`API: ${selectedUserApi.label}`,
					`Провайдер: ${selectedUserApi.provider}`,
					`Base URL: ${selectedUserApi.baseUrl}`,
					"",
					models.length
						? `Модели:\n${models.map((model) => `- ${model.label} (${model.model})`).join("\n")}`
						: "Модели для этого API пока не добавлены.",
					"",
					"Чтобы добавить модель к этому API, нажми кнопку ниже.",
				].join("\n"),
				Markup.keyboard([
					[`➕ Модель: ${truncateText(selectedUserApi.label, 34)}`],
					[replyMenuLabels.myApis, replyMenuLabels.settings],
					[replyMenuLabels.back],
				]).resize(),
			);
			return;
		}

		if (message.startsWith("➕ Модель: ")) {
			const apiLabel = message.replace(/^➕ Модель:\s*/, "").trim();
			const credential = (await getUserApiCredentials(userId)).find(
				(api) => truncateText(api.label, 34) === apiLabel || api.label === apiLabel,
			);

			if (credential) {
				await promptAddModelToApi(ctx, userId, credential.id);
				return;
			}
		}

		const selectedModel = await findModelByReplyLabel(userId, message);
		if (selectedModel) {
			await setUserModel(userId, selectedModel.id);
			await resetUserHistory(userId);
			await ctx.reply(
				`Модель выбрана: ${selectedModel.label}`,
				settingsKeyboard(),
			);
			return;
		}

		const request = await startAiRequest(userId);
		if (!request) {
			await replyActiveAiRequest(ctx);
			return;
		}

		try {
			const [modelId, history] = await Promise.all([
				getUserModel(userId),
				getUserHistory(userId),
			]);
			const userModels = await getResolvedUserModels(userId);
			const model = getModel(modelId, userModels);
			if (!(await ensureSystemModelDailyQuota(ctx, userId, model))) {
				return;
			}

			await withTypingLoop(
				ctx,
				async () => {
					const result = await askModel(
						model.id,
						message,
						history,
						{
							signal: request.controller.signal,
						},
						userModels,
					);
					await throwIfAiRequestStopped(userId, request);
					const usageText = result.usage
						? `\n\nТокены: ${formatTokenUsage(result.usage)}`
						: "";

					await replyLongText(ctx, `${result.answer}${usageText}`, mainMenuKeyboard());
					await throwIfAiRequestStopped(userId, request);
					await appendUserHistory(userId, [
						{ role: "user", content: message },
						{ role: "assistant", content: result.answer },
					]);
				},
				userId,
				request,
			);
		} catch (error) {
			if (request.controller.signal.aborted) {
				await ctx.reply(getAiRequestAbortMessage(request));
				return;
			}

			console.error(error);
			await ctx.reply("Не получилось получить ответ от AI. Попробуй позже.");
		} finally {
			await finishAiRequest(userId, request);
		}
	});

	bot.catch((error) => {
		console.error(error);
	});

	return bot;
};
