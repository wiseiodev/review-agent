import type { Metadata } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { PRODUCT_NAME } from "../agent/lib/config";
import "./globals.css";

// Inter and IBM Plex Mono. Each font's license is next to its file.
const sans = localFont({
  src: "./fonts/inter-latin.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--font-sans",
});
const mono = localFont({
  src: "./fonts/ibm-plex-mono-400.woff2",
  weight: "400",
  display: "swap",
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: {
    default: PRODUCT_NAME,
    template: `%s · ${PRODUCT_NAME}`,
  },
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
