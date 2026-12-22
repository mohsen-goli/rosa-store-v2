import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { I18nProvider } from "../i18n";
import type { CatalogProduct } from "../types/catalog";
import CatalogProductSection from "./CatalogProductSection";

vi.mock("./CatalogProductCard", () => ({
  default: ({ product }: { product: { id: string } }) =>
    createElement("div", { "data-testid": "catalog-product-card" }, product.id),
}));

function renderSection() {
  window.localStorage.setItem("rosa:lang", "fa");
  const products = Array.from({ length: 8 }, (_, index) => ({
    id: `product-${index + 1}`,
  })) as unknown as CatalogProduct[];

  return render(
    <MemoryRouter>
      <I18nProvider>
        <CatalogProductSection title="پیشنهادهای ویژه" products={products} />
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe("Homepage product sections", () => {
  it("shows six products in a two-column mobile grid and reveals the rest", () => {
    const { container } = renderSection();
    const mobileGrid = container.querySelector(".grid.grid-cols-2");

    expect(mobileGrid).toBeInTheDocument();
    expect(mobileGrid?.children).toHaveLength(6);
    expect(mobileGrid).toHaveClass("sm:hidden");

    fireEvent.click(screen.getByRole("button", { name: "مشاهده محصولات بیشتر" }));

    expect(mobileGrid?.children).toHaveLength(8);
    expect(
      screen.queryByRole("button", { name: "مشاهده محصولات بیشتر" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the desktop horizontal product carousel available", () => {
    const { container } = renderSection();
    const desktopCarousel = Array.from(container.querySelectorAll("div")).find(
      (element) =>
        element.classList.contains("hidden") &&
        element.classList.contains("sm:flex") &&
        element.querySelectorAll('[data-testid="catalog-product-card"]').length === 8,
    );

    expect(desktopCarousel).toBeInTheDocument();
    expect(desktopCarousel?.children).toHaveLength(8);
  });
});
