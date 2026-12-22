import { useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";

import CatalogProductCard from "./CatalogProductCard";
import type { CatalogProduct } from "../types/catalog";
import { useI18n } from "../i18n";

type Props = {
  title: string;
  subtitle?: string;
  products: CatalogProduct[];
  viewAllTo?: string;
};

const loadMoreLabels = {
  fa: "مشاهده محصولات بیشتر",
  en: "Load more products",
  ar: "عرض المزيد من المنتجات",
};

export default function CatalogProductSection({
  title,
  subtitle,
  products,
  viewAllTo = "/shop",
}: Props) {
  const { t, dir, lang } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const productsId = useId();
  const [visibleCount, setVisibleCount] = useState(6);

  const scroll = (forward: boolean) => {
    const element = scroller.current;
    if (!element) return;

    const sign = (dir === "rtl" ? -1 : 1) * (forward ? 1 : -1);

    element.scrollBy({
      left: sign * 600,
      behavior: "smooth",
    });
  };

  return (
    <section className="max-w-7xl mx-auto px-4 mt-12">
      <div className="bg-white rounded-3xl border border-ink-100 overflow-hidden">
        <div className="flex items-center justify-between px-4 sm:px-6 py-4 sm:py-5 border-b border-ink-100">
          <div className="min-w-0">
            <h2
              className="text-lg sm:text-xl font-extrabold text-ink-900"
              style={{ fontFamily: "var(--font-serif)" }}
            >
              {title}
            </h2>

            {subtitle && (
              <p className="text-[11px] sm:text-xs text-ink-500 mt-0.5">
                {subtitle}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Link
              to={viewAllTo}
              className="hidden md:inline text-brand-500 text-sm hover:text-brand-700 ms-2"
            >
              {t("action.viewAll")}
            </Link>

            <div className="hidden sm:flex items-center gap-2">
              <button
                onClick={() => scroll(false)}
                className="w-9 h-9 rounded-full border border-ink-100 hover:bg-sand grid place-items-center"
                aria-label="prev"
              >
                <ChevronRight className="w-4 h-4" />
              </button>

              <button
                onClick={() => scroll(true)}
                className="w-9 h-9 rounded-full border border-ink-100 hover:bg-sand grid place-items-center"
                aria-label="next"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        <div id={productsId} className="grid grid-cols-2 gap-3 p-3 sm:hidden">
          {products.slice(0, visibleCount).map((product) => (
            <div key={product.id} className="min-w-0">
              <CatalogProductCard product={product} />
            </div>
          ))}
        </div>

        {visibleCount < products.length && (
          <div className="px-3 pb-4 flex justify-center sm:hidden">
            <button
              type="button"
              onClick={() =>
                setVisibleCount((count) => Math.min(count + 6, products.length))
              }
              aria-controls={productsId}
              className="inline-flex items-center justify-center rounded-full border border-brand-200 px-6 py-3 text-sm font-semibold text-brand-600 hover:bg-brand-50 transition"
            >
              {loadMoreLabels[lang]}
            </button>
          </div>
        )}

        <div
          ref={scroller}
          className="hidden sm:flex gap-3 p-5 overflow-x-auto no-scrollbar snap-x snap-mandatory"
        >
          {products.map((product) => (
            <div
              key={product.id}
              className="snap-start w-[220px] sm:w-[240px] lg:w-[250px] shrink-0"
            >
              <CatalogProductCard product={product} />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
