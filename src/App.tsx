import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Routes, Route, useLocation, useNavigate } from "react-router-dom";
import TopBar from "./components/TopBar";
import Header from "./components/Header";
import Footer from "./components/Footer";
import Toaster from "./components/Toaster";
import SeoManager from "./components/SeoManager";

const Home = lazy(() => import("./pages/Home"));
const Shop = lazy(() => import("./pages/Shop"));
const ProductDetail = lazy(() => import("./pages/ProductDetail"));
const Cart = lazy(() => import("./pages/Cart"));
const Checkout = lazy(() => import("./pages/Checkout"));
const Account = lazy(() => import("./pages/Account"));
const Wishlist = lazy(() => import("./pages/Wishlist"));
const Magazine = lazy(() => import("./pages/Magazine"));
const MagazineArticle = lazy(() => import("./pages/MagazineArticle"));
const Contact = lazy(() => import("./pages/Contact"));
const About = lazy(() => import("./pages/About"));

import { I18nProvider } from "./i18n";
import { CatalogProvider } from "./CatalogContext";
import { CartProvider } from "./CartContext";
import { StoreProvider } from "./store";

function LegacyHashRedirect() {
  const navigate = useNavigate();
  useEffect(() => {
    const legacyPath = window.location.hash;
    if (!legacyPath.startsWith("#/")) return;
    navigate(`${legacyPath.slice(1)}${window.location.search}`, { replace: true });
  }, [navigate]);
  return null;
}

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  }, [pathname]);
  return null;
}

function Shell() {
  return (
    <div className="min-h-screen flex flex-col bg-cream">
      <TopBar />
      <Header />
      <LegacyHashRedirect />
      <ScrollToTop />
      <SeoManager />
      <main className="flex-1 pb-6">
        <Suspense fallback={<div className="min-h-[40vh] grid place-items-center text-sm text-ink-500" role="status">Loading…</div>}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/shop" element={<Shop />} />
            <Route path="/shop/:cat" element={<Shop />} />
            <Route path="/product/:id" element={<ProductDetail />} />
            <Route path="/cart" element={<Cart />} />
            <Route path="/checkout" element={<Checkout />} />
            <Route path="/account" element={<Account />} />
            <Route path="/wishlist" element={<Wishlist />} />
            <Route path="/magazine" element={<Magazine />} />
            <Route path="/magazine/:id" element={<MagazineArticle />} />
            <Route path="/contact" element={<Contact />} />
            <Route path="/about" element={<About />} />
            <Route path="*" element={<Home />} />
          </Routes>
        </Suspense>
      </main>
      <Footer />
      <Toaster />
    </div>
  );
}

export default function App() {
  return (
    <I18nProvider>
      <CatalogProvider>
        <CartProvider>
          <StoreProvider>
            <BrowserRouter><Shell /></BrowserRouter>
          </StoreProvider>
        </CartProvider>
      </CatalogProvider>
    </I18nProvider>
  );
}
