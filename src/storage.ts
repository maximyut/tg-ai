import { randomUUID } from "node:crypto";
import { Redis } from "@upstash/redis";
import {
	defaultModelId,
	resolveModelId,
	type SmartPdfAnswer,
	type SmartPdfComparison,
	type ChatHistoryMessage,
	type ModelId,
	type UserApiCredential,
	type UserModelConfig,
} from "./ai/index.js";
import { requireEnv } from "./functions.js";

const historyLimit = 6;
const userApiCredentialLimit = 20;
const userCustomModelLimit = 20;
const defaultSystemModelDailyRequestLimit = 10;

const createRedis = (): Redis => {
	const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
	const token =
		process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;

	if (!url || !token) {
		throw new Error(
			"UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN or KV_REST_API_URL/KV_REST_API_TOKEN are required",
		);
	}

	return new Redis({ url, token });
};

const redis = createRedis();
const activeRequestTtlSeconds = 15 * 60;
const pendingActionTtlSeconds = 10 * 60;
const smartPdfWorkflowJobTtlSeconds = 24 * 60 * 60;

export type SystemModelDailyUsage = {
	allowed: boolean;
	limit: number;
	used: number;
	remaining: number;
	resetAt: string;
};

export type UserActiveRequestKind = "ai" | "smart" | "smart_pdf";
export type UserPendingActionKind =
	| "smart"
	| "smart_pdf"
	| "add_api_key"
	| "add_api_label"
	| "add_model_id"
	| "add_model_label";

export type UserSmartModelRole =
	| "author"
	| "critic"
	| "editor"
	| "pdf1"
	| "pdf2"
	| "pdf3"
	| "pdfCompare";

export type UserSmartModelSettings = Partial<Record<UserSmartModelRole, ModelId>>;

export type UserPendingActionContext = {
	provider?: string;
	apiCredentialId?: string;
	apiKey?: string;
	model?: string;
};

export type UserActiveRequest = {
	id: string;
	cancelRequested: boolean;
	kind?: UserActiveRequestKind;
};

export type SmartPdfWorkflowStage =
	| "answers"
	| "compare"
	| "review"
	| "final"
	| "pdf"
	| "completed"
	| "failed"
	| "cancelled";

export type SmartPdfWorkflowJob = {
	id: string;
	userId: number;
	chatId: number;
	question: string;
	activeRequestId: string;
	stage: SmartPdfWorkflowStage;
	answers?: SmartPdfAnswer[];
	comparison?: SmartPdfComparison;
	error?: string;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
};

export type UserPendingAction = {
	kind: UserPendingActionKind;
	context?: UserPendingActionContext;
};

const modelKey = (userId: number): string => `user:${userId}:model`;
const apiCredentialsKey = (userId: number): string =>
	`user:${userId}:api_credentials`;
const customModelsKey = (userId: number): string => `user:${userId}:custom_models`;
const historyKey = (userId: number): string => `user:${userId}:history`;
const activeRequestKey = (userId: number): string => `user:${userId}:active_request`;
const pendingActionKey = (userId: number): string => `user:${userId}:pending_action`;
const smartModelSettingsKey = (userId: number): string =>
	`user:${userId}:smart_model_settings`;
const systemModelDailyUsageKey = (userId: number, day: string): string =>
	`user:${userId}:system_model_usage:${day}`;
const smartPdfWorkflowJobKey = (jobId: string): string =>
	`smart_pdf_workflow:${jobId}`;

const smartModelRoles = new Set<UserSmartModelRole>([
	"author",
	"critic",
	"editor",
	"pdf1",
	"pdf2",
	"pdf3",
	"pdfCompare",
]);

export const getAllowedUserIds = (): Set<number> => {
	const rawIds = requireEnv("TELEGRAM_ALLOWED_USER_IDS")
		.split(",")
		.map((id) => Number(id.trim()))
		.filter((id) => Number.isInteger(id));

	return new Set(rawIds);
};

export const isAllowedUser = (userId: number): boolean =>
	getAllowedUserIds().has(userId);

const getPositiveNumberEnvValue = (name: string, fallback: number): number => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0
		? Math.floor(value)
		: fallback;
};

export const getSystemModelDailyRequestLimit = (): number =>
	getPositiveNumberEnvValue(
		"SYSTEM_MODEL_DAILY_REQUEST_LIMIT",
		defaultSystemModelDailyRequestLimit,
	);

