import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { sharedCreation } from "@/lib/server/create/service";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Shared from Inferazo", robots: { index: false, follow: false } };

/** A carousel or video shared by link: read-only, no sign-in, only the version its owner shows. */
export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const s = await sharedCreation((await params).token);
  if (!s) notFound();
  const slides = s.files.filter((f) => f.role === "slide");
  const videos = s.files.filter((f) => f.role === "video" || f.role === "clip");
  const pdf = s.files.find((f) => f.mime === "application/pdf");
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: 24 }}>
      <h1 style={{ fontSize: 22 }}>{s.title}</h1>
      {s.files.length === 0 && <p className="note">This is being remade. Try again in a minute.</p>}
      {slides.length > 0 && (
        <div className="slidegrid">
          {slides.map((f) => (
            <a key={f.name} href={`${f.url}?download=1`} title="Download this slide">
              {/* biome-ignore lint/performance/noImgElement: shared files, not static assets */}
              <img src={f.url} alt={f.title ?? f.name} />
            </a>
          ))}
        </div>
      )}
      {videos.map((f) => (
        <figure key={f.name} className="vidfig">
          {/* biome-ignore lint/a11y/useMediaCaption: captions are burned in */}
          <video src={f.url} controls playsInline preload="metadata" style={{ maxHeight: 640, maxWidth: "100%" }} />
          <figcaption className="note">
            {f.title ? `${f.title} · ` : ""}
            <a href={`${f.url}?download=1`}>Download</a>
          </figcaption>
        </figure>
      ))}
      {pdf && (
        <p>
          <a className="btn g small" href={`${pdf.url}?download=1`}>
            Download the PDF
          </a>
        </p>
      )}
      <p className="note" style={{ marginTop: 32 }}>
        Shared by link from an Inferazo workspace. The owner can stop sharing at any time.
      </p>
    </main>
  );
}
