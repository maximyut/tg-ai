import type { IncomingMessage, ServerResponse } from "node:http";
import type { Update } from "telegraf/types";
import { requireEnv } from "../src/functions.js";
import { createBot } from "../src/telegramBot.js";

type VercelRequest = IncomingMessage & {
	body?: Update;
	method?: string;
	headers: IncomingMessage["headers"];
};

type VercelResponse = ServerResponse & {
	status: (statusCode: number) => VercelResponse;
	json: (body: unknown) => void;
};

const bot = createBot();
const webhookSecret = requireEnv("TELEGRAM_WEBHOOK_SECRET");
const webhookCallback = bot.webhookCallback("/api/telegram", {
	secretToken: webhookSecret,
});

export default async function handler(
	request: VercelRequest,
	response: VercelResponse,
): Promise<void> {
	if (request.method !== "POST") {
		response.status(405).json({ ok: false, error: "Method not allowed" });
		return;
	}

	const secretToken = request.headers["x-telegram-bot-api-secret-token"];
	if (secretToken !== webhookSecret) {
		response.status(401).json({ ok: false, error: "Unauthorized" });
		return;
	}

	await webhookCallback(request, response);
}