const getUtcDayWindow = (): { day: string; resetAt: Date; ttlSeconds: number } => {
	const now = new Date();
	const day = now.toISOString().slice(0, 10);
	const resetAt = new Date(
		Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate() + 1,
			0,
			0,
			0,
			0,
		),
	);
	const ttlSeconds = Math.max(
		1,
		Math.ceil((resetAt.getTime() - now.getTime()) / 1000),
	);

	return { day, resetAt, ttlSeconds };
};

export const consumeSystemModelDailyRequest = async (
	userId: number,
): Promise<SystemModelDailyUsage> => {
	const limit = getSystemModelDailyRequestLimit();
	const { day, resetAt, ttlSeconds } = getUtcDayWindow();
	const key = systemModelDailyUsageKey(userId, day);
	const used = await redis.incr(key);

	if (used === 1) {
		await redis.expire(key, ttlSeconds);
	}

	return {
		allowed: used <= limit,
		limit,
		used,
		remaining: Math.max(0, limit - used),
		resetAt: resetAt.toISOString(),
	};
};

export const getUserModel = async (userId: number): Promise<ModelId> => {
	const modelId = await redis.get<string>(modelKey(userId));
	return resolveModelId(modelId) ?? modelId?.trim() ?? defaultModelId;
};

export const setUserModel = async (
	userId: number,
	modelId: ModelId,
): Promise<void> => {
	await redis.set(modelKey(userId), modelId);
};

const normalizeSmartModelSettings = (
	value: unknown,
): UserSmartModelSettings => {
	if (!isRecord(value)) {
		return {};
	}

	return Object.fromEntries(
		Object.entries(value)
			.filter(
				(entry): entry is [UserSmartModelRole, string] =>
					smartModelRoles.has(entry[0] as UserSmartModelRole) &&
					typeof entry[1] === "string" &&
					entry[1].trim().length > 0,
			)
			.map(([role, modelId]) => [role, modelId.trim()]),
	);
};

export const getUserSmartModelSettings = async (
	userId: number,
): Promise<UserSmartModelSettings> => {
	const settings = await redis.get<unknown>(smartModelSettingsKey(userId));
	return normalizeSmartModelSettings(settings);
};

export const setUserSmartModelRole = async (
	userId: number,
	role: UserSmartModelRole,
	modelId: ModelId,
): Promise<void> => {
	const currentSettings = await getUserSmartModelSettings(userId);
	await redis.set(smartModelSettingsKey(userId), {
		...currentSettings,
		[role]: modelId,
	});
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

const normalizeUserModelConfig = (
	value: unknown,
): UserModelConfig | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}

	const id = normalizeString(value.id);
	const label = normalizeString(value.label);
	const apiCredentialId = normalizeString(value.apiCredentialId);
	const provider = normalizeString(value.provider);
	const baseUrl = normalizeString(value.baseUrl);
	const apiKey = normalizeString(value.apiKey);
	const model = normalizeString(value.model);
	const createdAt = normalizeString(value.createdAt);

	if (!id || !label || !model || !createdAt) {
		return undefined;
	}

	if (!apiCredentialId && (!provider || !baseUrl || !apiKey)) {
		return undefined;
	}

	return {
		id,
		label,
		...(apiCredentialId ? { apiCredentialId } : {}),
		...(provider ? { provider } : {}),
		...(baseUrl ? { baseUrl } : {}),
		...(apiKey ? { apiKey } : {}),
		model,
		createdAt,
	};
};

const normalizeUserApiCredential = (
	value: unknown,
): UserApiCredential | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}

	const id = normalizeString(value.id);
	const label = normalizeString(value.label);
	const provider = normalizeString(value.provider);
	const baseUrl = normalizeString(value.baseUrl);
	const apiKey = normalizeString(value.apiKey);
	const createdAt = normalizeString(value.createdAt);

	if (!id || !label || !provider || !baseUrl || !apiKey || !createdAt) {
		return undefined;
	}

	return {
		id,
		label,
		provider,
		baseUrl,
		apiKey,
		createdAt,
	};
};

export const getUserApiCredentials = async (
	userId: number,
): Promise<UserApiCredential[]> => {
	const credentials = await redis.get<unknown[]>(apiCredentialsKey(userId));

	if (!Array.isArray(credentials)) {
		return [];
	}

	return credentials
		.map(normalizeUserApiCredential)
		.filter((credential): credential is UserApiCredential => Boolean(credential));
};

