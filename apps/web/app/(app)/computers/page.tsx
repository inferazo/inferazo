import { redirect } from "next/navigation";

/** The old Computers page: a bot uses its computer from the chat now (Ask → Bots → a bot). */
export default function Page() {
  redirect("/ask/bots");
}
