import { PgSpendMeter } from "@inferazo/db";
import { db } from "./services";

export { type ChatMessage, type ChatResult, chatWithUsage, meteredChat } from "@inferazo/models";
export const PgSpendMeterFactory = () => new PgSpendMeter(db());
