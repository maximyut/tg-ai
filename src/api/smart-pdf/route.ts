import { createSmartPdfJob, checkJobStatus } from "../smart-pdf.js";
import type { SmartPdfApiRequest } from "../smart-pdf.js";

// Simple CORS headers
const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/**
 * Handle OPTIONS requests for CORS
 */
function handleOptions(): Response {
	return new Response(null, {
		headers: CORS_HEADERS,
		status: 204,
	});
}

/**
 * POST /api/smart-pdf - Create new smart PDF job
 */
async function handlePost(request: Request): Promise<Response> {
	try {
		const body = await request.json();
		
		// For demo purposes, use a default user ID
		// In production, you would extract this from authentication
		const userId = 1;
		
		const result = await createSmartPdfJob(body as SmartPdfApiRequest, userId);
		
		return new Response(JSON.stringify(result), {
			headers: {
				"Content-Type": "application/json",
				...CORS_HEADERS,
			},
			status: result.success ? 200 : 400,
		});
	} catch (error) {
		console.error("POST /api/smart-pdf error:", error);
		
		return new Response(
			JSON.stringify({
				success: false,
				error: "Invalid request",
				message: "Failed to parse request body",
			}),
			{
				headers: {
					"Content-Type": "application/json",
					...CORS_HEADERS,
				},
				status: 400,
			}
		);
	}
}

/**
 * GET /api/smart-pdf/:jobId - Check job status
 */
async function handleGet(request: Request): Promise<Response> {
	try {
		const url = new URL(request.url);
		const pathname = url.pathname;
		
		// Extract job ID from path: /api/smart-pdf/:jobId
		const match = pathname.match(/\/api\/smart-pdf\/(.+)$/);
		
		if (!match) {
			return new Response(
				JSON.stringify({
					success: false,
					error: "Bad Request",
					message: "Please provide a job ID",
				}),
				{
					headers: {
						"Content-Type": "application/json",
						...CORS_HEADERS,
					},
					status: 400,
				}
			);
		}
		
		const jobId = match[1];
		const result = await checkJobStatus(jobId);
		
		return new Response(JSON.stringify(result), {
			headers: {
				"Content-Type": "application/json",
				...CORS_HEADERS,
			},
			status: result.success ? 200 : 404,
		});
	} catch (error) {
		console.error("GET /api/smart-pdf/:id error:", error);
		
		return new Response(
			JSON.stringify({
				success: false,
				error: "Server error",
				message: "Failed to check job status",
			}),
			{
				headers: {
					"Content-Type": "application/json",
					...CORS_HEADERS,
				},
				status: 500,
			}
		);
	}
}

/**
 * Main request handler
 */
export async function GET(request: Request): Promise<Response> {
	if (request.method === "OPTIONS") {
		return handleOptions();
	}
	return handleGet(request);
}

export async function POST(request: Request): Promise<Response> {
	if (request.method === "OPTIONS") {
		return handleOptions();
	}
	return handlePost(request);
}

export const OPTIONS = handleOptions;
