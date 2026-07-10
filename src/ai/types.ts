export type ChatRole = "system" | "user" | "assistant";

export type ChatMessage = {
	role: ChatRole;
	content: string;
};

export type ChatHistoryMessage = {
	role: "user" | "assistant";
	content: string;
};

export type TokenUsage = {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	prompt_cache_hit_tokens?: number;
	prompt_cache_miss_tokens?: number;
	prompt_tokens_details?: {
		cached_tokens?: number;
		cache_write_tokens?: number;
		audio_tokens?: number;
	};
	completion_tokens_details?: {
		reasoning_tokens?: number;
	};
};

export type AIResult = {
	answer: string;
	usage?: TokenUsage;
};

export type AIRequestOptions = {
	signal?: AbortSignal;
};

export type AIFunction = (
	message: string,
	history?: ChatHistoryMessage[],
	options?: AIRequestOptions,
) => Promise<AIResult>;

export type ChatCompletionOptions = {
	maxTokens: number;
	signal?: AbortSignal;
	temperature: number;
};

export type ChatCompletionFunction = (
	messages: ChatMessage[],
	options: ChatCompletionOptions,
) => Promise<string>;

export type ChatCompletionLike = {
	choices: Array<{
		message: {
			content: string | null;
		};
	}>;
	usage?: TokenUsage;
};

export type ModelTier = "free" | "paid" | "custom";

export type ModelProvider = string;

export type BuiltInModelId = "openai/gpt-oss-20b:free";

export type ModelId = string;

export type UserApiCredential = {
	id: string;
	label: string;
	provider: ModelProvider;
	baseUrl: string;
	apiKey: string;
	createdAt: string;
};

export type UserModelConfig = {
	id: ModelId;
	label: string;
	apiCredentialId?: string;
	provider?: ModelProvider;
	baseUrl?: string;
	apiKey?: string;
	model: string;
	createdAt: string;
};

export type ResolvedUserModelConfig = UserModelConfig & {
	provider: ModelProvider;
	baseUrl: string;
	apiKey: string;
};

export type ModelConfig = {
	id: ModelId;
	label: string;
	description: string;
	tier: ModelTier;
	provider: ModelProvider;
	ask: AIFunction;
	complete: ChatCompletionFunction;
};
