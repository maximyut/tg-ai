import { smartPdfAskWithTimeout, createAndProcessSmartPdfJob, smartPdfTimeoutHandler, type SmartPdfJob } from "../ai/smartPdfWithTimeout.js";
import { defaultModelId, getModel, type ModelConfig, type UserModelConfig } from "../ai/index.js";
import type { SmartPdfAskOptions } from "../ai/smartPdf.js";
import {
	getUserCustomModels,
	getUserModel,
	getUserSmartModelSettings,
	resolveUserModelCredential,
} from "../storage.js";

export interface SmartPdfApiRequest {
	question: string;
	useBackgroundProcessing?: boolean;
}

export interface SmartPdfApiResponse {
	success: boolean;
	jobId?: string;
	status?: string;
	result?: any;
	error?: string;
	message?: string;
}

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

/**
 * GET /api/smart-pdf/:jobId - Check job status
 */
export async function checkJobStatus(jobId: string): Promise<SmartPdfApiResponse> {
	const job = smartPdfTimeoutHandler.getJob(jobId);
	
	if (!job) {
		return {
			success: false,
			error: "Job not found",
			message: "The specified job ID does not exist or has been cleaned up",
		};
	}

	return {
		success: true,
		jobId: job.id,
		status: job.status,
		result: job.result,
		error: job.error,
		message: getStatusMessage(job.status),
	};
}

/**
 * POST /api/smart-pdf - Create new smart PDF job
 */
export async function createSmartPdfJob(request: SmartPdfApiRequest, userId: number): Promise<SmartPdfApiResponse> {
	if (!request.question || request.question.trim().length === 0) {
		return {
			success: false,
			error: "Missing question",
			message: "Please provide a question to generate the smart PDF report",
		};
	}

	try {
		const models = await getSmartPdfModels(userId);
		
		const options: SmartPdfAskOptions = {
			models,
			answerMaxTokens: 2500,
			compareMaxTokens: 4500,
		};

		// Use background processing for long-running jobs
		if (request.useBackgroundProcessing !== false) {
			const job = await createAndProcessSmartPdfJob(request.question, options);
			
			return {
				success: true,
				jobId: job.id,
				status: job.status,
				message: "Smart PDF generation started. Use the job ID to check status.",
			};
		} else {
			// Direct processing (may timeout on Vercel)
			const result = await smartPdfAskWithTimeout(request.question, options);
			
			return {
				success: true,
				result,
			};
		}
	} catch (error) {
		console.error("Smart PDF API error:", error);
		
		return {
			success: false,
			error: "Processing failed",
			message: error instanceof Error ? error.message : "Failed to generate smart PDF",
		};
	}
}

/**
 * Get user-friendly status messages
 */
function getStatusMessage(status: SmartPdfJob["status"]): string {
	switch (status) {
		case "pending":
			return "Job is queued and waiting to be processed";
		case "processing":
			return "Job is currently being processed";
		case "completed":
			return "Job completed successfully";
		case "failed":
			return "Job failed due to an error";
		case "timeout":
			return "Job timed out and was cancelled";
		default:
			return "Unknown status";
	}
}
