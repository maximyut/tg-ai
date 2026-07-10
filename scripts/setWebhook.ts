import "dotenv/config";
import { pathToFileURL } from "node:url";
import { requireEnv } from "../src/functions.js";

export const setTelegramWebhook = async (webhookUrl?: string): Promise<void> => {
	const token = requireEnv("TELEGRAM_BOT_TOKEN");
	const url = webhookUrl ?? requireEnv("TELEGRAM_WEBHOOK_URL");
	const secretToken = requireEnv("TELEGRAM_WEBHOOK_SECRET");

	const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			url,
			secret_token: secretToken,
			allowed_updates: ["message", "callback_query"],
			drop_pending_updates: true,
		}),
	});

	const responseText = await response.text();
	if (!response.ok) {
		throw new Error(`Telegram setWebhook failed (${response.status}): ${responseText}`);
	}

	console.log(responseText);
};

const isDirectRun =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
	await setTelegramWebhook(process.argv[2]);
}
