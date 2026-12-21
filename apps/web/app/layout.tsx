import type { Metadata, Viewport } from "next";
import { SwRegister } from "./sw-register";
import "./globals.css";

export const metadata: Metadata = {
  title: "Inferazo",
  description: "Private AI for your office",
  appleWebApp: { capable: true, title: "Inferazo", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = { themeColor: "#0a0e13", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <SwRegister />
      </body>
    </html>
  );
}
