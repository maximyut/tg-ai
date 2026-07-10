import "dotenv/config";
import { spawn } from "node:child_process";
import { setTelegramWebhook } from "./setWebhook.js";
import { syncVercelEnv, type VercelEnvironment } from "./syncVercelEnv.js";

type CommandResult = {
	stdout: string;
	stderr: string;
};

const runCommand = (command: string, args: string[]): Promise<CommandResult> =>
	new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";

		child.stdout.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			stdout += text;
			process.stdout.write(text);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			stderr += text;
			process.stderr.write(text);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve({ stdout, stderr });
				return;
			}

			const output = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
			const message = `${command} ${args.join(" ")} failed with exit code ${code}`;
			reject(new Error(output ? `${message}\n\n${output}` : message));
		});
	});

const extractDeploymentUrl = (output: string): string => {
	const urls = output.match(/https:\/\/[^\s]+/g) ?? [];
	const deploymentUrl = [...urls]
		.reverse()
		.find((url: string) => url.includes(".vercel.app"));

	if (!deploymentUrl) {
		throw new Error("Could not find deployment URL in Vercel output.");
	}

	return deploymentUrl.replace(/\/$/, "");
};

const withTelegramPath = (url: string): string => {
	const normalizedUrl = url.replace(/\/$/, "");
	return normalizedUrl.endsWith("/api/telegram")
		? normalizedUrl
		: `${normalizedUrl}/api/telegram`;
};

const args = process.argv.slice(2);
const production = args.includes("--prod");
const skipWebhook = args.includes("--skip-webhook");
const setPreviewWebhook = args.includes("--set-webhook");
const environment: VercelEnvironment = production ? "production" : "preview";
const deployArgs = production
	? ["deploy", "--prod", "--yes"]
	: ["deploy", "--yes"];

try {
	await syncVercelEnv(environment);

	const deployment = await runCommand("vercel", deployArgs);
	const deploymentUrl = extractDeploymentUrl(deployment.stdout);
	const shouldSetWebhook = !skipWebhook && (production || setPreviewWebhook);

	if (shouldSetWebhook) {
		const webhookUrl =
			production && process.env.TELEGRAM_WEBHOOK_URL
				? process.env.TELEGRAM_WEBHOOK_URL
				: withTelegramPath(deploymentUrl);

		await setTelegramWebhook(webhookUrl);
	} else {
		console.log("Telegram webhook update skipped.");
	}

	console.log(`Deployment URL: ${deploymentUrl}`);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(message);
	process.exitCode = 1;
}
