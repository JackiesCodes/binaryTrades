import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";

import { PerfReporter } from "@/components/perf-reporter";
import { DEVICE_BOOT } from "@/lib/device-prefs";
import { THEME_BOOT, THEME_COLOR } from "@/lib/theme";

import "./globals.css";

const fontSans = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const fontMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.APP_URL ?? "https://binarytrades.trading"),
  title: { default: "binaryTrades — Automated trading with risk control", template: "%s · binaryTrades" },
  description:
    "Connect Deriv and MetaTrader 5 accounts, run strategy bots and your own scripts, execute TradingView alerts, and enforce risk limits — from one dashboard.",
  openGraph: {
    title: "binaryTrades — Automated trading with risk control",
    description: "Strategy bots, your own scripts and TradingView alerts on Deriv and MetaTrader 5, with Risk Guard limits on every order.",
    siteName: "binaryTrades",
    type: "website",
  },
  twitter: { card: "summary_large_image" },
  applicationName: "binaryTrades",
  appleWebApp: { capable: true, title: "binaryTrades", statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  themeColor: THEME_COLOR.dark,
  colorScheme: "dark light",
  width: "device-width",
  initialScale: 1,
  // Lets the layout extend under the notch / home indicator; padding uses env(safe-area-inset-*).
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The theme class is set by THEME_BOOT before React loads, so the server and browser differ on purpose.
    <html lang="en" className={`${fontSans.variable} ${fontMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT + DEVICE_BOOT }} />
      </head>
      <body className="min-h-screen bg-background font-sans text-foreground">
        {children}
        <PerfReporter />
      </body>
    </html>
  );
}
