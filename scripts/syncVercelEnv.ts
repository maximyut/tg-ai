import "dotenv/config";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "dotenv";

const allowedEnvironments = ["production", "preview", "development"] as const;

export type VercelEnvironment = (typeof allowedEnvironments)[number];

export const parseVercelEnvironment = (value: string): VercelEnvironment => {
	if ((allowedEnvironments as readonly string[]).includes(value)) {
		return value as VercelEnvironment;
	}

	throw new Error(
		`Unsupported environment "${value}". Use production, preview, or development.`,
	);
};

const readEnvKeys = (path: string): string[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
		.map((line) => line.split("=")[0]?.trim())
		.filter((key): key is string => Boolean(key));

const redisEnvGroups = [
	["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"],
	["KV_REST_API_URL", "KV_REST_API_TOKEN"],
] as const;

const optionalEnvKeys = new Set([
	"PDF_MAX_TOKENS",
	"PDF_COMPARE_MAX_TOKENS",
	"PDF_CONTRADICTION_REVIEW_MAX_TOKENS",
	"SMART_PDF_FAST_MODE",
	"SMART_PDF_WORKFLOW_MODE",
	"SMART_PDF_WORKER_BASE_URL",
	"SMART_PDF_WORKER_SECRET",
	"PUPPETEER_EXECUTABLE_PATH",
	"SPARTICUZ_CHROMIUM_PACK_URL",
	"CHROMIUM_MIN_PACK_URL",
]);

const runVercelEnvAdd = (
	name: string,
	value: string,
	environment: VercelEnvironment,
): Promise<void> =>
	new Promise((resolve, reject) => {
		const child = spawn(
			"vercel",
			["env", "add", name, environment, "--force", "--sensitive", "--yes"],
			{
				stdio: ["pipe", "inherit", "inherit"],
			},
		);

		child.stdin.end(value);
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) {
				resolve();
				return;
			}

			reject(new Error(`vercel env add ${name} failed with exit code ${code}`));
		});
	});

export const syncVercelEnv = async (
	environment: VercelEnvironment,
): Promise<void> => {
	const envValues = parse(readFileSync(".env", "utf8"));
	const envKeys = readEnvKeys(".env.example");
	const redisEnvKeys = new Set<string>(redisEnvGroups.flat());
	const hasEnvValue = (key: string): boolean => Boolean(envValues[key]);
	const hasRedisCredentials = redisEnvGroups.some((group) =>
		group.every(hasEnvValue),
	);
	const missingRequiredKeys = envKeys.filter(
		(key) =>
			!redisEnvKeys.has(key) &&
			!optionalEnvKeys.has(key) &&
			!hasEnvValue(key),
	);
	const missingKeys = hasRedisCredentials
		? missingRequiredKeys
		: [
				...missingRequiredKeys,
				redisEnvGroups.map((group) => group.join("/")).join(" or "),
			];

	if (missingKeys.length > 0) {
		throw new Error(`Missing values in .env: ${missingKeys.join(", ")}`);
	}

	const envKeysToSync = envKeys.filter(hasEnvValue);

	for (const key of envKeysToSync) {
		console.log(`Syncing ${key} to Vercel ${environment}`);
		await runVercelEnvAdd(key, envValues[key] ?? "", environment);
	}

	console.log(`Synced ${envKeysToSync.length} variables to Vercel ${environment}.`);
};

const isDirectRun =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
	await syncVercelEnv(parseVercelEnvironment(process.argv[2] ?? "production"));
}
