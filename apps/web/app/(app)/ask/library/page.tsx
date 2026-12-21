import { LibraryView } from "../library-view";

export default async function Page({ searchParams }: { searchParams: Promise<{ type?: string | string[] }> }) {
  const t = (await searchParams).type;
  return <LibraryView initialType={Array.isArray(t) ? t[0] : t} />;
}
