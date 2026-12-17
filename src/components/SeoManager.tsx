import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useCatalog } from "../CatalogContext";
import { useI18n } from "../i18n";
import { articles } from "../data";

const SITE = "https://rosa-store-v2.vercel.app";
const DEFAULTS = {
  fa: { title: "رزا بیوتی | فروشگاه اینترنتی آرایشی و بهداشتی", description: "خرید محصولات آرایشی و بهداشتی، مراقبت پوست و مو و عطر از رزا بیوتی؛ مشاهده محصولات، قیمت‌ها و راهنمای انتخاب." },
  en: { title: "Rosa Beauty | Beauty, Skincare & Fragrance", description: "Explore beauty, skincare, haircare and fragrance products at Rosa Beauty." },
  ar: { title: "روزا بيوتي | متجر الجمال والعناية", description: "اكتشفي منتجات التجميل والعناية بالبشرة والشعر والعطور من روزا بيوتي." },
};

function setMeta(name: string, content: string, attribute: "name" | "property" = "name") {
  let element = document.head.querySelector<HTMLMetaElement>(`meta[${attribute}="${name}"]`);
  if (!element) {
    element = document.createElement("meta");
    element.setAttribute(attribute, name);
    document.head.appendChild(element);
  }
  element.content = content;
}

function setCanonical(url: string) {
  let element = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!element) {
    element = document.createElement("link");
    element.rel = "canonical";
    document.head.appendChild(element);
  }
  element.href = url;
}

function setStructuredData(data: Record<string, unknown> | null) {
  let script = document.getElementById("rosa-structured-data") as HTMLScriptElement | null;
  if (!data) {
    script?.remove();
    return;
  }
  if (!script) {
    script = document.createElement("script");
    script.id = "rosa-structured-data";
    script.type = "application/ld+json";
    document.head.appendChild(script);
  }
  script.textContent = JSON.stringify(data);
}

