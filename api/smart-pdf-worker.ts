import type { IncomingMessage, ServerResponse } from "node:http";
import { requireEnv } from "../src/functions.js";
import { processSmartPdfWorkflowJob } from "../src/smartPdfWorkflow.js";

type VercelRequest = IncomingMessage & {
	method?: string;
	query?: Record<string, string | string[]>;
	url?: string;
	headers: IncomingMessage["headers"];
};

type VercelResponse = ServerResponse & {
	status: (statusCode: number) => VercelResponse;
	json: (body: unknown) => void;
};

type VercelContext = {
	waitUntil?: (promise: Promise<unknown>) => void;
};

const getWorkerSecret = (): string =>
	process.env.SMART_PDF_WORKER_SECRET || requireEnv("TELEGRAM_WEBHOOK_SECRET");

const getJobId = (request: VercelRequest): string | undefined => {
	const queryJobId = request.query?.jobId;
	if (typeof queryJobId === "string") {
		return queryJobId;
	}

	const url = new URL(request.url ?? "", "http://localhost");
	return url.searchParams.get("jobId") ?? undefined;
};

export default async function handler(
	request: VercelRequest,
	response: VercelResponse,
	context?: VercelContext,
): Promise<void> {
	if (request.method !== "POST") {
		response.status(405).json({ ok: false, error: "Method not allowed" });
		return;
	}

	if (request.headers["x-smart-pdf-worker-secret"] !== getWorkerSecret()) {
		response.status(401).json({ ok: false, error: "Unauthorized" });
		return;
	}

	const jobId = getJobId(request);
	if (!jobId) {
		response.status(400).json({ ok: false, error: "Missing jobId" });
		return;
	}

	const processing = processSmartPdfWorkflowJob(jobId);

	if (context?.waitUntil) {
		context.waitUntil(processing);
		response.status(202).json({ ok: true, jobId });
		return;
	}

	await processing;
	response.status(200).json({ ok: true, jobId });
}
