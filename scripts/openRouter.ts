import "dotenv/config";
import { defaultModelId, getModel, runAndSaveAnswer } from "../src/ai/index.js";

await runAndSaveAnswer(getModel(defaultModelId).ask, "bot_answer.txt");