export default function SeoManager() {
  const { pathname } = useLocation();
  const { lang } = useI18n();
  const { getProduct, market } = useCatalog();

  useEffect(() => {
    const defaults = DEFAULTS[lang];
    let title = defaults.title;
    let description = defaults.description;
    let image = `${SITE}/favicon.svg`;
    let canonicalPath = pathname;
    let robots = "index,follow,max-image-preview:large";
    let structured: Record<string, unknown> | null = {
      "@context": "https://schema.org", "@type": "WebSite",
      name: "Rosa Beauty", url: SITE, inLanguage: lang,
    };

    if (pathname === "/shop" || pathname.startsWith("/shop/")) {
      const category = pathname.split("/")[2];
      const categoryNames: Record<string, Record<string, string>> = {
        skincare: { fa: "مراقبت پوست", en: "Skincare", ar: "العناية بالبشرة" },
        makeup: { fa: "آرایش و میکاپ", en: "Makeup", ar: "المكياج" },
        perfume: { fa: "عطر و ادکلن", en: "Fragrance", ar: "العطور" },
        haircare: { fa: "مراقبت مو", en: "Haircare", ar: "العناية بالشعر" },
      };
      const label = category ? categoryNames[category]?.[lang] : null;
      title = label ? `${label} | Rosa Beauty` : lang === "fa" ? "فروشگاه محصولات زیبایی | رزا بیوتی" : "Shop Beauty Products | Rosa Beauty";
      description = label ? (lang === "fa" ? `خرید محصولات ${label} از رزا بیوتی؛ بررسی و انتخاب محصولات متنوع.` : `Explore ${label.toLowerCase()} products at Rosa Beauty.`) : defaults.description;
      structured = { "@context": "https://schema.org", "@type": "CollectionPage", name: title, description, url: `${SITE}${pathname}`, inLanguage: lang };
    } else if (pathname.startsWith("/product/")) {
      const key = decodeURIComponent(pathname.split("/")[2] ?? "");
      const product = getProduct(key);
      if (product) {
        canonicalPath = `/product/${product.slug}`;
        const translation = product.translations[lang];
        title = `${translation.title} | ${product.brandName} | Rosa Beauty`;
        description = (translation.description || (lang === "fa" ? `مشاهده مشخصات، قیمت و خرید ${translation.title} از رزا بیوتی.` : `Discover ${translation.title}, product details and current price at Rosa Beauty.`)).slice(0, 300);
        image = product.images[0]?.url || image;
        const variant = product.variants.find(v => v.stock > 0 && v.prices.some(p => p.market === market)) ?? product.variants[0];
        const price = variant?.prices.find(p => p.market === market);
        structured = {
          "@context": "https://schema.org", "@type": "Product",
          name: translation.title, description, image: product.images.map(item => item.url),
          sku: variant?.sku, brand: { "@type": "Brand", name: product.brandName },
          offers: price ? {
            "@type": "Offer", priceCurrency: price.currency,
            price: (price.amount * (1 - (variant?.discountPercent ?? 0) / 100)).toFixed(price.currency === "USD" ? 2 : 0),
            availability: variant && variant.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
            url: `${SITE}${canonicalPath}`,
          } : undefined,
        };
      }
    } else if (pathname === "/magazine") {
      title = lang === "fa" ? "مجله زیبایی رزا | راهنمای مراقبت و زیبایی" : lang === "ar" ? "مجلة روزا | نصائح الجمال والعناية" : "Rosa Beauty Journal | Beauty & Skincare Guides";
      description = lang === "fa" ? "مقاله‌ها و راهنماهای تخصصی رزا درباره مراقبت پوست، سرم‌ها و ضدآفتاب." : defaults.description;
      structured = { "@context": "https://schema.org", "@type": "CollectionPage", name: title, description, url: `${SITE}/magazine`, inLanguage: lang };
    } else if (pathname.startsWith("/magazine/")) {
      const articleId = pathname.split("/")[2];
      const article = articles[lang].find(item => item.id === articleId);
      if (article) {
        title = `${article.title} | Rosa Beauty Journal`;
        description = article.excerpt;
        image = article.image;
        structured = {
          "@context": "https://schema.org", "@type": "Article",
          headline: article.title, description, image: article.image,
          author: { "@type": "Person", name: article.author },
          publisher: { "@type": "Organization", name: "Rosa Beauty" },
          mainEntityOfPage: `${SITE}${canonicalPath}`, inLanguage: lang,
        };
      }
    } else if (["/cart", "/checkout", "/account", "/wishlist"].includes(pathname)) {
      robots = "noindex,nofollow";
      structured = null;
    } else if (pathname === "/about") {
      title = lang === "fa" ? "درباره رزا بیوتی | داستان و ارزش‌های ما" : "About Rosa Beauty | Our Story";
      description = lang === "fa" ? "با داستان، نگاه و ارزش‌های رزا بیوتی آشنا شوید." : "Learn about Rosa Beauty, our story and values.";
    } else if (pathname === "/contact") {
      title = lang === "fa" ? "تماس با رزا بیوتی | ارتباط با ما" : "Contact Rosa Beauty";
      description = lang === "fa" ? "راه‌های ارتباط با پشتیبانی رزا بیوتی را ببینید." : "Get in touch with the Rosa Beauty team.";
    }

    document.title = title;
    setMeta("description", description);
    setMeta("robots", robots);
    setMeta("og:type", structured?.["@type"] === "Product" ? "product" : "website", "property");
    setMeta("og:title", title, "property");
    setMeta("og:description", description, "property");
    setMeta("og:url", `${SITE}${canonicalPath}`, "property");
    setMeta("og:image", image, "property");
    setMeta("twitter:card", "summary_large_image");
    setMeta("twitter:title", title);
    setMeta("twitter:description", description);
    setCanonical(`${SITE}${canonicalPath}`);
    setStructuredData(structured);
  }, [pathname, lang, getProduct, market]);

  return null;
}
