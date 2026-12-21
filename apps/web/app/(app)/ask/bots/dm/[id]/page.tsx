"use client";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { BotPage } from "../../bot/bot-page";
import { CallButton } from "../../bot/call";
import { LibraryTab } from "../../bot/library-tab";
import { DictateButton } from "../../bot/voice";

function Inner() {
  const id = String(useParams<{ id: string }>().id ?? "");
  const asUser = useSearchParams().get("user");
  return (
    <BotPage
      key={`${id}:${asUser ?? ""}`}
      botId={id}
      asUser={asUser}
      library={(bot) => <LibraryTab botId={bot.id} />}
      composerExtras={({ info, setText, setErr }) => (
        <>
          <DictateButton
            botId={info.bot.id}
            onText={(t) => setText((cur) => (cur.trim() ? `${cur.trimEnd()} ${t}` : t))}
            onError={setErr}
          />
          <CallButton bot={info.bot} disabled={!info.bot.enabled || info.readOnly} />
        </>
      )}
    />
  );
}

/** Ask → Bots → a bot: my direct conversation with it, its panel and its computer. ?user= is an admin reading one. */
export default function Page() {
  return (
    <Suspense fallback={<p className="note">Loading…</p>}>
      <Inner />
    </Suspense>
  );
}
