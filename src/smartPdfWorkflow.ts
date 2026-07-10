import { promises as fs } from "node:fs";
import path from "node:path";
import {
	defaultModelId,
	generateSmartPdfHtml,
	generateSmartPdfPdf,
	getModel,
	smartPdfAnswerModels,
	smartPdfBuildFinalComparison,
	smartPdfCompareAnswers,
	smartPdfReviewComparison,
	type ModelConfig,
	type SmartPdfAskOptions,
	type UserModelConfig,
} from "./ai/index.js";
import { requireEnv } from "./functions.js";
import {
	clearUserActiveRequest,
	getSmartPdfWorkflowJob,
	getUserCustomModels,
	getUserModel,
	getUserSmartModelSettings,
	isUserActiveRequestStopRequested,
	resolveUserModelCredential,
	updateSmartPdfWorkflowJob,
	type SmartPdfWorkflowJob,
} from "./storage.js";

type ResolvedUserModel = UserModelConfig & {
	provider: string;
	baseUrl: string;
	apiKey: string;
};

const getPositiveNumberEnvValue = (name: string, fallback: number): number => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

const getWorkerSecret = (): string =>
	process.env.SMART_PDF_WORKER_SECRET || requireEnv("TELEGRAM_WEBHOOK_SECRET");

const getWorkerBaseUrl = (): string => {
	const configuredUrl =
		process.env.SMART_PDF_WORKER_BASE_URL || process.env.TELEGRAM_WEBHOOK_URL;

	if (!configuredUrl) {
		throw new Error("SMART_PDF_WORKER_BASE_URL or TELEGRAM_WEBHOOK_URL is required");
	}

	const url = new URL(configuredUrl);
	return `${url.protocol}//${url.host}`;
};

export const getSmartPdfWorkflowEnabled = (): boolean => {
	const value = process.env.SMART_PDF_WORKFLOW_MODE?.trim().toLowerCase();
	return !["0", "false", "no", "off"].includes(value ?? "");
};

const getSmartPdfWorkflowUrl = (jobId: string): string =>
	`${getWorkerBaseUrl()}/api/smart-pdf-worker?jobId=${encodeURIComponent(jobId)}`;

export const triggerSmartPdfWorkflow = async (jobId: string): Promise<void> => {
	const response = await fetch(getSmartPdfWorkflowUrl(jobId), {
		method: "POST",
		headers: {
			"x-smart-pdf-worker-secret": getWorkerSecret(),
		},
	});

	if (!response.ok) {
		throw new Error(`Smart PDF worker trigger failed with ${response.status}`);
	}
};

const triggerNextSmartPdfWorkflowStep = (jobId: string): void => {
	fetch(getSmartPdfWorkflowUrl(jobId), {
		method: "POST",
		headers: {
			"x-smart-pdf-worker-secret": getWorkerSecret(),
		},
	}).catch((error) => {
		console.error(`Failed to trigger next Smart PDF workflow step ${jobId}`, error);
	});
};

const getResolvedUserModels = async (
	userId: number,
): Promise<ResolvedUserModel[]> =>
	(
		await Promise.all(
			(await getUserCustomModels(userId)).map((model) =>
				resolveUserModelCredential(userId, model),
			),
		)
	).filter((model): model is ResolvedUserModel => Boolean(model));

const getSmartPdfModels = async (
	userId: number,
): Promise<{
	answers: [ModelConfig, ModelConfig, ModelConfig];
	compare: ModelConfig;
}> => {
	const [storedModelId, userModels, smartSettings] = await Promise.all([
		getUserModel(userId),
		getResolvedUserModels(userId),
		getUserSmartModelSettings(userId),
	]);
	const fallbackModelId = getModel(storedModelId ?? defaultModelId, userModels).id;

	return {
		answers: [
			getModel(smartSettings.pdf1 ?? smartSettings.author ?? fallbackModelId, userModels),
			getModel(smartSettings.pdf2 ?? smartSettings.critic ?? fallbackModelId, userModels),
			getModel(smartSettings.pdf3 ?? smartSettings.editor ?? fallbackModelId, userModels),
		],
		compare: getModel(
			smartSettings.pdfCompare ?? smartSettings.author ?? fallbackModelId,
			userModels,
		),
	};
};

const getSmartPdfAskOptions = async (
	userId: number,
): Promise<SmartPdfAskOptions> => ({
	models: await getSmartPdfModels(userId),
	answerMaxTokens: getPositiveNumberEnvValue(
		"PDF_MAX_TOKENS",
		getPositiveNumberEnvValue("MAX_TOKENS", 2500),
	),
	compareMaxTokens: getPositiveNumberEnvValue("PDF_COMPARE_MAX_TOKENS", 4500),
});

const sendTelegramMessage = async (
	chatId: number,
	text: string,
): Promise<void> => {
	const response = await fetch(
		`https://api.telegram.org/bot${requireEnv("TELEGRAM_BOT_TOKEN")}/sendMessage`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chat_id: chatId,
				text,
			}),
		},
	);

	if (!response.ok) {
		throw new Error(`Telegram sendMessage failed with ${response.status}`);
	}
};

