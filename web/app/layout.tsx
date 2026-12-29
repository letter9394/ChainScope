import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ChainScope | Web3智能市场分析与风险预警平台",
  description: "免费查看比特币、以太坊、Solana 与现货黄金行情，切换多周期 K 线，了解风险评分构成和中英双语市场新闻。",
  openGraph: {
    title: "ChainScope · 加密资产与黄金行情",
    description: "查看 BTC、ETH、SOL 与黄金行情、K 线和新闻。加密资产风险分可逐项查看，无需登录。",
    locale: "zh_CN",
    type: "website",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
