import { writeFile } from "node:fs/promises";

const site = (process.env.SITE_URL || "https://rosa-store-v2.vercel.app").replace(/\/$/, "");
const paths = ["/", "/shop", "/magazine", "/about", "/contact", "/magazine/a1", "/magazine/a2", "/magazine/a3"];
const urls = new Map(paths.map(path => [path, { path, priority: path === "/" ? "1.0" : "0.7" }]));
const supabaseUrl = process.env.VITE_SUPABASE_URL;
const anonKey = process.env.VITE_SUPABASE_ANON_KEY;

if (supabaseUrl && anonKey) {
  try {
    const endpoint = new URL("/rest/v1/products", supabaseUrl);
    endpoint.searchParams.set("select", "slug,updated_at");
    endpoint.searchParams.set("is_active", "eq.true");
    endpoint.searchParams.set("order", "updated_at.desc");
    const response = await fetch(endpoint, { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } });
    if (!response.ok) throw new Error(`Supabase returned ${response.status}`);
    const products = await response.json();
    for (const product of products) {
      if (product.slug) {
        const path = `/product/${encodeURIComponent(product.slug)}`;
        urls.set(path, { path, priority: "0.8", lastmod: product.updated_at });
      }
    }
    console.log(`Sitemap: included ${products.length} active products.`);
  } catch (error) {
    console.warn("Sitemap product fetch failed; generating static URLs only.", error);
  }
} else {
  console.warn("Supabase build env vars are missing; sitemap will contain static URLs only.");
}

const escapeXml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const entries = [...urls.values()].map(({ path, priority, lastmod }) =>
  `  <url><loc>${escapeXml(site + path)}</loc>${lastmod ? `<lastmod>${new Date(lastmod).toISOString()}</lastmod>` : ""}<changefreq>weekly</changefreq><priority>${priority}</priority></url>`
).join("\n");
const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
await writeFile("public/sitemap.xml", xml, "utf8");
console.log(`Generated sitemap with ${urls.size} URLs.`);