const sendTelegramDocument = async (
	chatId: number,
	pdfPath: string,
): Promise<void> => {
	const file = await fs.readFile(pdfPath);
	const form = new FormData();
	form.set("chat_id", String(chatId));
	form.set("caption", "Smart PDF-отчёт готов.");
	form.set(
		"document",
		new Blob([file], { type: "application/pdf" }),
		path.basename(pdfPath),
	);

	const response = await fetch(
		`https://api.telegram.org/bot${requireEnv("TELEGRAM_BOT_TOKEN")}/sendDocument`,
		{
			method: "POST",
			body: form,
		},
	);

	if (!response.ok) {
		throw new Error(`Telegram sendDocument failed with ${response.status}`);
	}
};

const markSmartPdfWorkflowFailed = async (
	job: SmartPdfWorkflowJob,
	error: unknown,
): Promise<void> => {
	const message = error instanceof Error ? error.message : "Unknown error";
	await updateSmartPdfWorkflowJob(job, {
		stage: "failed",
		error: message,
		completedAt: new Date().toISOString(),
	});
	await clearUserActiveRequest(job.userId, job.activeRequestId).catch(console.error);
	await sendTelegramMessage(
		job.chatId,
		`Не получилось сгенерировать smart PDF-отчёт. Ошибка PDF: ${message}`,
	).catch(console.error);
};

const ensureJobIsActive = async (job: SmartPdfWorkflowJob): Promise<void> => {
	if (await isUserActiveRequestStopRequested(job.userId, job.activeRequestId)) {
		await updateSmartPdfWorkflowJob(job, {
			stage: "cancelled",
			completedAt: new Date().toISOString(),
		});
		await clearUserActiveRequest(job.userId, job.activeRequestId).catch(console.error);
		await sendTelegramMessage(
			job.chatId,
			"AI-запрос остановлен. Можешь отправить новый вопрос.",
		).catch(console.error);
		throw new Error("Smart PDF workflow cancelled");
	}
};

export const processSmartPdfWorkflowJob = async (jobId: string): Promise<void> => {
	const job = await getSmartPdfWorkflowJob(jobId);
	if (!job || ["completed", "failed", "cancelled"].includes(job.stage)) {
		return;
	}

	try {
		await ensureJobIsActive(job);

		const options = await getSmartPdfAskOptions(job.userId);

		if (job.stage === "answers") {
			const answers = await smartPdfAnswerModels(job.question, options);
			const nextJob = await updateSmartPdfWorkflowJob(job, {
				answers,
				stage: "compare",
			});
			triggerNextSmartPdfWorkflowStep(nextJob.id);
			return;
		}

		if (job.stage === "compare") {
			if (!job.answers) {
				throw new Error("Smart PDF workflow answers are missing");
			}

			const comparison = await smartPdfCompareAnswers(
				job.question,
				job.answers,
				options,
				false,
			);
			const nextJob = await updateSmartPdfWorkflowJob(job, {
				comparison,
				stage: "review",
			});
			triggerNextSmartPdfWorkflowStep(nextJob.id);
			return;
		}

		if (job.stage === "review") {
			if (!job.answers || !job.comparison) {
				throw new Error("Smart PDF workflow comparison is missing");
			}

			const comparison = await smartPdfReviewComparison(
				job.question,
				job.answers,
				job.comparison,
				options,
			);
			const nextJob = await updateSmartPdfWorkflowJob(job, {
				comparison,
				stage: "final",
			});
			triggerNextSmartPdfWorkflowStep(nextJob.id);
			return;
		}

		if (job.stage === "final") {
			if (!job.answers || !job.comparison) {
				throw new Error("Smart PDF workflow review is missing");
			}

			const comparison = await smartPdfBuildFinalComparison(
				job.question,
				job.answers,
				job.comparison,
				options,
			);
			const nextJob = await updateSmartPdfWorkflowJob(job, {
				comparison,
				stage: "pdf",
			});
			triggerNextSmartPdfWorkflowStep(nextJob.id);
			return;
		}

		if (job.stage === "pdf") {
			if (!job.answers || !job.comparison) {
				throw new Error("Smart PDF workflow final answer is missing");
			}

			let pdfPath: string | undefined;
			try {
				pdfPath = await generateSmartPdfPdf(
					generateSmartPdfHtml({
						question: job.question,
						answers: job.answers,
						comparison: job.comparison,
					}),
				);
				await sendTelegramDocument(job.chatId, pdfPath);
			} finally {
				if (pdfPath) {
					await fs.unlink(pdfPath).catch(console.error);
				}
			}

			await updateSmartPdfWorkflowJob(job, {
				stage: "completed",
				completedAt: new Date().toISOString(),
			});
			await clearUserActiveRequest(job.userId, job.activeRequestId).catch(console.error);
		}
	} catch (error) {
		if (error instanceof Error && error.message === "Smart PDF workflow cancelled") {
			return;
		}

		console.error(`Smart PDF workflow job ${job.id} failed`, error);
		await markSmartPdfWorkflowFailed(job, error);
	}
};
