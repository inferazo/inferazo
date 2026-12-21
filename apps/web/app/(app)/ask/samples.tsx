"use client";

/**
 * Real outputs from our own tests on ONE Tesla P40 (~/Documents/qwen4-vs-claude image_test/ and video_test/, seed 42,
 * FACTS.md "Media" and "Video and 3D"), compressed to WebP/MP4 under apps/web/public/samples (about 0.5 MB in all).
 * Only Apache-2.0 models; made-up people, no real person's likeness, no brand names or logos (the stadium crowd was
 * left out for a sportswear logo). P40 times are measured medians; modern-GPU times are our estimates, not measured.
 *
 * `prompt` is what goes in the prompt box when a sample is clicked; the caption (model, licence, times) is shown
 * under the sample only. Putting the caption in the box made the model draw the word "FLUX" into the picture.
 */
export interface Sample {
  src: string;
  poster?: string;
  video?: boolean;
  /** The prompt box text a click fills in. */
  prompt: string;
  alt: string;
  model: string;
  licence: string;
  p40: string;
  modern: string;
}
export const SAMPLES: Sample[] = [
  {
    src: "/samples/klein-team.webp",
    prompt: "Six coworkers standing in a bright office",
    alt: "Six coworkers standing in a bright office",
    model: "FLUX.2 klein 4B",
    licence: "Apache-2.0",
    p40: "24 s",
    modern: "about 2 s",
  },
  {
    src: "/samples/zimage-menu.webp",
    prompt: "A cafe chalkboard menu with five items and prices",
    alt: "A cafe chalkboard menu with five items and prices",
    model: "Z-Image-Turbo",
    licence: "Apache-2.0",
    p40: "70 s",
    modern: "about 4 s",
  },
  {
    src: "/samples/zimage-poster.webp",
    prompt: "A film poster: an astronaut on a red desert planet, titled The Last Signal",
    alt: "A film poster: an astronaut on a red desert planet, titled The Last Signal",
    model: "Z-Image-Turbo",
    licence: "Apache-2.0",
    p40: "70 s",
    modern: "about 4 s",
  },
  {
    src: "/samples/wan-coffee.mp4",
    poster: "/samples/wan-coffee.webp",
    video: true,
    prompt: "Coffee poured from a copper pot into a white cup",
    alt: "Coffee poured from a copper pot into a white cup, 5 seconds",
    model: "Wan 2.2 14B",
    licence: "Apache-2.0",
    p40: "57 min",
    modern: "about 2-4 min",
  },
  {
    src: "/samples/wan-matatu.mp4",
    poster: "/samples/wan-matatu.webp",
    video: true,
    prompt: "A graffiti-covered minibus with MATATU painted on it, driving down a wet street at night",
    alt: "A graffiti-covered minibus with MATATU painted on it, driving down a wet street at night, 5 seconds",
    model: "Wan 2.2 14B",
    licence: "Apache-2.0",
    p40: "57 min",
    modern: "about 2-4 min",
  },
];

export function sampleCaption(s: Sample): string {
  return `${s.model} (${s.licence}) · ${s.p40} on a P40 · ${s.modern} on a modern GPU`;
}

/** Sample results; with onPick, each has a "Try this prompt" button that fills the prompt box with its prompt only. */
export function OpenModelSamples(p: { onPick?: (s: Sample) => void } = {}) {
  return (
    <section aria-labelledby="samples-h">
      <h3 id="samples-h">What the open models on your own server make</h3>
      <p className="note">
        Real results from our tests on one Tesla P40 (a 2016 card), unedited. Newer GPUs are much faster; those times
        are our estimates.
      </p>
      <div className="gallery">
        {SAMPLES.map((s) => (
          <figure key={s.src} className="sample">
            {s.video ? (
              <video src={s.src} poster={s.poster} controls muted loop playsInline preload="none" aria-label={s.alt} />
            ) : p.onPick ? (
              <button
                type="button"
                className="sample-pick"
                aria-label={`Use this prompt: ${s.prompt}`}
                onClick={() => p.onPick?.(s)}
              >
                {/* biome-ignore lint/performance/noImgElement: small static samples, already compressed */}
                <img src={s.src} alt="" loading="lazy" draggable={false} />
              </button>
            ) : (
              // biome-ignore lint/performance/noImgElement: small static samples, already compressed
              <img src={s.src} alt={s.alt} loading="lazy" draggable={false} />
            )}
            <figcaption>
              <span className="sample-prompt">{s.alt}</span>
              <div className="note sample-caption">{sampleCaption(s)}</div>
              {p.onPick && (
                <button type="button" className="btn g small" onClick={() => p.onPick?.(s)}>
                  Try this prompt
                </button>
              )}
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
