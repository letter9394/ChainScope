import type { MetadataRoute } from "next";

export const dynamic = "force-static";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "ChainScope 行情与风险观察",
    short_name: "ChainScope",
    description: "查看加密资产和黄金行情、市场热力图、异动及新闻。",
    lang: "zh-CN",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#07100e",
    theme_color: "#07100e",
    categories: ["finance", "news"],
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    shortcuts: [
      { name: "比特币行情", url: "/?asset=BTC" },
      { name: "以太坊行情", url: "/?asset=ETH" },
      { name: "Solana 行情", url: "/?asset=SOL" },
      { name: "黄金行情", url: "/?asset=XAU" },
    ],
  };
}
