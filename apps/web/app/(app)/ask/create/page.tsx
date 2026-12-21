import { CreateTab } from "../create-tab";

type Q = { open?: string | string[]; template?: string | string[]; from?: string | string[] };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function Page({ searchParams }: { searchParams: Promise<Q> }) {
  const q = await searchParams;
  const open = one(q.open);
  const template = one(q.template);
  return (
    <CreateTab
      open={open && /^[A-Za-z0-9-]{8,64}$/.test(open) ? open : undefined}
      template={template && /^[a-z0-9-]{2,40}$/.test(template) ? template : undefined}
      fromChat={one(q.from) === "chat"}
    />
  );
}
