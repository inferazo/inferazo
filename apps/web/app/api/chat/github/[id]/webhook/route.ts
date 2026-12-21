import { checkGitHubRequest, connectionById, handleGitHub } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * The GitHub App's webhook for one connection. GitHub signs each delivery with the App's webhook secret
 * (X-Hub-Signature-256); anything unsigned or signed wrongly is refused. X-GitHub-Delivery makes each delivery count once.
 */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "github");
  if (!c) throw new HttpError(404, "No such connection");
  const body = await req.text();
  if (body.length > 1024 * 1024) throw new HttpError(413, "Too big");
  if (!checkGitHubRequest(c, req, body)) throw new HttpError(401, "Bad signature");
  const event = req.headers.get("x-github-event") ?? "";
  const delivery = req.headers.get("x-github-delivery") ?? "";
  if (!/^[\w-]{1,100}$/.test(delivery)) throw new HttpError(400, "No delivery id");
  let b: unknown;
  try {
    b = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  return json(await handleGitHub(c, event, delivery, b as Parameters<typeof handleGitHub>[3]));
});