export const addUserApiCredential = async (
	userId: number,
	credential: Omit<UserApiCredential, "id" | "createdAt">,
): Promise<UserApiCredential> => {
	const currentCredentials = await getUserApiCredentials(userId);
	const nextCredential: UserApiCredential = {
		...credential,
		id: `api:${randomUUID()}`,
		createdAt: new Date().toISOString(),
	};
	const nextCredentials = [...currentCredentials, nextCredential].slice(
		-userApiCredentialLimit,
	);

	await redis.set(apiCredentialsKey(userId), nextCredentials);
	return nextCredential;
};

export const removeUserApiCredential = async (
	userId: number,
	apiCredentialId: string,
): Promise<boolean> => {
	const [currentCredentials, currentModels] = await Promise.all([
		getUserApiCredentials(userId),
		getUserCustomModels(userId),
	]);
	const nextCredentials = currentCredentials.filter(
		(credential) => credential.id !== apiCredentialId,
	);

	if (nextCredentials.length === currentCredentials.length) {
		return false;
	}

	const nextModels = currentModels.filter(
		(model) => model.apiCredentialId !== apiCredentialId,
	);

	await Promise.all([
		redis.set(apiCredentialsKey(userId), nextCredentials),
		redis.set(customModelsKey(userId), nextModels),
	]);
	return true;
};

export const getUserCustomModels = async (
	userId: number,
): Promise<UserModelConfig[]> => {
	const models = await redis.get<unknown[]>(customModelsKey(userId));

	if (!Array.isArray(models)) {
		return [];
	}

	return models
		.map(normalizeUserModelConfig)
		.filter((model): model is UserModelConfig => Boolean(model));
};

export const addUserCustomModel = async (
	userId: number,
	model: Omit<UserModelConfig, "id" | "createdAt">,
): Promise<UserModelConfig> => {
	const currentModels = await getUserCustomModels(userId);
	const nextModel: UserModelConfig = {
		...model,
		id: `custom:${randomUUID()}`,
		createdAt: new Date().toISOString(),
	};
	const nextModels = [...currentModels, nextModel].slice(-userCustomModelLimit);

	await redis.set(customModelsKey(userId), nextModels);
	return nextModel;
};

export const resolveUserModelCredential = async (
	userId: number,
	model: UserModelConfig,
): Promise<(UserModelConfig & { provider: string; baseUrl: string; apiKey: string }) | undefined> => {
	if (model.provider && model.baseUrl && model.apiKey) {
		return {
			...model,
			provider: model.provider,
			baseUrl: model.baseUrl,
			apiKey: model.apiKey,
		};
	}

	if (!model.apiCredentialId) {
		return undefined;
	}

	const credential = (await getUserApiCredentials(userId)).find(
		(apiCredential) => apiCredential.id === model.apiCredentialId,
	);

	if (!credential) {
		return undefined;
	}

	return {
		...model,
		provider: credential.provider,
		baseUrl: credential.baseUrl,
		apiKey: credential.apiKey,
	};
};

export const removeUserCustomModel = async (
	userId: number,
	modelId: string,
): Promise<boolean> => {
	const currentModels = await getUserCustomModels(userId);
	const nextModels = currentModels.filter((model) => model.id !== modelId);

	if (nextModels.length === currentModels.length) {
		return false;
	}

	await redis.set(customModelsKey(userId), nextModels);
	return true;
};

export const getUserHistory = async (
	userId: number,
): Promise<ChatHistoryMessage[]> => {
	const history = await redis.get<ChatHistoryMessage[]>(historyKey(userId));
	return Array.isArray(history) ? history : [];
};

export const appendUserHistory = async (
	userId: number,
	messages: ChatHistoryMessage[],
): Promise<void> => {
	const currentHistory = await getUserHistory(userId);
	const nextHistory = [...currentHistory, ...messages].slice(-historyLimit);
	await redis.set(historyKey(userId), nextHistory);
};

export const resetUserHistory = async (userId: number): Promise<void> => {
	await redis.del(historyKey(userId));
};

