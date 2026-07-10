import {
	askOpenAICompatibleModel,
	openAICompatibleChatCompletion,
} from "./openAICompatible.js";
import { askOpenRouterModel, openRouterChatCompletion } from "./openRouter.js";
import type {
	AIResult,
	AIRequestOptions,
	BuiltInModelId,
	ChatHistoryMessage,
	ModelConfig,
	ModelId,
	ModelTier,
	ResolvedUserModelConfig,
	UserModelConfig,
} from "./types.js";

export const defaultModelId: BuiltInModelId = "openai/gpt-oss-20b:free";

const askOpenRouter =
	(model: string) =>
	(
		message: string,
		history: ChatHistoryMessage[] = [],
		options: AIRequestOptions = {},
	): Promise<AIResult> =>
		askOpenRouterModel(model, message, history, options);

const completeOpenRouter =
	(model: string) =>
	(
		messages: Parameters<typeof openRouterChatCompletion>[1],
		options: Parameters<ModelConfig["complete"]>[1],
	): Promise<string> =>
		openRouterChatCompletion(
			model,
			messages,
			options.temperature,
			options.maxTokens,
			options.signal,
		);

export const models: Record<BuiltInModelId, ModelConfig> = {
	"openai/gpt-oss-20b:free": {
		id: "openai/gpt-oss-20b:free",
		label: "OpenAI GPT OSS 20B",
		description: "openai/gpt-oss-20b:free через OpenRouter",
		tier: "free",
		provider: "OpenRouter",
		ask: askOpenRouter("openai/gpt-oss-20b:free"),
		complete: completeOpenRouter("openai/gpt-oss-20b:free"),
	},
};

const modelAliases: Partial<Record<string, BuiltInModelId>> = {
	"openrouter:gpt-oss-20b-free": "openai/gpt-oss-20b:free",
};

const isResolvedUserModelConfig = (
	config: UserModelConfig,
): config is ResolvedUserModelConfig =>
	Boolean(config.provider && config.baseUrl && config.apiKey);

const createUserModelConfig = (config: ResolvedUserModelConfig): ModelConfig => ({
	id: config.id,
	label: config.label,
	description: `${config.model} через ${config.provider}`,
	tier: "custom",
	provider: config.provider,
	ask: (
		message: string,
		history: ChatHistoryMessage[] = [],
		options: AIRequestOptions = {},
	): Promise<AIResult> =>
		askOpenAICompatibleModel(config, message, history, options),
	complete: (messages, options): Promise<string> =>
		openAICompatibleChatCompletion(
			config,
			messages,
			options.temperature,
			options.maxTokens,
			options.signal,
		),
});

const findUserModel = (
	modelId: string,
	userModels: UserModelConfig[] = [],
): UserModelConfig | undefined => {
	const normalizedModelId = modelId.trim();
	const lowerModelId = normalizedModelId.toLowerCase();

	return userModels.find(
		(model) =>
			model.id === normalizedModelId ||
			model.model === normalizedModelId ||
			model.label.toLowerCase() === lowerModelId,
	);
};

export const resolveModelId = (
	modelId: string | null | undefined,
	userModels: UserModelConfig[] = [],
): ModelId | undefined => {
	if (!modelId) {
		return undefined;
	}

	const normalizedModelId = modelId.trim();

	if (normalizedModelId in models) {
		return normalizedModelId;
	}

	const userModel = findUserModel(normalizedModelId, userModels);
	return userModel?.id ?? modelAliases[normalizedModelId];
};

export const getModel = (
	modelId: string | undefined,
	userModels: UserModelConfig[] = [],
): ModelConfig => {
	const resolvedModelId = resolveModelId(modelId, userModels) ?? defaultModelId;
	const userModel = findUserModel(resolvedModelId, userModels);

	if (userModel && isResolvedUserModelConfig(userModel)) {
		return createUserModelConfig(userModel);
	}

	return models[resolvedModelId as BuiltInModelId] ?? models[defaultModelId];
};

export const isModelId = (value: string): value is ModelId => value in models;

export const isKnownModelId = (
	value: string,
	userModels: UserModelConfig[] = [],
): boolean => Boolean(resolveModelId(value, userModels));

export const listModels = (
	tier?: ModelTier,
	userModels: UserModelConfig[] = [],
): ModelConfig[] =>
	[
		...Object.values(models),
		...userModels.filter(isResolvedUserModelConfig).map(createUserModelConfig),
	].filter((model) => !tier || model.tier === tier);

export const askModel = async (
	modelId: string | undefined,
	message: string,
	history: ChatHistoryMessage[] = [],
	options: AIRequestOptions = {},
	userModels: UserModelConfig[] = [],
): Promise<AIResult & { model: ModelConfig }> => {
	const model = getModel(modelId, userModels);
	const result = await model.ask(message, history, options);

	return {
		...result,
		model,
	};
};
