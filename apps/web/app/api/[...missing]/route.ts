/** Unknown API paths answer a JSON 404 (without this, the app's catch-all 404 page would take them). */
const notFound = () => Response.json({ error: "Not found", code: "not_found" }, { status: 404 });
export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