export const getUserActiveRequest = async (
	userId: number,
): Promise<UserActiveRequest | null> => {
	const request = await redis.get<UserActiveRequest>(activeRequestKey(userId));

	if (!request || typeof request.id !== "string") {
		return null;
	}

	return {
		id: request.id,
		cancelRequested: Boolean(request.cancelRequested),
		kind:
			request.kind === "smart" || request.kind === "smart_pdf"
				? request.kind
				: "ai",
	};
};

export const tryStartUserActiveRequest = async (
	userId: number,
	requestId: string,
	kind: UserActiveRequestKind = "ai",
): Promise<boolean> => {
	const result = await redis.set<UserActiveRequest>(
		activeRequestKey(userId),
		{
			id: requestId,
			cancelRequested: false,
			kind,
		},
		{
			nx: true,
			ex: activeRequestTtlSeconds,
		},
	);

	return result === "OK";
};

export const requestUserActiveRequestStop = async (
	userId: number,
): Promise<UserActiveRequest | null> => {
	const request = await getUserActiveRequest(userId);
	if (!request) {
		return null;
	}

	const nextRequest: UserActiveRequest = {
		...request,
		cancelRequested: true,
	};

	await redis.set(activeRequestKey(userId), nextRequest, {
		ex: activeRequestTtlSeconds,
	});

	return nextRequest;
};

export const isUserActiveRequestStopRequested = async (
	userId: number,
	requestId: string,
): Promise<boolean> => {
	const request = await getUserActiveRequest(userId);
	return request?.id === requestId && request.cancelRequested;
};

export const clearUserActiveRequest = async (
	userId: number,
	requestId: string,
): Promise<void> => {
	const request = await getUserActiveRequest(userId);
	if (request?.id === requestId) {
		await redis.del(activeRequestKey(userId));
	}
};

export const createSmartPdfWorkflowJob = async (
	job: Omit<SmartPdfWorkflowJob, "id" | "stage" | "createdAt" | "updatedAt">,
): Promise<SmartPdfWorkflowJob> => {
	const now = new Date().toISOString();
	const nextJob: SmartPdfWorkflowJob = {
		...job,
		id: randomUUID(),
		stage: "answers",
		createdAt: now,
		updatedAt: now,
	};

	await redis.set(smartPdfWorkflowJobKey(nextJob.id), nextJob, {
		ex: smartPdfWorkflowJobTtlSeconds,
	});

	return nextJob;
};

export const getSmartPdfWorkflowJob = async (
	jobId: string,
): Promise<SmartPdfWorkflowJob | null> => {
	const job = await redis.get<SmartPdfWorkflowJob>(smartPdfWorkflowJobKey(jobId));

	if (
		!job ||
		typeof job.id !== "string" ||
		typeof job.userId !== "number" ||
		typeof job.chatId !== "number" ||
		typeof job.question !== "string" ||
		typeof job.activeRequestId !== "string"
	) {
		return null;
	}

	return job;
};

export const updateSmartPdfWorkflowJob = async (
	job: SmartPdfWorkflowJob,
	patch: Partial<Omit<SmartPdfWorkflowJob, "id" | "createdAt">>,
): Promise<SmartPdfWorkflowJob> => {
	const nextJob: SmartPdfWorkflowJob = {
		...job,
		...patch,
		updatedAt: new Date().toISOString(),
	};

	await redis.set(smartPdfWorkflowJobKey(nextJob.id), nextJob, {
		ex: smartPdfWorkflowJobTtlSeconds,
	});

	return nextJob;
};

export const getUserPendingAction = async (
	userId: number,
): Promise<UserPendingAction | null> => {
	const action = await redis.get<UserPendingAction>(pendingActionKey(userId));

	if (
		action?.kind !== "smart" &&
		action?.kind !== "smart_pdf" &&
		action?.kind !== "add_api_key" &&
		action?.kind !== "add_api_label" &&
		action?.kind !== "add_model_id" &&
		action?.kind !== "add_model_label"
	) {
		return null;
	}

	return action;
};

export const setUserPendingAction = async (
	userId: number,
	kind: UserPendingActionKind,
	context?: UserPendingActionContext,
): Promise<void> => {
	await redis.set<UserPendingAction>(
		pendingActionKey(userId),
		{ kind, ...(context ? { context } : {}) },
		{ ex: pendingActionTtlSeconds },
	);
};

export const clearUserPendingAction = async (userId: number): Promise<void> => {
	await redis.del(pendingActionKey(userId));
};
