import type { AIResult, ChatCompletionLike } from "./types.js";

export const getResultFromCompletion = (
	completion: ChatCompletionLike,
	providerName: string,
): AIResult => {
	const answer = completion.choices[0]?.message.content;

	if (!answer) {
		throw new Error(`${providerName} не содержит ответ`);
	}

	return {
		answer,
		usage: completion.usage,
	};
};
