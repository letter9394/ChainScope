import type { Metadata, Viewport } from "next";
import "./globals.css";
import "./pulse.css";

const title = "ChainScope · 加密资产与黄金行情";
const description = "免登录查看 BTC、ETH、SOL 与黄金行情。切换多周期 K 线，浏览市场热力图、异动雷达与双语新闻，了解加密资产风险评分。";

export const viewport: Viewport = {
  themeColor: "#07100e",
  colorScheme: "dark",
};

export const metadata: Metadata = {
  metadataBase: new URL("https://chainscope-web3.onrender.com/"),
  title,
  description,
  applicationName: "ChainScope",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "ChainScope", statusBarStyle: "black" },
  icons: { apple: { url: "/icon.svg", type: "image/svg+xml", sizes: "any" } },
  openGraph: {
    title,
    description,
    siteName: "ChainScope",
    url: "/",
    images: [{ url: "/icon.svg", type: "image/svg+xml", width: 512, height: 512, alt: "ChainScope 标志" }],
    locale: "zh_CN",
    type: "website",
  },
  twitter: { card: "summary", title, description },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
