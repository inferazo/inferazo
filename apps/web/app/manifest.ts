import type { MetadataRoute } from "next";

/** Installable web app (PWA): "Add to Home Screen" on a phone opens Inferazo full-screen, Approvals one tap away. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Inferazo",
    short_name: "Inferazo",
    description: "Private AI for your office",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0a0e13",
    theme_color: "#0a0e13",
    icons: [
      { src: "/icons/logo-128.png", sizes: "128x128", type: "image/png" },
      { src: "/icons/logo-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/logo-256.png", sizes: "256x256", type: "image/png" },
      { src: "/icons/logo-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icons/logo-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [{ name: "Approvals", url: "/approvals", icons: [{ src: "/icons/logo-192.png", sizes: "192x192" }] }],
  };
}
