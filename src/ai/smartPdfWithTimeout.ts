import type { SmartPdfAskOptions, SmartPdfAskResult } from "./smartPdf.js";

export type SmartPdfJobStatus = "pending" | "processing" | "completed" | "failed" | "timeout";

export interface SmartPdfJob {
	id: string;
	question: string;
	status: SmartPdfJobStatus;
	result?: SmartPdfAskResult;
	error?: string;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
}

// Maximum processing time for a smart PDF job (5 minutes = 300 seconds)
const MAX_PROCESSING_TIME = 300_000; // 5 minutes in milliseconds

// Clean up old jobs every hour
const JOB_CLEANUP_INTERVAL = 3_600_000; // 1 hour in milliseconds

// Maximum age for completed jobs before cleanup (24 hours)
const MAX_JOB_AGE = 86_400_000; // 24 hours in milliseconds

export class SmartPdfTimeoutHandler {
	private jobs: Map<string, SmartPdfJob> = new Map();
	private timeouts: Map<string, NodeJS.Timeout> = new Map();

	constructor() {
		// Periodic cleanup of old jobs
		setInterval(() => this.cleanupOldJobs(), JOB_CLEANUP_INTERVAL);
	}

	/**
	 * Creates a new smart PDF job
	 */
	createJob(question: string): SmartPdfJob {
		const id = this.generateJobId();
		const now = Date.now();
		
		const job: SmartPdfJob = {
			id,
			question,
			status: "pending",
			createdAt: now,
			updatedAt: now,
		};

		this.jobs.set(id, job);
		return job;
	}

	/**
	 * Starts processing a smart PDF job with timeout protection
	 */
	async startProcessing(
		jobId: string,
		processFn: () => Promise<SmartPdfAskResult>,
		timeoutMs: number = MAX_PROCESSING_TIME,
	): Promise<SmartPdfJob> {
		const job = this.jobs.get(jobId);
		if (!job) {
			throw new Error(`Job ${jobId} not found`);
		}

		// Update job status
		job.status = "processing";
		job.updatedAt = Date.now();
		this.jobs.set(jobId, job);

		// Set up timeout
		const timeout = setTimeout(() => {
			this.handleTimeout(jobId);
		}, timeoutMs);

		this.timeouts.set(jobId, timeout);

		// Process the job
		try {
			const result = await processFn();
			
			// Clear timeout on successful completion
			if (this.timeouts.has(jobId)) {
				clearTimeout(this.timeouts.get(jobId));
				this.timeouts.delete(jobId);
			}

			job.status = "completed";
			job.result = result;
			job.completedAt = Date.now();
			job.updatedAt = job.completedAt;
			this.jobs.set(jobId, job);

			return job;
		} catch (error) {
			// Clear timeout on error
			if (this.timeouts.has(jobId)) {
				clearTimeout(this.timeouts.get(jobId));
				this.timeouts.delete(jobId);
			}

			job.status = "failed";
			job.error = error instanceof Error ? error.message : "Unknown error";
			job.updatedAt = Date.now();
			this.jobs.set(jobId, job);

			throw error;
		}
	}

	/**
	 * Gets a job by ID
	 */
	getJob(jobId: string): SmartPdfJob | undefined {
		return this.jobs.get(jobId);
	}

	/**
	 * Handles job timeout
	 */
	private handleTimeout(jobId: string): void {
		const job = this.jobs.get(jobId);
		if (!job) return;

		job.status = "timeout";
		job.error = "Job processing exceeded maximum time limit";
		job.updatedAt = Date.now();
		this.jobs.set(jobId, job);

		this.timeouts.delete(jobId);
	}

	/**
	 * Cancels a job
	 */
	cancelJob(jobId: string): boolean {
		const job = this.jobs.get(jobId);
		if (!job) return false;

		if (this.timeouts.has(jobId)) {
			clearTimeout(this.timeouts.get(jobId));
			this.timeouts.delete(jobId);
		}

		job.status = "failed";
		job.error = "Job was cancelled";
		job.updatedAt = Date.now();
		this.jobs.set(jobId, job);

		return true;
	}

	/**
	 * Cleans up old completed/failed jobs
	 */
	private cleanupOldJobs(): void {
		const now = Date.now();
		for (const [jobId, job] of this.jobs.entries()) {
			if (
				(job.status === "completed" || job.status === "failed" || job.status === "timeout") &&
				now - job.updatedAt > MAX_JOB_AGE
			) {
				this.jobs.delete(jobId);
				if (this.timeouts.has(jobId)) {
					clearTimeout(this.timeouts.get(jobId));
					this.timeouts.delete(jobId);
				}
			}
		}
	}

	/**
	 * Generates a unique job ID
	 */
	private generateJobId(): string {
		return `job_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
	}

	/**
	 * Gets all jobs (for debugging/admin purposes)
	 */
	getAllJobs(): SmartPdfJob[] {
		return Array.from(this.jobs.values());
	}

	/**
	 * Gets the count of active jobs
	 */
	getActiveJobCount(): number {
		return Array.from(this.jobs.values()).filter(
			(job) => job.status === "pending" || job.status === "processing",
		).length;
	}
}

// Global timeout handler instance (singleton)
export const smartPdfTimeoutHandler = new SmartPdfTimeoutHandler();

/**
 * Wrapper function for smartPdfAsk with timeout protection
 */
export async function smartPdfAskWithTimeout(
	userQuestion: string,
	options: SmartPdfAskOptions,
	timeoutMs: number = MAX_PROCESSING_TIME,
): Promise<SmartPdfAskResult> {
	const { smartPdfAsk } = await import("./smartPdf.js");
	return await smartPdfAsk(userQuestion, options);
}

/**
 * Creates a job and processes it asynchronously
 */
export async function createAndProcessSmartPdfJob(
	userQuestion: string,
	options: SmartPdfAskOptions,
	timeoutMs: number = MAX_PROCESSING_TIME,
): Promise<SmartPdfJob> {
	const job = smartPdfTimeoutHandler.createJob(userQuestion);
	
	// Start processing asynchronously without blocking
	smartPdfTimeoutHandler.startProcessing(job.id, () => 
		smartPdfAskWithTimeout(userQuestion, options, timeoutMs)
	).catch((error) => {
		console.error(`Smart PDF job ${job.id} failed:`, error);
	});

	return job;
}