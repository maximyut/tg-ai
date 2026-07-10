import type { ChatHistoryMessage, ChatMessage } from "./types.js";

export const plainTextFormattingInstructions = [
	"Format answers for Telegram plain text.",
	"Do not use HTML tags, including <br>.",
	"Avoid Markdown tables for long content; use short headings and bullet or numbered lists instead.",
	"Keep lists readable: one item per line.",
].join(" ");

export const systemMessage: ChatMessage = {
	role: "system",
	content: [
		"You are a helpful assistant. Reply in the same language as the user.",
		plainTextFormattingInstructions,
	].join(" "),
};

export const toMessages = (
	message: string,
	history: ChatHistoryMessage[] = [],
): ChatMessage[] => [...history, { role: "user", content: message }];
